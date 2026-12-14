import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { implementationAgent } from './implementation-agent.mjs';
import { taskPlanningAgent } from './task-planning-agent.mjs';
import { integrate } from './integration-agent.mjs';

const execFileAsync = promisify(execFile);

export function createWorkflow({ ownerSessionId, worktreeDirectory, createClient, getWorkingDirectory, getProjectInstructions = async () => ({}), openProjectInstruction = async () => ({}), approveImplementation, runGit = execFileAsync, runGh = execFileAsync, onError, now = Date.now }) {
  const runs = new Map();
  const queue = [];
  const clients = new Set();
  let closed = false;
  let queueProcessing = false;
  let activeCompletion;

  async function git(cwd, args, task) {
    task.output += `$ git ${args.join(' ')}\n`;
    try {
      const { stdout, stderr } = await runGit('git', args, {
        cwd,
        maxBuffer: 1024 * 1024,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
      });
      task.output += `${stdout || ''}${stderr || ''}`.replaceAll('\0', '\n');
      return stdout;
    } catch (error) {
      task.output += `${error.stdout || ''}${error.stderr || ''}`;
      throw error;
    }
  }

  async function gh(cwd, args, task) {
    task.output += `$ gh ${args.join(' ')}\n`;
    try {
      const { stdout, stderr } = await runGh('gh', args, {
        cwd,
        maxBuffer: 1024 * 1024,
        env: { ...process.env, GH_PROMPT_DISABLED: '1' },
      });
      task.output += `${stdout || ''}${stderr || ''}`;
      return stdout;
    } catch (error) {
      task.output += `${error.stdout || ''}${error.stderr || ''}`;
      throw error;
    }
  }

  function trackAiUsage(session, task, getActiveTask = () => undefined) {
    session.on('assistant.usage', (event) => {
      const { inputTokens = 0, outputTokens = 0 } = event.data;
      const tokens = inputTokens + outputTokens;
      task.aiTokenUsage = (task.aiTokenUsage ?? 0) + tokens;
      const activeTask = getActiveTask();
      if (activeTask) activeTask.aiTokenUsage = (activeTask.aiTokenUsage ?? 0) + tokens;
    });
  }

  async function execute(run, prompt) {
    const [naming, pull, branch] = run.tasks;
    let client;
    let current = naming;
    let activeImplementationTask;
    let initialHead;
    try {
      naming.startedAt = now();
      naming.status = 'running';
      const cwd = await getWorkingDirectory();
      if (closed) throw new Error('Dev Flow is shutting down.');
      run.cwd = cwd;
      client = createClient(cwd);
      clients.add(client);
      const instructions = await getProjectInstructions();
      const root = (await git(cwd, ['rev-parse', '--show-toplevel'], naming)).trim();
      if (!root) throw new Error('Git did not return a repository root.');
      run.cwd = root;
      if (await git(root, ['status', '--porcelain=v1', '-z', '--untracked-files=all'], naming)) {
        throw new Error('The checkout must be clean before starting Dev Flow.');
      }
      const sourceHead = (await git(root, ['rev-parse', '--verify', 'HEAD'], naming)).trim();
      if (closed) throw new Error('Dev Flow is shutting down.');
      const session = await client.createSession({
        sessionId: run.id,
        name: 'Dev Flow branch setup',
        workingDirectory: root,
        availableTools: [],
        streaming: true,
        onPermissionRequest: () => ({ kind: 'denied-by-rules', rules: [] }),
      });
      trackAiUsage(session, naming);
      let streamed = false;
      session.on('assistant.message_delta', (event) => {
        streamed = true;
        naming.output += event.data.deltaContent;
      });
      const response = await session.sendAndWait({
        prompt: `Generate one short git branch name for the following request. Return only the branch name, using letters, digits, hyphens, underscores and slashes. Do not execute any commands.${instructions.setup ? `\n\nProject-specific setup instructions:\n${instructions.setup}` : ''}\n\nRequest:\n${prompt}`,
      }, 120000);
      const raw = response?.data?.content;
      if (typeof raw !== 'string' || !raw.trim()) throw new Error('Copilot did not return a branch name.');
      if (!streamed) naming.output += raw;
      const name = raw.trim();
      if (!/^[A-Za-z0-9][A-Za-z0-9/_-]{0,100}$/.test(name)) {
        throw new Error('Copilot returned an invalid branch name.');
      }
      naming.output += '\n';
      await git(root, ['check-ref-format', '--branch', name], naming);
      run.branch = name;
      naming.finishedAt = now();
      naming.status = 'done';
      current = pull;
      pull.startedAt = now();
      pull.status = 'running';
      if (closed) throw new Error('Dev Flow is shutting down.');
      if (await git(root, ['status', '--porcelain=v1', '-z', '--untracked-files=all'], pull) ||
          (await git(root, ['rev-parse', '--verify', 'HEAD'], pull)).trim() !== sourceHead) {
        throw new Error('The original checkout changed during setup.');
      }
      const remoteHead = await git(root, ['ls-remote', '--symref', 'origin', 'HEAD'], pull);
      const match = remoteHead.match(/^ref:\s+refs\/heads\/([^\s]+)\s+HEAD$/m);
      if (!match) throw new Error('Could not determine the origin default branch.');
      const base = match[1];
      await git(root, ['check-ref-format', '--branch', base], pull);
      await git(root, ['fetch', '--no-tags', 'origin', `refs/heads/${base}:refs/remotes/origin/${base}`], pull);
      initialHead = (await git(root, ['rev-parse', '--verify', `refs/remotes/origin/${base}`], pull)).trim();
      if (!initialHead) throw new Error('Could not resolve the origin default branch after fetching.');
      pull.finishedAt = now();
      pull.status = 'done';
      current = branch;
      branch.startedAt = now();
      branch.status = 'running';
      if (closed) throw new Error('Dev Flow is shutting down.');
      if (await git(root, ['status', '--porcelain=v1', '-z', '--untracked-files=all'], branch) ||
          (await git(root, ['rev-parse', '--verify', 'HEAD'], branch)).trim() !== sourceHead) {
        throw new Error('The original checkout changed during setup.');
      }
      await mkdir(worktreeDirectory, { recursive: true, mode: 0o700 });
      const worktree = join(worktreeDirectory, run.id);
      await git(root, ['worktree', 'add', '-b', name, worktree, initialHead], branch);
      run.cwd = worktree;
      const actual = (await git(worktree, ['branch', '--show-current'], branch)).trim();
      if (actual !== name) throw new Error(`Expected branch ${name}, but current branch is ${actual || '(detached)'}.`);
      branch.finishedAt = now();
      branch.status = 'done';
      current = run.planning;
      current.startedAt = now();
      current.status = 'running';
      if (closed) throw new Error('Dev Flow is shutting down.');
      const planningSession = await client.createSession({
        sessionId: randomUUID(),
        name: 'Dev Flow task planning',
        workingDirectory: worktree,
        agent: taskPlanningAgent.name,
        customAgents: [taskPlanningAgent],
        availableTools: [],
        streaming: true,
      });
      trackAiUsage(planningSession, run.planning);
      current.sessionId = planningSession.sessionId;
      const planningResponse = await planningSession.sendAndWait({
        prompt: `Define an ordered, request-specific list of actionable implementation tasks for the following request. Make each task independently implementable, include required verification, and order tasks by dependency. Return only the tasks; do not implement them.${instructions.planning ? `\n\nProject-specific task-planning instructions:\n${instructions.planning}` : ''}\n\nRequest:\n${prompt}`,
        responseSchema: {
          type: 'object',
          properties: {
            tasks: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 20 },
          },
          required: ['tasks'],
          additionalProperties: false,
        },
      }, 120000);
      const planned = JSON.parse(planningResponse?.data?.content ?? '');
      if (!planned || typeof planned !== 'object' || Array.isArray(planned) ||
          !Array.isArray(planned.tasks) || planned.tasks.length < 1 || planned.tasks.length > 20 ||
          planned.tasks.some((task) => typeof task !== 'string' || !task.trim() || task.length > 500)) {
        throw new Error('Task planning agent returned an invalid task list.');
      }
      run.planning.tasks = planned.tasks.map((task) => task.trim());
      run.implementation.tasks = run.planning.tasks.map((task, index) => ({
        id: `implementation-${index + 1}`,
        label: task,
        status: 'pending',
        output: '',
        startedAt: null,
        finishedAt: null,
      }));
      current.output += run.planning.tasks.map((task, index) => `${index + 1}. ${task}`).join('\n');
      current.finishedAt = now();
      current.status = 'done';
      current = run.implementation;
      current.startedAt = now();
      current.status = 'running';
      if (closed) throw new Error('Dev Flow is shutting down.');
      const implementationSession = await client.createSession({
        sessionId: randomUUID(),
        name: 'Dev Flow implementation',
        workingDirectory: worktree,
        agent: implementationAgent.name,
        customAgents: [implementationAgent],
        availableTools: ['builtin:view', 'builtin:glob', 'builtin:grep', 'builtin:create', 'builtin:edit', 'builtin:bash', 'builtin:read_bash', 'builtin:stop_bash', 'builtin:list_bash'],
        onPermissionRequest: approveImplementation,
        streaming: true,
      });
      trackAiUsage(implementationSession, current, () => activeImplementationTask);
      current.sessionId = implementationSession.sessionId;
      const streamedMessages = new Set();
      const observedMessages = new Set();
      implementationSession.on('assistant.message_delta', (event) => {
        streamedMessages.add(event.data.messageId);
        current.output += event.data.deltaContent;
        if (activeImplementationTask) activeImplementationTask.output += event.data.deltaContent;
      });
      implementationSession.on('assistant.message', (event) => {
        observedMessages.add(event.data.messageId);
        if (!streamedMessages.has(event.data.messageId)) {
          current.output += `${event.data.content}\n`;
          if (activeImplementationTask) activeImplementationTask.output += `${event.data.content}\n`;
        }
      });
      implementationSession.on('tool.execution_start', (event) => {
        const output = `\nTool: ${event.data.toolName}\n${JSON.stringify(event.data.arguments ?? {})}\n`;
        current.output += output;
        if (activeImplementationTask) activeImplementationTask.output += output;
      });
      implementationSession.on('tool.execution_complete', (event) => {
        const output = `${event.data.result?.detailedContent ?? event.data.result?.content ?? ''}${event.data.error?.message ?? ''}\n`;
        current.output += output;
        if (activeImplementationTask) activeImplementationTask.output += output;
      });
      async function implement(message) {
        const implementationResponse = await implementationSession.sendAndWait({
          prompt: message,
          responseSchema: {
            type: 'object',
            properties: {
              status: { type: 'string', enum: ['completed', 'blocked'] },
              summary: { type: 'string' },
              commitMessage: { type: 'string' },
            },
            required: ['status', 'summary', 'commitMessage'],
            additionalProperties: false,
          },
        }, 1200000);
        const result = JSON.parse(implementationResponse?.data?.content ?? '');
        if (!observedMessages.has(implementationResponse?.data?.messageId) && !streamedMessages.has(implementationResponse?.data?.messageId)) {
          current.output += `\n${implementationResponse.data.content}\n`;
          if (activeImplementationTask) activeImplementationTask.output += `\n${implementationResponse.data.content}\n`;
        }
        if (!['completed', 'blocked'].includes(result.status) || typeof result.summary !== 'string' || typeof result.commitMessage !== 'string') {
          throw new Error('Implementation agent returned an invalid completion result.');
        }
        if (result.status !== 'completed') throw new Error(`Implementation blocked: ${result.summary}`);
        return result;
      }
      let result;
      for (const [index, task] of run.implementation.tasks.entries()) {
        current = run.implementation;
        activeImplementationTask = task;
        task.startedAt = now();
        task.status = 'running';
        try {
          result = await implement(`Implement task ${index + 1} of ${run.implementation.tasks.length} in ${worktree} on branch ${name}. Complete this task before moving to the next task. For this invocation, the current task is the requested work; return completed only after it and its checks are complete, even if later tasks remain.${instructions.implementation ? `\n\nProject-specific implementation instructions:\n${instructions.implementation}` : ''}\n\nOriginal request:\n${prompt}\n\nOrdered implementation tasks:\n${run.planning.tasks.map((plannedTask, plannedIndex) => `${plannedIndex + 1}. ${plannedTask}`).join('\n')}\n\nCurrent task:\n${index + 1}. ${task.label}\n\nImplement only the current task; preserve earlier work and return a commit message summarizing the overall request.`);
          task.finishedAt = now();
          task.status = 'done';
        } catch (error) {
          task.finishedAt = now();
          task.status = 'failed';
          throw error;
        }
      }
      activeImplementationTask = undefined;
      current.finishedAt = now();
      current.status = 'done';
      current = run.integration[0];
      await integrate({
        run,
        git,
        gh,
        initialHead,
        sourceDirectory: root,
        commitMessage: result.commitMessage,
        now,
        isClosed: () => closed,
        resolveConflicts: async (conflicts) => {
          current = run.implementation;
          if (typeof current.startedAt === 'number' && typeof current.finishedAt === 'number') {
            current.elapsedMs = (current.elapsedMs ?? 0) + current.finishedAt - current.startedAt;
          }
          current.startedAt = now();
          current.finishedAt = null;
          current.status = 'running';
          current.output += '\nResolving merge conflicts.\n';
          try {
            await implement(`Resolve the merge conflicts in ${worktree} on branch ${name}. Only modify these paths: ${JSON.stringify(conflicts)}. Do not stage or commit changes. Preserve the intent of the original request.${instructions.integration ? `\n\nProject-specific integration instructions:\n${instructions.integration}` : ''}\n\n${prompt}`);
            current.finishedAt = now();
            current.status = 'done';
          } catch (error) {
            current.finishedAt = now();
            current.status = 'failed';
            current.output += `\nError: ${error.message}\n`;
            throw error;
          } finally {
            current = run.integration[1];
          }
        },
      });
    } catch (error) {
      if (current === run.implementation && !activeImplementationTask) {
        const task = run.implementation.tasks?.find((entry) => entry.status === 'pending');
        if (task) {
          task.startedAt = current.startedAt;
          task.finishedAt = now();
          task.status = 'failed';
          task.output += `\nError: ${error.message}\n`;
        }
      }
      current.finishedAt = now();
      current.status = 'failed';
      current.output += `\nError: ${error.message}\n`;
    } finally {
      if (client) {
        try {
          const errors = await client.stop();
          if (errors.length) throw new AggregateError(errors, 'Could not stop Copilot session');
        } catch (error) {
          current.output += `\nCleanup error: ${error.message}\n`;
          onError(error);
        }
        clients.delete(client);
      }
    }
  }

  function validatePrompt(prompt) {
    if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > 10000) {
      throw new Error('Prompt must contain between 1 and 10000 characters.');
    }
  }

  function launch(prompt) {
    const run = {
      id: randomUUID(),
      ownerSessionId,
      cwd: null,
      branch: null,
      tasks: [
        { id: 'name', label: 'Create a branch name', status: 'pending', output: '', startedAt: null, finishedAt: null },
        { id: 'pull', label: 'Pull from default branch', status: 'pending', output: '', startedAt: null, finishedAt: null },
        { id: 'branch', label: 'Create branch and worktree', status: 'pending', output: '', startedAt: null, finishedAt: null },
      ],
      planning: { id: 'planning', label: 'Define tasks from prompt', status: 'pending', output: '', startedAt: null, finishedAt: null, sessionId: null, tasks: [] },
      implementation: { id: 'implementation', label: 'Implement request', status: 'pending', output: '', startedAt: null, finishedAt: null, sessionId: null },
      integration: [
        { id: 'commit', label: 'Commit changes', status: 'pending', output: '', startedAt: null, finishedAt: null },
        { id: 'merge', label: 'Merge default branch', status: 'pending', output: '', startedAt: null, finishedAt: null },
        { id: 'push', label: 'Push branch', status: 'pending', output: '', startedAt: null, finishedAt: null },
        { id: 'create-pr', label: 'Create the PR', status: 'pending', output: '', startedAt: null, finishedAt: null },
        { id: 'merge-pr', label: 'Merge the PR when all checks pass', status: 'pending', output: '', startedAt: null, finishedAt: null },
        { id: 'pull-main', label: 'Pull latest changes from main', status: 'pending', output: '', startedAt: null, finishedAt: null },
      ],
    };
    runs.set(run.id, run);
    const completion = execute(run, prompt);
    activeCompletion = completion;
    const clearActive = () => {
      if (activeCompletion === completion) activeCompletion = undefined;
    };
    void completion.then(clearActive, clearActive);
    return { run, completion };
  }

  async function processQueue() {
    if (queueProcessing) return;
    queueProcessing = true;
    try {
      while (!closed) {
        if (activeCompletion) {
          await activeCompletion;
          continue;
        }
        const item = queue.find((entry) => entry.status === 'pending');
        if (!item) break;
        item.status = 'running';
        const { run, completion } = launch(item.prompt);
        item.runId = run.id;
        await completion;
        const tasks = [...run.tasks, run.planning, run.implementation, ...run.integration];
        item.status = tasks.some((task) => task.status === 'failed') ? 'failed'
          : tasks.some((task) => task.status === 'blocked') ? 'blocked' : 'done';
      }
    } finally {
      queueProcessing = false;
    }
  }

  function getPendingQueueItem(id) {
    const item = queue.find((entry) => entry.id === id);
    if (!item) throw Object.assign(new Error('Queued prompt not found.'), { statusCode: 404 });
    if (item.status !== 'pending') throw Object.assign(new Error('Only pending prompts can be changed.'), { statusCode: 409 });
    return item;
  }

  return {
    context: getWorkingDirectory,
    instructions: getProjectInstructions,
    openInstruction: openProjectInstruction,
    start(prompt) {
      if (closed) throw new Error('Dev Flow is shutting down.');
      if (activeCompletion || queueProcessing) {
        throw new Error('A Dev Flow is already running in this session.');
      }
      validatePrompt(prompt);
      return launch(prompt).run;
    },
    enqueue(prompt) {
      if (closed) throw new Error('Dev Flow is shutting down.');
      validatePrompt(prompt);
      const item = { id: randomUUID(), prompt, status: 'pending', runId: null };
      queue.push(item);
      void processQueue();
      return { ...item };
    },
    moveQueuedTask(id, direction) {
      if (direction !== 'up' && direction !== 'down') {
        throw Object.assign(new Error('Direction must be up or down.'), { statusCode: 400 });
      }
      const item = getPendingQueueItem(id);
      const pending = queue.filter((entry) => entry.status === 'pending');
      const index = pending.indexOf(item);
      const neighbor = pending[index + (direction === 'up' ? -1 : 1)];
      if (!neighbor) return { ...item };
      const itemIndex = queue.indexOf(item);
      const neighborIndex = queue.indexOf(neighbor);
      [queue[itemIndex], queue[neighborIndex]] = [queue[neighborIndex], queue[itemIndex]];
      return { ...item };
    },
    removeQueuedTask(id) {
      const item = getPendingQueueItem(id);
      queue.splice(queue.indexOf(item), 1);
      return { ...item };
    },
    listQueue() { return queue.map((item) => ({ ...item })); },
    list() { return [...runs.values()]; },
    async close() {
      closed = true;
      const results = await Promise.all([...clients].map((client) => client.stop()));
      const errors = results.flat();
      if (errors.length) throw new AggregateError(errors, 'Could not stop Copilot sessions');
    },
  };
}
