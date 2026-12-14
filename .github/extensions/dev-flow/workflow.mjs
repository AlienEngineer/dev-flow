import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { access, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { implementationAgent } from './implementation-agent.mjs';
import { taskPlanningAgent } from './task-planning-agent.mjs';
import { testCaseAgent, testCaseResponseSchema } from './test-case-agent.mjs';
import { testWriterAgent, testWriterResponseSchema } from './test-writer-agent.mjs';
import { integrate } from './integration-agent.mjs';
import { createRecoveryStore } from './recovery-store.mjs';

const execFileAsync = promisify(execFile);

export function createWorkflow({ ownerSessionId, worktreeDirectory, recoveryDirectory = join(worktreeDirectory, '..', 'runs'), createClient, getWorkingDirectory, getProjectInstructions = async () => ({}), openProjectInstruction = async () => ({}), approveImplementation, runGit = execFileAsync, runGh = execFileAsync, onError, now = Date.now }) {
  const runs = new Map();
  const queue = [];
  const clients = new Set();
  let closed = false;
  let queueProcessing = false;
  let activeCompletion;
  let activeRun;
  let activeRecoveryRelease;
  let recoveryStore;

  function authoredTestCases(testCases) {
    return testCases.filter((testCase) => testCase.author === undefined || testCase.author === testCaseAgent.name);
  }

  function createTestWriterTasks(testCases) {
    return authoredTestCases(testCases).map((testCase, index) => ({
      id: `test-writer-${index + 1}`,
      caseId: testCase.id,
      label: `Implement test for ${testCase.id}: ${testCase.behavior}`,
      status: 'pending',
      output: JSON.stringify(testCase, null, 2),
      startedAt: null,
      finishedAt: null,
    }));
  }

  function runTasks(run) {
    return [
      ...run.tasks, run.planning, run.testCase, ...(run.implementation.tasks ?? []), run.implementation,
      ...(run.testWriter.tasks ?? []), run.testWriter, ...run.integration,
    ];
  }

  function markStopped(run) {
    for (const task of runTasks(run)) {
      if (task.status !== 'running') continue;
      task.status = 'stopped';
      task.finishedAt ??= now();
    }
    run.recovery.status = 'stopped';
  }

  const ready = createRecoveryStore(recoveryDirectory).then(async (store) => {
    recoveryStore = store;
    for (const run of await store.load()) {
      run.testCase ??= {
        id: 'test-cases', label: 'Define behavior-focused test cases', status: 'done', output: '',
        startedAt: null, finishedAt: null, specification: null,
      };
      run.testWriter ??= {
        id: 'test-writer', label: 'Implement and run tests', status: 'done', output: '',
        startedAt: null, finishedAt: null,
      };
      if (run.recovery.status === 'running') {
        markStopped(run);
        await store.save(run);
      }
      runs.set(run.id, run);
    }
  });

  async function persistRun(run) {
    await ready;
    await recoveryStore.save(run);
  }

  async function startStep(run, task) {
    if (closed) throw new Error('Dev Flow is shutting down.');
    task.startedAt = now();
    task.status = 'running';
    run.recovery.status = 'running';
    run.recovery.currentStepId = task.id;
    await persistRun(run);
  }

  async function completeStep(run, task, status = 'done') {
    task.finishedAt = now();
    task.status = status;
    run.recovery.lastCompletedStepId = task.id;
    run.recovery.currentStepId = null;
    await persistRun(run);
  }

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
    let current = runTasks(run).find((task) => task.id === run.recovery.currentStepId) ?? naming;
    let activeImplementationTask;
    let root = run.sourceDirectory;
    let sourceHead = run.sourceHead;
    let base = run.baseBranch;
    let initialHead = run.initialHead;
    let worktree = run.cwd;
    try {
      if (naming.status !== 'done') {
        current = naming;
        await startStep(run, naming);
      }
      if (!root) {
        const cwd = await getWorkingDirectory();
        if (closed) throw new Error('Dev Flow is shutting down.');
        root = (await git(cwd, ['rev-parse', '--show-toplevel'], naming)).trim();
        if (!root) throw new Error('Git did not return a repository root.');
        run.sourceDirectory = root;
        run.cwd = root;
        await persistRun(run);
      }
      client = createClient(worktree ?? root);
      clients.add(client);
      const instructions = await getProjectInstructions();

      if (naming.status !== 'done') {
        current = naming;
        if (await git(root, ['status', '--porcelain=v1', '-z', '--untracked-files=all'], naming)) {
          throw new Error('The checkout must be clean before starting Dev Flow.');
        }
        sourceHead = (await git(root, ['rev-parse', '--verify', 'HEAD'], naming)).trim();
        if (!sourceHead) throw new Error('Git did not return a source commit.');
        run.sourceHead = sourceHead;
        await persistRun(run);
        if (closed) throw new Error('Dev Flow is shutting down.');
        const session = await client.createSession({
          sessionId: randomUUID(),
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
        await completeStep(run, naming);
      }
      if (!run.branch || !sourceHead) throw new Error('Recovery state is missing the source branch or commit.');

      if (pull.status !== 'done') {
        current = pull;
        await startStep(run, pull);
        if (await git(root, ['status', '--porcelain=v1', '-z', '--untracked-files=all'], pull) ||
            (await git(root, ['rev-parse', '--verify', 'HEAD'], pull)).trim() !== sourceHead) {
          throw new Error('The original checkout changed during setup.');
        }
        const remoteHead = await git(root, ['ls-remote', '--symref', 'origin', 'HEAD'], pull);
        const match = remoteHead.match(/^ref:\s+refs\/heads\/([^\s]+)\s+HEAD$/m);
        if (!match) throw new Error('Could not determine the origin default branch.');
        base = match[1];
        await git(root, ['check-ref-format', '--branch', base], pull);
        await git(root, ['fetch', '--no-tags', 'origin', `refs/heads/${base}:refs/remotes/origin/${base}`], pull);
        initialHead = (await git(root, ['rev-parse', '--verify', `refs/remotes/origin/${base}`], pull)).trim();
        if (!initialHead) throw new Error('Could not resolve the origin default branch after fetching.');
        run.baseBranch = base;
        run.initialHead = initialHead;
        await completeStep(run, pull);
      }
      if (!base) base = run.baseBranch;
      if (!initialHead) initialHead = run.initialHead;
      if (!base || !initialHead) throw new Error('Recovery state is missing the default branch or base commit.');

      worktree = join(worktreeDirectory, run.id);
      if (branch.status !== 'done') {
        current = branch;
        await startStep(run, branch);
        if (await git(root, ['status', '--porcelain=v1', '-z', '--untracked-files=all'], branch) ||
            (await git(root, ['rev-parse', '--verify', 'HEAD'], branch)).trim() !== sourceHead) {
          throw new Error('The original checkout changed during setup.');
        }
        await mkdir(worktreeDirectory, { recursive: true, mode: 0o700 });
        let worktreeExists = true;
        try {
          await access(worktree);
        } catch (error) {
          if (error.code !== 'ENOENT') throw error;
          worktreeExists = false;
        }
        if (worktreeExists) {
          const actualRoot = (await git(worktree, ['rev-parse', '--show-toplevel'], branch)).trim();
          const actualBranch = (await git(worktree, ['branch', '--show-current'], branch)).trim();
          const actualHead = (await git(worktree, ['rev-parse', '--verify', 'HEAD'], branch)).trim();
          if (actualRoot !== worktree || actualBranch !== run.branch || actualHead !== initialHead ||
              await git(worktree, ['status', '--porcelain=v1', '-z', '--untracked-files=all'], branch)) {
            throw new Error('The existing worktree does not match the recorded setup checkpoint.');
          }
        } else {
          const existingBranch = (await git(root, ['branch', '--list', '--format=%(refname:short)', run.branch], branch)).trim();
          if (existingBranch && existingBranch !== run.branch) {
            throw new Error(`A different branch matched the requested name ${run.branch}.`);
          }
          const sourceBranch = existingBranch
            ? (await git(root, ['branch', '--show-current'], branch)).trim()
            : '';
          if (sourceBranch === run.branch) {
            throw new Error(`The branch ${run.branch} already exists in the source checkout.`);
          }
          if (existingBranch && (await git(root, ['rev-parse', '--verify', `refs/heads/${run.branch}`], branch)).trim() !== initialHead) {
            throw new Error('The existing branch does not match the recorded setup checkpoint.');
          }
          await git(root, existingBranch
            ? ['worktree', 'add', worktree, run.branch]
            : ['worktree', 'add', '-b', run.branch, worktree, initialHead], branch);
          const actualBranch = (await git(worktree, ['branch', '--show-current'], branch)).trim();
          const actualHead = (await git(worktree, ['rev-parse', '--verify', 'HEAD'], branch)).trim();
          if (actualBranch !== run.branch || actualHead !== initialHead) {
            throw new Error(`Expected branch ${run.branch} at ${initialHead}, found ${actualBranch || '(detached)'} at ${actualHead || '(unknown)'}.`);
          }
        }
        run.cwd = worktree;
        await completeStep(run, branch);
      } else {
        worktree = run.cwd ?? worktree;
        if (worktree !== join(worktreeDirectory, run.id)) {
          throw new Error('The saved worktree path does not match this run.');
        }
      }

      if (run.planning.status !== 'done') {
        current = run.planning;
        await startStep(run, current);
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
          prompt: `Define an ordered, request-specific list of actionable implementation tasks for the following request. Make each task independently implementable and order tasks by dependency. Assign only non-test verification to Implementation; the Test-case Author and Test-writer handle tests separately. Do not include tasks to create, edit, delete, or run tests, fixtures, snapshots, or test-only configuration. For mixed production and test requests, include only the production work; never include test work in an implementation task, even if explicitly requested. Return only the tasks; do not implement them.${instructions.planning ? `\n\nProject-specific task-planning instructions:\n${instructions.planning}` : ''}\n\nRequest:\n${prompt}`,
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
        await completeStep(run, current);
      }
      if (!run.implementation.tasks?.length) throw new Error('Recovery state is missing the implementation task list.');

      const needsTestCases = run.testCase.status !== 'done';
      const needsTestWriter = run.testWriter.status !== 'done';
      const needsImplementation = run.implementation.tasks.some((task) => !['done', 'skipped'].includes(task.status));
      const needsIntegration = run.integration.some((task) => task.status !== 'done');
      let implementationSession;
      const streamedMessages = new Set();
      const observedMessages = new Set();
      if (needsImplementation || needsIntegration) {
        implementationSession = await client.createSession({
          sessionId: randomUUID(),
          name: 'Dev Flow implementation',
          workingDirectory: worktree,
          agent: implementationAgent.name,
          customAgents: [implementationAgent],
          availableTools: ['builtin:view', 'builtin:glob', 'builtin:grep', 'builtin:create', 'builtin:edit', 'builtin:bash', 'builtin:read_bash', 'builtin:stop_bash', 'builtin:list_bash'],
          onPermissionRequest: approveImplementation,
          streaming: true,
        });
        trackAiUsage(implementationSession, run.implementation, () => activeImplementationTask);
        run.implementation.sessionId = implementationSession.sessionId;
        implementationSession.on('assistant.message_delta', (event) => {
          streamedMessages.add(event.data.messageId);
          run.implementation.output += event.data.deltaContent;
          if (activeImplementationTask) activeImplementationTask.output += event.data.deltaContent;
        });
        implementationSession.on('assistant.message', (event) => {
          observedMessages.add(event.data.messageId);
          if (!streamedMessages.has(event.data.messageId)) {
            run.implementation.output += `${event.data.content}\n`;
            if (activeImplementationTask) activeImplementationTask.output += `${event.data.content}\n`;
          }
        });
        implementationSession.on('tool.execution_start', (event) => {
          const output = `\nTool: ${event.data.toolName}\n${JSON.stringify(event.data.arguments ?? {})}\n`;
          run.implementation.output += output;
          if (activeImplementationTask) activeImplementationTask.output += output;
        });
        implementationSession.on('tool.execution_complete', (event) => {
          const output = `${event.data.result?.detailedContent ?? event.data.result?.content ?? ''}${event.data.error?.message ?? ''}\n`;
          run.implementation.output += output;
          if (activeImplementationTask) activeImplementationTask.output += output;
        });
      }

      async function implement(message, allowSkip = false) {
        if (!implementationSession) throw new Error('The implementation session is unavailable.');
        const implementationResponse = await implementationSession.sendAndWait({
          prompt: message,
          responseSchema: {
            type: 'object',
            properties: {
              status: { type: 'string', enum: allowSkip ? ['completed', 'blocked', 'skipped'] : ['completed', 'blocked'] },
              summary: { type: 'string' },
              commitMessage: { type: 'string' },
            },
            required: ['status', 'summary', 'commitMessage'],
            additionalProperties: false,
          },
        }, 1200000);
        const result = JSON.parse(implementationResponse?.data?.content ?? '');
        if (!(allowSkip ? ['completed', 'blocked', 'skipped'] : ['completed', 'blocked']).includes(result.status) || typeof result.summary !== 'string' || typeof result.commitMessage !== 'string') {
          throw new Error('Implementation agent returned an invalid completion result.');
        }
        if (result.status === 'blocked') throw new Error(`Implementation blocked: ${result.summary}`);
        if (!observedMessages.has(implementationResponse?.data?.messageId) && !streamedMessages.has(implementationResponse?.data?.messageId)) {
          run.implementation.output += `\n${implementationResponse.data.content}\n`;
          if (activeImplementationTask) activeImplementationTask.output += `\n${implementationResponse.data.content}\n`;
        }
        return result;
      }

      async function runImplementation() {
        if (run.implementation.status !== 'running') await startStep(run, run.implementation);
        for (const [index, task] of run.implementation.tasks.entries()) {
          if (['done', 'skipped'].includes(task.status)) continue;
          current = run.implementation;
          activeImplementationTask = task;
          await startStep(run, task);
          try {
            const result = await implement(`Handle task ${index + 1} of ${run.implementation.tasks.length} in ${worktree} on branch ${run.branch}. Before moving to the next task, skip the task with status "skipped" if it only requires test work. If it combines production and test work, complete the production portion and report the skipped test work; never modify or run tests. Otherwise return completed only after the current task and its non-test checks are complete, even if later tasks remain.${instructions.implementation ? `\n\nProject-specific implementation instructions:\n${instructions.implementation}` : ''}\n\nOriginal request:\n${prompt}\n\nOrdered implementation tasks:\n${run.planning.tasks.map((plannedTask, plannedIndex) => `${plannedIndex + 1}. ${plannedTask}`).join('\n')}\n\nCurrent task:\n${index + 1}. ${task.label}\n\nHandle only the current task; preserve earlier work and return a commit message summarizing the overall request.`, true);
            if (result.status === 'skipped') {
              task.output += `\nSkipped: ${result.summary}\n`;
              if (!run.commitMessage && result.commitMessage.trim()) run.commitMessage = result.commitMessage;
            } else {
              run.commitMessage = result.commitMessage;
            }
            await completeStep(run, task, result.status === 'skipped' ? 'skipped' : 'done');
          } catch (error) {
            task.finishedAt = now();
            task.status = closed ? 'stopped' : 'failed';
            throw error;
          }
        }
        activeImplementationTask = undefined;
        current = run.implementation;
        current.finishedAt = now();
        current.status = 'done';
        await persistRun(run);
      }

      async function runTestCases() {
        current = run.testCase;
        await startStep(run, current);
        if (closed) throw new Error('Dev Flow is shutting down.');
        const testCaseSession = await client.createSession({
          sessionId: randomUUID(),
          name: 'Dev Flow test-case author',
          workingDirectory: worktree,
          agent: testCaseAgent.name,
          customAgents: [testCaseAgent],
          availableTools: [],
          streaming: true,
        });
        trackAiUsage(testCaseSession, run.testCase);
        run.testCase.sessionId = testCaseSession.sessionId;
        const testCaseResponse = await testCaseSession.sendAndWait({
          prompt: `Define actionable, user-focused behavior test cases for the following request. Include concrete inputs/actions and observable expected outcomes; do not assume a UI or implementation details. Include an author field on each case, using "${testCaseAgent.name}" for cases you authored. Return only the specified structured case format.${instructions.planning ? `\n\nProject-specific context:\n${instructions.planning}` : ''}\n\nRequest:\n${prompt}`,
          responseSchema: testCaseResponseSchema,
        }, 1200000);
        const specification = JSON.parse(testCaseResponse?.data?.content ?? '');
        if (!specification || typeof specification !== 'object' || Array.isArray(specification) ||
            !Array.isArray(specification.testCases) || specification.testCases.length > 30 ||
            specification.testCases.some((item) => !item || typeof item !== 'object' || Array.isArray(item) ||
              !['behavior,expectedOutcome,id,inputs', 'author,behavior,expectedOutcome,id,inputs'].includes(Object.keys(item).sort().join(',')) ||
              ['id', 'behavior', 'inputs', 'expectedOutcome'].some((key) => typeof item[key] !== 'string' || !item[key].trim()) ||
              (item.author !== undefined && (typeof item.author !== 'string' || !item.author.trim())))) {
          throw new Error('Test-case agent returned an invalid test-case specification.');
        }
        run.testCase.specification = specification;
        run.testCase.output = JSON.stringify(specification, null, 2);
        run.testWriter.tasks = createTestWriterTasks(specification.testCases);
        await completeStep(run, run.testCase);
      }

      if (needsTestCases || needsImplementation) {
        const parallelResults = await Promise.allSettled([
          needsTestCases ? runTestCases() : Promise.resolve(),
          needsImplementation ? runImplementation() : Promise.resolve(),
        ]);
        const parallelFailures = parallelResults.flatMap((result, index) => result.status === 'rejected'
          ? [{ result, task: index === 0 ? run.testCase : run.implementation }]
          : []);
        if (parallelFailures.length) {
          for (const { result, task } of parallelFailures.slice(1)) {
            task.finishedAt = now();
            task.status = closed ? 'stopped' : 'failed';
            task.output += `\nError: ${result.reason?.message ?? result.reason}\n`;
          }
          current = parallelFailures[0].task;
          throw parallelFailures[0].result.reason;
        }
      }
      if (!needsImplementation && run.implementation.status !== 'done') {
        run.implementation.finishedAt ??= now();
        run.implementation.status = 'done';
      }

      if (needsTestWriter) {
        current = run.testWriter;
        await startStep(run, current);
        const testWriterSession = await client.createSession({
          sessionId: randomUUID(),
          name: 'Dev Flow test writer',
          workingDirectory: worktree,
          agent: testWriterAgent.name,
          customAgents: [testWriterAgent],
          availableTools: ['builtin:view', 'builtin:glob', 'builtin:grep', 'builtin:create', 'builtin:edit', 'builtin:bash', 'builtin:read_bash', 'builtin:stop_bash', 'builtin:list_bash'],
          onPermissionRequest: approveImplementation,
          streaming: true,
        });
        trackAiUsage(testWriterSession, run.testWriter);
        run.testWriter.sessionId = testWriterSession.sessionId;
        const testWriterCases = authoredTestCases(run.testCase.specification.testCases);
        const testWriterSpecification = { testCases: testWriterCases };
        const caseIds = testWriterCases.map((item) => item.id);
        run.testWriter.tasks = createTestWriterTasks(testWriterCases);
        const testWriterTaskList = testWriterCases.map((testCase, index) =>
          `${index + 1}. [${testCase.id}] Implement a test for this behavior: ${testCase.behavior}. Inputs/action: ${testCase.inputs} Expected outcome: ${testCase.expectedOutcome}`,
        ).join('\n');
        for (const task of run.testWriter.tasks) {
          task.startedAt = now();
          task.finishedAt = null;
          task.status = 'running';
        }
        await persistRun(run);
        async function runTestWriter(message) {
          const response = await testWriterSession.sendAndWait({
            prompt: message,
            responseSchema: testWriterResponseSchema,
          }, 1200000);
          const content = response?.data?.content;
          if (typeof content !== 'string') throw new Error('Test-writer agent returned no completion result.');
          run.testWriter.output += `${content}\n`;
          const result = JSON.parse(content);
          const testResults = result?.testResults;
          if (!['completed', 'blocked'].includes(result?.status) || typeof result.summary !== 'string' ||
              !Array.isArray(result.implementedCases) ||
              result.implementedCases.length !== caseIds.length ||
              result.implementedCases.some((id, index) => id !== caseIds[index]) ||
              !Array.isArray(result.failedCases) ||
              result.failedCases.some((id) => typeof id !== 'string' || !caseIds.includes(id)) ||
              new Set(result.failedCases).size !== result.failedCases.length ||
              !testResults || !Array.isArray(testResults.commands) ||
              testResults.commands.some((command) => typeof command !== 'string' || !command.trim()) ||
              !Number.isInteger(testResults.passed) || testResults.passed < 0 ||
              !Number.isInteger(testResults.failed) || testResults.failed < 0 || typeof testResults.output !== 'string') {
            throw new Error('Test-writer agent returned an invalid completion result.');
          }
          run.testWriter.summary = result.summary;
          run.testWriter.implementedCases = result.implementedCases;
          run.testWriter.failedCases = result.failedCases;
          run.testWriter.testResults = testResults;
          return result;
        }

        async function delegateProductionFix() {
          const failedCaseIds = run.testWriter.failedCases ?? [];
          if (!failedCaseIds.length || !run.testWriter.testResults?.output) {
            throw new Error('Test-writer reported failing tests without the relevant case IDs and test output.');
          }
          const failedCases = authoredTestCases(run.testCase.specification.testCases).filter((item) => failedCaseIds.includes(item.id));
          current = run.implementation;
          run.testWriter.fixHandoffAttempted = true;
          try {
            await startStep(run, run.implementation);
            const fix = await implement(`Fix the production-code behavior for these failing user-perspective test cases. The Test-writer owns all test files; do not create, edit, or delete tests, fixtures, snapshots, or test configuration, and do not run tests. Modify production code only.\n\nOriginal request:\n${prompt}\n\nRelevant failing test cases:\n${JSON.stringify(failedCases, null, 2)}\n\nFailing case IDs:\n${JSON.stringify(failedCaseIds)}\n\nFailing test commands:\n${JSON.stringify(run.testWriter.testResults.commands)}\n\nFailing test output (preserve this evidence):\n${run.testWriter.testResults.output}\n\nAddress the observable behavior described by these cases. Return the standard structured Implementation result; do not claim the tests pass because the Test-writer will rerun them.`);
            run.commitMessage = fix.commitMessage;
            run.testWriter.productionFixCompleted = true;
            await completeStep(run, run.implementation);
          } catch (error) {
            run.testWriter.finishedAt = now();
            run.testWriter.status = closed ? 'stopped' : 'failed';
            run.testWriter.output += `\nImplementation handoff failed: ${error.message}\n`;
            throw error;
          }
          current = run.testWriter;
        }

        function testRerunPrompt() {
          return `The Implementation agent has made a production-code fix. Rerun the same relevant tests against the existing test files, one test task per listed case, without merging or omitting any case. Do not edit any files during this rerun. Report implementedCases with every supplied case ID in the same order. Report exact commands, pass/fail counts, and complete output. If failures remain, return status "blocked" and include their case IDs and complete failure output; do not claim success.\n\nOrdered Test-writer tasks:\n${testWriterTaskList}\n\nComplete test-case specification:\n${JSON.stringify(testWriterSpecification, null, 2)}\n\nPrevious failing case IDs:\n${JSON.stringify(run.testWriter.failedCases)}\n\nPrevious failing test output:\n${run.testWriter.testResults?.output ?? ''}`;
        }

        let writerResult;
        if (run.testWriter.fixHandoffAttempted) {
          if (!run.testWriter.productionFixCompleted) await delegateProductionFix();
          current = run.testWriter;
          writerResult = await runTestWriter(testRerunPrompt());
        } else {
          writerResult = await runTestWriter(`Implement tests exclusively from the Test-case agent's complete specification below. Treat each numbered item as a separate, actionable task: implement one test for that case before moving to the next. Preserve the order and case ID; never add, omit, merge, split, or reorder cases. Return implementedCases with every supplied ID in that same order. Run the relevant tests and return all required case and test-result fields.\n\nOriginal request:\n${prompt}\n\nOrdered Test-writer tasks:\n${testWriterTaskList}\n\nComplete test-case specification:\n${JSON.stringify(testWriterSpecification, null, 2)}`);
          if (writerResult.testResults.failed > 0) {
            await delegateProductionFix();
            current = run.testWriter;
            writerResult = await runTestWriter(testRerunPrompt());
          }
        }

        const missingCases = caseIds.filter((id) => !writerResult.implementedCases.includes(id));
        if (writerResult.status !== 'completed' || writerResult.testResults.failed > 0 ||
            writerResult.testResults.passed < 1 || writerResult.testResults.commands.length < 1 || missingCases.length) {
          const failureDetail = writerResult.testResults.failed > 0
            ? `\nUnresolved test output:\n${writerResult.testResults.output}`
            : '';
          throw new Error(`Test-writer did not complete all specified cases with passing tests: ${writerResult.summary}${failureDetail}`);
        }
        for (const task of run.testWriter.tasks) {
          task.finishedAt = now();
          task.status = 'done';
        }
        await completeStep(run, run.testWriter);
      }

      if (needsIntegration) {
        if (!run.commitMessage) throw new Error('Recovery state is missing the implementation commit message.');
        current = run.integration.find((task) => task.status !== 'done') ?? run.integration[0];
        await integrate({
          run,
          git,
          gh,
          initialHead,
          sourceDirectory: root,
          commitMessage: run.commitMessage,
          now,
          isClosed: () => closed,
          onStepStart: async (task) => {
            current = task;
            await startStep(run, task);
          },
          onStepComplete: (task) => completeStep(run, task),
          onStepFailure: async (task) => {
            run.recovery.status = closed ? 'stopped' : 'failed';
            run.recovery.currentStepId = task.id;
            await persistRun(run);
          },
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
              await implementConflicts(conflicts);
              current.finishedAt = now();
              current.status = 'done';
            } catch (error) {
              current.finishedAt = now();
              current.status = closed ? 'stopped' : 'failed';
              current.output += `\nError: ${error.message}\n`;
              throw error;
            } finally {
              current = run.integration[1];
            }
          },
        });
      }
      if (run.recovery.status === 'running') {
        run.recovery.status = 'completed';
        run.recovery.currentStepId = null;
        await persistRun(run);
      }

      async function implementConflicts(conflicts) {
        if (!implementationSession) throw new Error('The implementation session is unavailable for conflict resolution.');
        const resolution = await implementationSession.sendAndWait({
          prompt: `Resolve the merge conflicts in ${worktree} on branch ${run.branch}. Only modify these paths: ${JSON.stringify(conflicts)}. Do not stage or commit changes. Preserve the intent of the original request.${instructions.integration ? `\n\nProject-specific integration instructions:\n${instructions.integration}` : ''}\n\n${prompt}`,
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
        const value = JSON.parse(resolution?.data?.content ?? '');
        if (value.status !== 'completed') throw new Error(`Implementation blocked: ${value.summary}`);
      }
    } catch (error) {
      if (closed) {
        markStopped(run);
      } else {
        for (const task of run.testWriter.tasks ?? []) {
          if (task.status !== 'running' && !(current === run.testWriter && task.status === 'pending')) continue;
          task.finishedAt = now();
          task.status = 'failed';
          task.output += `\nError: ${error.message}\n`;
        }
        if (current === run.implementation && !activeImplementationTask) {
          const task = run.implementation.tasks?.find((entry) => entry.status === 'pending');
          if (task) {
            task.startedAt = current.startedAt;
            task.finishedAt = now();
            task.status = 'failed';
            task.output += `\nError: ${error.message}\n`;
            run.recovery.currentStepId = task.id;
          }
        }
        current.finishedAt = now();
        current.status = 'failed';
        current.output += `\nError: ${error.message}\n`;
        run.recovery.status = 'failed';
        run.recovery.currentStepId ??= current.id;
      }
      try {
        await persistRun(run);
      } catch (persistError) {
        onError(persistError);
      }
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
      if (activeRun === run && activeRecoveryRelease) {
        const release = activeRecoveryRelease;
        activeRecoveryRelease = undefined;
        try {
          await release();
        } catch (error) {
          onError(error);
        }
      }
    }
  }

  function validatePrompt(prompt) {
    if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > 10000) {
      throw new Error('Prompt must contain between 1 and 10000 characters.');
    }
  }

  function launchExecution(run, prompt) {
    activeRun = run;
    const completion = execute(run, prompt);
    activeCompletion = completion;
    const clearActive = () => {
      if (activeCompletion === completion) activeCompletion = undefined;
      if (activeRun === run) activeRun = undefined;
    };
    void completion.then(clearActive, clearActive);
    return completion;
  }

  function launch(prompt) {
    const run = {
      id: randomUUID(),
      ownerSessionId,
      prompt,
      recovery: { status: 'running', currentStepId: 'name', lastCompletedStepId: null },
      cwd: null,
      branch: null,
      tasks: [
        { id: 'name', label: 'Create a branch name', status: 'pending', output: '', startedAt: null, finishedAt: null },
        { id: 'pull', label: 'Pull from default branch', status: 'pending', output: '', startedAt: null, finishedAt: null },
        { id: 'branch', label: 'Create branch and worktree', status: 'pending', output: '', startedAt: null, finishedAt: null },
      ],
      planning: { id: 'planning', label: 'Define tasks from prompt', status: 'pending', output: '', startedAt: null, finishedAt: null, sessionId: null, tasks: [] },
      testCase: { id: 'test-cases', label: 'Define behavior-focused test cases', status: 'pending', output: '', startedAt: null, finishedAt: null, sessionId: null, specification: null },
      implementation: { id: 'implementation', label: 'Implement request', status: 'pending', output: '', startedAt: null, finishedAt: null, sessionId: null },
      testWriter: { id: 'test-writer', label: 'Implement and run tests', status: 'pending', output: '', startedAt: null, finishedAt: null, sessionId: null, tasks: [] },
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
    const completion = launchExecution(run, prompt);
    return { run, completion };
  }

  async function recover(id, expectedState) {
    await ready;
    if (closed) throw new Error('Dev Flow is shutting down.');
    const run = runs.get(id);
    if (!run) throw Object.assign(new Error('Run not found.'), { statusCode: 404 });
    if (activeCompletion && activeRun === run && run.recovery.status === expectedState) {
      await activeCompletion;
    }
    if (activeCompletion || queueProcessing) {
      throw Object.assign(new Error('A Dev Flow is already running in this session.'), { statusCode: 409 });
    }
    if (run.recovery.status !== expectedState) {
      throw Object.assign(new Error(`Only ${expectedState} runs can be recovered.`), { statusCode: 409 });
    }
    if (typeof run.prompt !== 'string' || !run.prompt.trim()) {
      throw new Error('The saved run is missing its original prompt.');
    }
    await recoveryStore.flush();
    const release = await recoveryStore.claim(run.id, expectedState);
    activeRecoveryRelease = release;
    const step = run.recovery.currentStepId
      ? runTasks(run).find((task) => task.id === run.recovery.currentStepId) ??
        (run.recovery.currentStepId === 'implementation' ? run.implementation : undefined)
      : runTasks(run).find((task) => !['done', 'skipped'].includes(task.status));
    if (run.recovery.currentStepId && !step) {
      activeRecoveryRelease = undefined;
      await release();
      throw new Error('The saved run points to an unknown recovery step.');
    }
    if (!step) {
      run.recovery.status = 'completed';
      run.recovery.currentStepId = null;
      try {
        await persistRun(run);
      } finally {
        activeRecoveryRelease = undefined;
        await release();
      }
      return run;
    }
    run.recovery.status = 'running';
    run.recovery.currentStepId = step.id;
    launchExecution(run, run.prompt);
    await persistRun(run);
    return run;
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
        const tasks = [...run.tasks, run.planning, run.testCase, run.implementation, run.testWriter, ...run.integration];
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
    retry(id) { return recover(id, 'failed'); },
    resume(id) { return recover(id, 'stopped'); },
    async removeRun(id) {
      await ready;
      if (closed) throw new Error('Dev Flow is shutting down.');
      const removed = await recoveryStore.remove(id);
      runs.delete(id);
      return removed;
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
    async listPersisted() {
      await ready;
      await recoveryStore.flush();
      return recoveryStore.load();
    },
    list() { return [...runs.values()]; },
    ready,
    async flush() {
      await ready;
      await recoveryStore.flush();
    },
    async close() {
      await ready;
      closed = true;
      if (activeRun?.recovery.status === 'running') {
        markStopped(activeRun);
        await persistRun(activeRun);
      }
      const results = await Promise.all([...clients].map((client) => client.stop()));
      const errors = results.flat();
      await recoveryStore.flush();
      if (errors.length) throw new AggregateError(errors, 'Could not stop Copilot sessions');
    },
  };
}
