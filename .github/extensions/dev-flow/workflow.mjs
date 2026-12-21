import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { access, mkdir, realpath } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { implementationAgent, userQuestionGuidance } from './implementation-agent.mjs';
import { taskPlanningAgent } from './task-planning-agent.mjs';
import { testCaseAgent, testCaseResponseSchema } from './test-case-agent.mjs';
import { integrate } from './integration-agent.mjs';
import { createRecoveryStore } from './recovery-store.mjs';

const execFileAsync = promisify(execFile);
const verificationAttempts = 3;
const blockedResolutionAttempts = 3;

function blockedStepChoice(answer) {
  const requestsSolution = /\b(solution|solve|fix)\b/i.test(answer);
  const requestsInterruption = /\b(interrupt|stop|cancel)\b/i.test(answer);
  if (requestsSolution === requestsInterruption) return undefined;
  return requestsSolution ? 'solution' : 'interrupt';
}

function normalizeQuestionOptions(options) {
  if (options === undefined) return undefined;
  if (!Array.isArray(options) || !options.length || options.some((option) => typeof option !== 'string' || !option.trim())) {
    throw new Error('Question options must be a non-empty list of strings.');
  }
  const normalized = [];
  for (const option of options) {
    const value = option.trim();
    if (!normalized.some((existing) => existing.toLowerCase() === value.toLowerCase())) normalized.push(value);
  }
  const otherIndex = normalized.findIndex((option) => option.toLowerCase() === 'other');
  if (otherIndex < 0) normalized.push('Other');
  else normalized[otherIndex] = 'Other';
  return normalized;
}

function submittedResponse(value, options) {
  if (typeof value === 'string') {
    if (!value.trim() || value.length > 10000) {
      throw Object.assign(new Error('Answer must contain between 1 and 10000 characters.'), { statusCode: 400 });
    }
    return { answer: value.trim() };
  }
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).some((key) => !['selectedOption', 'otherText'].includes(key)) ||
      typeof value.selectedOption !== 'string' || !value.selectedOption.trim() || !options?.includes(value.selectedOption.trim())) {
    throw Object.assign(new Error('Choose a valid answer option.'), { statusCode: 400 });
  }
  const selectedOption = value.selectedOption.trim();
  if (selectedOption === 'Other') {
    if (typeof value.otherText !== 'string' || !value.otherText.trim() || value.otherText.length > 10000) {
      throw Object.assign(new Error('Other answers must contain between 1 and 10000 characters.'), { statusCode: 400 });
    }
    const otherText = value.otherText.trim();
    return { answer: 'Other: ' + otherText, response: { selectedOption, otherText } };
  }
  if (value.otherText !== undefined) {
    throw Object.assign(new Error('Free-text answers are only valid with the Other option.'), { statusCode: 400 });
  }
  return { answer: 'Selected option: ' + selectedOption, response: { selectedOption } };
}

export const implementationVerificationResponseSchema = {
  type: 'object',
  properties: {
    status: { type: 'string', enum: ['completed', 'blocked'] },
    summary: { type: 'string' },
    question: { type: 'string' },
    options: { type: 'array', items: { type: 'string', minLength: 1 } },
    commitMessage: { type: 'string' },
    implementedCases: { type: 'array', items: { type: 'string' } },
    testResults: {
      type: 'object',
      properties: {
        commands: { type: 'array', items: { type: 'string' } },
        passed: { type: 'integer', minimum: 0 },
        failed: { type: 'integer', minimum: 0 },
        output: { type: 'string' },
      },
      required: ['commands', 'passed', 'failed', 'output'],
      additionalProperties: false,
    },
  },
  required: ['status', 'summary', 'question', 'options', 'commitMessage', 'implementedCases', 'testResults'],
  additionalProperties: false,
};

export const implementationResponseSchema = {
  type: 'object',
  properties: {
    status: { type: 'string', enum: ['completed', 'blocked'] },
    summary: { type: 'string' },
    question: { type: 'string' },
    options: { type: 'array', items: { type: 'string', minLength: 1 } },
    commitMessage: { type: 'string' },
  },
  required: ['status', 'summary', 'question', 'options', 'commitMessage'],
  additionalProperties: false,
};

export function createWorkflow({ ownerSessionId, worktreeDirectory, recoveryDirectory = join(worktreeDirectory, '..', 'runs'), createClient, getWorkingDirectory, getProjectInstructions = async () => ({}), openProjectInstruction = async () => ({}), approveImplementation, isSessionActive = async () => false, runGit = execFileAsync, runGh = execFileAsync, runShell = execFileAsync, onError, now = Date.now }) {
  const runs = new Map();
  const queue = [];
  const clients = new Set();
  let closed = false;
  let queueProcessing = false;
  let activeCompletion;
  let activeRun;
  let activeRecoveryRelease;
  const answerWaiters = new Map();
  let recoveryStore;

  function authoredTestCases(testCases) {
    return testCases.filter((testCase) => testCase.author === undefined || testCase.author === testCaseAgent.name);
  }

  function runTasks(run) {
    return [
      ...run.tasks, run.planning, run.testCase, ...(run.implementation.tasks ?? []), run.implementation,
      ...(run.implementation.verification ? [run.implementation.verification] : []), ...run.integration,
    ];
  }

  function markStopped(run) {
    for (const task of runTasks(run)) {
      if (!['running', 'waiting'].includes(task.status)) continue;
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
      const legacyTestWriter = run.testWriter;
      run.implementation.verification ??= {
        id: 'implementation-tests',
        label: 'Implement tests and run verification',
        status: legacyTestWriter?.status === 'done' ? 'done' : 'pending',
        output: legacyTestWriter?.output ?? '',
        startedAt: legacyTestWriter?.startedAt ?? null,
        finishedAt: legacyTestWriter?.finishedAt ?? null,
        ...(legacyTestWriter?.testResults ? { testResults: legacyTestWriter.testResults } : {}),
        ...(legacyTestWriter?.implementedCases ? { implementedCases: legacyTestWriter.implementedCases } : {}),
      };
      if (run.recovery.currentStepId === 'test-writer' || run.recovery.currentStepId?.startsWith('test-writer-')) {
        run.recovery.currentStepId = run.implementation.verification.id;
      }
      delete run.testWriter;
      if (run.recovery.status === 'running') {
        markStopped(run);
        await store.save(run);
      } else if (run.recovery.status === 'waiting') {
        run.recovery.status = 'failed';
        delete run.recovery.question;
        delete run.recovery.options;
        delete run.recovery.choiceRequired;
        for (const task of runTasks(run)) {
          if (task.status !== 'waiting') continue;
          task.status = 'failed';
          task.finishedAt ??= now();
        }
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

  async function git(cwd, args, task, gitDirectory = false) {
    const commandArgs = gitDirectory ? ['--git-dir', cwd, ...args] : args;
    task.output += `$ git ${commandArgs.join(' ')}\n`;
    try {
      const { stdout, stderr } = await runGit('git', commandArgs, {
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

  async function isBareRepository(cwd, task) {
    const probeArgs = ['--git-dir', cwd, 'rev-parse', '--is-bare-repository'];
    let probeError;
    try {
      const result = await runGit('git', probeArgs, {
        cwd,
        maxBuffer: 1024 * 1024,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
      });
      if (result.stdout.trim() === 'true') {
        task.output += `$ git ${probeArgs.join(' ')}\n${result.stdout || ''}${result.stderr || ''}`;
        return true;
      }
    } catch (error) {
      probeError = error;
    }
    try {
      return (await git(cwd, ['rev-parse', '--is-bare-repository'], task)).trim() === 'true';
    } catch (error) {
      if (probeError) {
        task.output += `Bare-repository probe failed: ${probeError.stderr || probeError.message}\n`;
      }
      throw error;
    }
  }

  async function worktreeFunction(cwd, command, args, task) {
    task.output += `$ ${command} ${args.join(' ')}\n`;
    try {
      const { stdout, stderr } = await runShell('zsh', [
        '-ic',
        '(( $+functions[$1] )) || { print -u2 "Required worktree function is unavailable: $1"; exit 1; }; "$@"',
        'dev-flow', command, ...args,
      ], {
        cwd,
        maxBuffer: 1024 * 1024,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
      });
      task.output += `${stdout || ''}${stderr || ''}`;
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
    let sourceIsBare = run.sourceIsBare ?? false;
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
        sourceIsBare = await isBareRepository(cwd, naming);
        root = (await git(cwd, sourceIsBare
          ? ['rev-parse', '--absolute-git-dir']
          : ['rev-parse', '--show-toplevel'], naming, sourceIsBare)).trim();
        if (!root) throw new Error('Git did not return a repository root.');
        run.sourceIsBare = sourceIsBare;
        run.sourceDirectory = root;
        run.cwd = root;
        await persistRun(run);
      }
      const sourceGit = (args, task) => git(root, args, task, sourceIsBare);
      client = createClient(worktree ?? root);
      clients.add(client);
      const instructions = await getProjectInstructions();

      if (naming.status !== 'done') {
        current = naming;
        if (!sourceIsBare && await sourceGit(['status', '--porcelain=v1', '-z', '--untracked-files=all'], naming)) {
          throw new Error('The checkout must be clean before starting Dev Flow.');
        }
        sourceHead = (await sourceGit(['rev-parse', '--verify', 'HEAD'], naming)).trim();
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
        await sourceGit(['check-ref-format', '--branch', name], naming);
        run.branch = name;
        await completeStep(run, naming);
      }
      if (!run.branch || !sourceHead) throw new Error('Recovery state is missing the source branch or commit.');

      if (pull.status !== 'done') {
        current = pull;
        await startStep(run, pull);
        if ((!sourceIsBare && await sourceGit(['status', '--porcelain=v1', '-z', '--untracked-files=all'], pull)) ||
            (await sourceGit(['rev-parse', '--verify', 'HEAD'], pull)).trim() !== sourceHead) {
          throw new Error('The original checkout changed during setup.');
        }
        const remoteHead = await sourceGit(['ls-remote', '--symref', 'origin', 'HEAD'], pull);
        const match = remoteHead.match(/^ref:\s+refs\/heads\/([^\s]+)\s+HEAD$/m);
        if (!match) throw new Error('Could not determine the origin default branch.');
        base = match[1];
        await sourceGit(['check-ref-format', '--branch', base], pull);
        await sourceGit(['fetch', '--no-tags', 'origin', `refs/heads/${base}:refs/remotes/origin/${base}`], pull);
        initialHead = (await sourceGit(['rev-parse', '--verify', `refs/remotes/origin/${base}`], pull)).trim();
        if (!initialHead) throw new Error('Could not resolve the origin default branch after fetching.');
        run.baseBranch = base;
        run.initialHead = initialHead;
        await completeStep(run, pull);
      }
      if (!base) base = run.baseBranch;
      if (!initialHead) initialHead = run.initialHead;
      if (!base || !initialHead) throw new Error('Recovery state is missing the default branch or base commit.');

      if (branch.status !== 'done') {
        current = branch;
        await startStep(run, branch);
        if ((!sourceIsBare && await sourceGit(['status', '--porcelain=v1', '-z', '--untracked-files=all'], branch)) ||
            (await sourceGit(['rev-parse', '--verify', 'HEAD'], branch)).trim() !== sourceHead) {
          throw new Error('The original checkout changed during setup.');
        }
        if (run.branch === base || run.branch === (await sourceGit(['branch', '--show-current'], branch)).trim()) {
          throw new Error('The task branch must differ from the source and origin default branches.');
        }
        await mkdir(worktreeDirectory, { recursive: true, mode: 0o700 });
        if (!run.setupDirectory) {
          const commonDirectory = (await sourceGit(['rev-parse', '--git-common-dir'], branch)).trim();
          const commonRoot = isAbsolute(commonDirectory) ? commonDirectory : resolve(root, commonDirectory);
          const commonIsBare = (await git(commonRoot, ['rev-parse', '--is-bare-repository'], branch, true)).trim() === 'true';
          run.setupDirectory = commonIsBare ? commonRoot : join(worktreeDirectory, run.id);
          run.setupNeedsClone = !commonIsBare;
          await persistRun(run);
        }
        let setupDirectory = run.setupDirectory;
        if (run.setupNeedsClone) {
          let cloneExists = true;
          try {
            await access(setupDirectory);
          } catch (error) {
            if (error.code !== 'ENOENT') throw error;
            cloneExists = false;
          }
          if (!cloneExists) {
            const remote = (await sourceGit(['remote', 'get-url', 'origin'], branch)).trim();
            if (!remote) throw new Error('Origin has no clone URL.');
            const cloneUrl = isAbsolute(remote) || remote.includes(':') ? remote : resolve(root, remote);
            await worktreeFunction(worktreeDirectory, 'cw', [cloneUrl, setupDirectory], branch);
          }
          if ((await git(setupDirectory, ['rev-parse', '--is-bare-repository'], branch, true)).trim() !== 'true') {
            throw new Error('cw did not create the expected bare repository.');
          }
          await git(setupDirectory, ['fetch', '--no-tags', 'origin', `refs/heads/${base}:refs/remotes/origin/${base}`], branch, true);
        }
        setupDirectory = await realpath(setupDirectory);
        run.setupDirectory = setupDirectory;
        await persistRun(run);
        worktree = join(setupDirectory, run.branch.replaceAll('/', '-'));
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
          const setupGit = (args) => git(setupDirectory, args, branch, true);
          const existingBranch = (await setupGit(['branch', '--list', '--format=%(refname:short)', run.branch])).trim();
          if (existingBranch && existingBranch !== run.branch) {
            throw new Error(`A different branch matched the requested name ${run.branch}.`);
          }
          if (existingBranch && (await setupGit(['rev-parse', '--verify', `refs/heads/${run.branch}`])).trim() !== initialHead) {
            throw new Error('The existing branch does not match the recorded setup checkpoint.');
          }
          if (!existingBranch) await setupGit(['branch', run.branch, initialHead]);
        }
        await worktreeFunction(setupDirectory, 'sw', [run.branch], branch);
        const actualRoot = (await git(worktree, ['rev-parse', '--show-toplevel'], branch)).trim();
        const actualBranch = (await git(worktree, ['branch', '--show-current'], branch)).trim();
        const actualHead = (await git(worktree, ['rev-parse', '--verify', 'HEAD'], branch)).trim();
        if (actualRoot !== worktree || actualBranch !== run.branch || actualHead !== initialHead ||
            await git(worktree, ['status', '--porcelain=v1', '-z', '--untracked-files=all'], branch)) {
          throw new Error(`Expected a clean worktree for branch ${run.branch} at ${initialHead}, found ${actualBranch || '(detached)'} at ${actualHead || '(unknown)'}.`);
        }
        run.cwd = worktree;
        await completeStep(run, branch);
      } else {
        worktree = run.cwd;
        const expectedWorktree = run.setupDirectory
          ? join(run.setupDirectory, run.branch.replaceAll('/', '-'))
          : join(worktreeDirectory, run.id);
        if (worktree !== expectedWorktree) {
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
          prompt: `Define an ordered, request-specific list of actionable implementation tasks for the following request. Make each task independently implementable and order tasks by dependency. The Implementation agent owns production changes, test changes, and test execution. Include test work when the request calls for it; do not exclude test-only tasks. Return only the tasks; do not implement them.${instructions.planning ? `\n\nProject-specific task-planning instructions:\n${instructions.planning}` : ''}\n\nRequest:\n${prompt}`,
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
      const needsImplementation = run.implementation.tasks.some((task) => !['done', 'skipped'].includes(task.status)) ||
        run.implementation.verification.status !== 'done';
      const needsIntegration = run.integration.some((task) => !['done', 'skipped'].includes(task.status));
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

      async function implement(message) {
        if (!implementationSession) throw new Error('The implementation session is unavailable.');
        let nextPrompt = message;
        for (let attempt = 0; attempt <= blockedResolutionAttempts; attempt++) {
          const implementationResponse = await implementationSession.sendAndWait({
            prompt: nextPrompt,
            responseSchema: implementationResponseSchema,
          }, 1200000);
          const result = JSON.parse(implementationResponse?.data?.content ?? '');
          if (!['completed', 'blocked'].includes(result.status) || typeof result.summary !== 'string' ||
              typeof result.commitMessage !== 'string') {
            throw new Error('Implementation agent returned an invalid completion result.');
          }
          if (result.status === 'blocked') {
            const obstacle = `Implementation blocked: ${result.summary}`;
            if (attempt === blockedResolutionAttempts) throw new Error(obstacle);
            nextPrompt = `The previous attempt did not complete this task: ${obstacle}\n\nDo not ask the user what Dev Flow should do. Use the original request, project instructions, repository conventions, and available evidence to choose a conservative behavior, state the assumption, and continue implementing the task. If the obstacle is an actual permission or external-system limit, explain it without asking a question.\n\nOriginal task:\n${message}`;
            continue;
          }
          if (!observedMessages.has(implementationResponse?.data?.messageId) &&
              !streamedMessages.has(implementationResponse?.data?.messageId)) {
            run.implementation.output += `\n${implementationResponse.data.content}\n`;
            if (activeImplementationTask) activeImplementationTask.output += `\n${implementationResponse.data.content}\n`;
          }
          return result;
        }
        throw new Error('Implementation agent could not resolve the blocked task.');
      }

      async function runImplementation() {
        if (run.implementation.status !== 'running') await startStep(run, run.implementation);
        for (const [index, task] of run.implementation.tasks.entries()) {
          if (['done', 'skipped'].includes(task.status)) continue;
          current = run.implementation;
          activeImplementationTask = task;
          await startStep(run, task);
          try {
            const result = await implement(`Handle task ${index + 1} of ${run.implementation.tasks.length} in ${worktree} on branch ${run.branch}. Make the requested production and test changes. Run relevant checks for this task before moving on. Return completed only after this task and its checks pass, even if later tasks remain.${instructions.implementation ? `\n\nProject-specific implementation instructions:\n${instructions.implementation}` : ''}\n\nOriginal request:\n${prompt}\n\nOrdered implementation tasks:\n${run.planning.tasks.map((plannedTask, plannedIndex) => `${plannedIndex + 1}. ${plannedTask}`).join('\n')}\n\nCurrent task:\n${index + 1}. ${task.label}\n\nHandle only the current task, preserve earlier work, and return a commit message summarizing the overall request.`);
            run.commitMessage = result.commitMessage;
            await completeStep(run, task);
          } catch (error) {
            task.finishedAt = now();
            task.status = closed ? 'stopped' : 'failed';
            throw error;
          }
        }

        const verification = run.implementation.verification;
        if (verification.status !== 'done') {
          let previousFailure = ['failed', 'waiting'].includes(verification.status) && verification.output
            ? `\n\nPrevious verification attempt:\n${verification.output}`
            : '';
          current = run.implementation;
          activeImplementationTask = verification;
          await startStep(run, verification);
          try {
            const testCases = authoredTestCases(run.testCase.specification?.testCases ?? []);
            const caseIds = testCases.map((testCase) => testCase.id);
            for (let attempt = 1; attempt <= verificationAttempts; attempt++) {
              if (closed) throw new Error('Dev Flow is shutting down.');
              const verificationResponse = await implementationSession.sendAndWait({
                prompt: `Complete the test work for this request in ${worktree} on branch ${run.branch}. Implement a focused automated test for each supplied behavior case, preserving each case ID and expected outcome. Run the relevant tests and checks. If any check fails, fix the production behavior or test and rerun it; also resolve configuration, dependency, or tool version issues where permitted, following repository instructions and lockfiles. Investigate and repair the reported problem rather than merely repeating the failed command. Do not report success while failures remain. Resolve unspecified behavior from the request and repository conventions; never ask the user what Dev Flow should do. If blocked, explain the concrete obstacle in summary without a question. ${userQuestionGuidance} Never request secrets. Return every supplied case ID in order, the exact test and check commands, pass/fail counts, and complete useful output. If no behavior cases were supplied, still run the relevant existing tests and report the results. Return status "completed" only when every supplied case is implemented, all relevant checks pass, and at least one test passes when behavior cases were supplied.${instructions.implementation ? `\n\nProject-specific implementation instructions:\n${instructions.implementation}` : ''}\n\nOriginal request:\n${prompt}${previousFailure}\n\nTest-case specification:\n${JSON.stringify({ testCases }, null, 2)}`,
                responseSchema: implementationVerificationResponseSchema,
              }, 1200000);
              if (closed) throw new Error('Dev Flow is shutting down.');
              const content = verificationResponse?.data?.content;
              if (typeof content === 'string' && !observedMessages.has(verificationResponse?.data?.messageId) &&
                  !streamedMessages.has(verificationResponse?.data?.messageId)) {
                verification.output += `${content}\n`;
                run.implementation.output += `\n${content}\n`;
              }
              let result;
              try {
                if (typeof content !== 'string') throw new Error('Implementation returned no test verification result.');
                result = JSON.parse(content);
                const testResults = result?.testResults;
                if (!['completed', 'blocked'].includes(result?.status) || typeof result.summary !== 'string' ||
                    typeof result.commitMessage !== 'string' || !Array.isArray(result.implementedCases) ||
                    result.implementedCases.some((id) => typeof id !== 'string') ||
                    !testResults || !Array.isArray(testResults.commands) ||
                    testResults.commands.some((command) => typeof command !== 'string' || !command.trim()) ||
                    !Number.isInteger(testResults.passed) || testResults.passed < 0 ||
                    !Number.isInteger(testResults.failed) || testResults.failed < 0 ||
                    typeof testResults.output !== 'string') {
                  throw new Error('Implementation returned an invalid test verification result.');
                }
                verification.implementedCases = result.implementedCases;
                verification.testResults = testResults;
                if (result.status !== 'completed' || testResults.failed > 0 || (caseIds.length > 0 && testResults.passed < 1)) {
                  throw Object.assign(new Error(`Implementation could not complete test verification: ${result.summary}\n${testResults.output}`), {
                    reason: `Verification blocked: ${result.summary}`,
                  });
                }
                if (testResults.commands.length < 1 || result.implementedCases.length !== caseIds.length ||
                    result.implementedCases.some((id, index) => id !== caseIds[index])) {
                  throw new Error('Implementation returned an invalid test verification result.');
                }
              } catch (error) {
                if (attempt === verificationAttempts) throw error;
                const evidence = `Verification attempt ${attempt} failed: ${error.message}`;
                verification.output += `\n${evidence}\n`;
                run.implementation.output += `\n${evidence}\n`;
                previousFailure = `\n\nPrevious verification attempt failed. Diagnose and fix the underlying issues, then rerun the relevant checks:\n${evidence}\n${content ?? ''}`;
                await persistRun(run);
                continue;
              }
              if (result.commitMessage.trim()) run.commitMessage = result.commitMessage;
              await completeStep(run, verification);
              break;
            }
          } catch (error) {
            verification.finishedAt = now();
            verification.status = closed ? 'stopped' : 'failed';
            verification.output += `\nError: ${error.message}\n`;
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
        await completeStep(run, run.testCase);
      }

      if (needsTestCases) await runTestCases();
      if (needsImplementation) await runImplementation();
      if (!needsImplementation && run.implementation.status !== 'done') {
        run.implementation.finishedAt ??= now();
        run.implementation.status = 'done';
      }

      if (needsIntegration) {
        if (!run.commitMessage) throw new Error('Recovery state is missing the implementation commit message.');
        current = run.integration.find((task) => task.status !== 'done') ?? run.integration[0];
        await integrate({
          run,
          git,
          gh,
          sourceIsBare,
          initialHead,
          sourceDirectory: root,
          commitMessage: run.commitMessage,
          now,
          isClosed: () => closed,
          onStepStart: async (task) => {
            current = task;
            await startStep(run, task);
          },
          onStepComplete: (task, status) => completeStep(run, task, status),
          onStepFailure: async (task, error) => {
            run.recovery.status = closed ? 'stopped' : 'failed';
            run.recovery.currentStepId = task.id;
            run.recovery.reason = error.message;
            delete run.recovery.question;
            delete run.recovery.options;
            await persistRun(run);
          },
          resolveConflicts: async (conflicts, previousFailure) => {
            current = run.implementation;
            if (typeof current.startedAt === 'number' && typeof current.finishedAt === 'number') {
              current.elapsedMs = (current.elapsedMs ?? 0) + current.finishedAt - current.startedAt;
            }
            current.startedAt = now();
            current.finishedAt = null;
            current.status = 'running';
            current.output += '\nResolving merge conflicts.\n';
            try {
              const resolution = await implementConflicts(conflicts, previousFailure);
              current.finishedAt = now();
              current.status = 'done';
              return resolution;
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

      async function implementConflicts(conflicts, previousFailure = '') {
        if (!implementationSession) throw new Error('The implementation session is unavailable for conflict resolution.');
        const resolution = await implementationSession.sendAndWait({
          prompt: `Resolve the merge conflicts in ${worktree} on branch ${run.branch}. Only modify these paths: ${JSON.stringify(conflicts)}. Do not stage or commit changes. Preserve the intent of the original request. Inspect the repository state to determine whether each conflict is resolved; never ask the user to confirm that conflicts are resolved. Resolve ambiguity using the original request and repository conventions. Report blocked only if the conflicts cannot be resolved within the supplied constraints; explain the concrete obstacle without a question. ${userQuestionGuidance} Never request secrets. Otherwise set question to an empty string.${instructions.integration ? `\n\nProject-specific integration instructions:\n${instructions.integration}` : ''}${previousFailure ? `\n\nThe previous conflict-resolution attempt did not resolve the conflicts. Diagnose and fix this specific problem before returning:\n${previousFailure}` : ''}\n\n${prompt}`,
          responseSchema: implementationResponseSchema,
        }, 1200000);
        const value = JSON.parse(resolution?.data?.content ?? '');
        if (!['completed', 'blocked'].includes(value.status)) {
          throw new Error('Implementation agent returned an invalid conflict-resolution result.');
        }
        if (value.status === 'blocked') throw new Error(`Conflict resolution is blocked: ${value.summary}`);
        return value;
      }
    } catch (error) {
      if (closed) {
        markStopped(run);
      } else {
        if (current === run.implementation && !activeImplementationTask) {
          const task = run.implementation.tasks?.find((entry) => entry.status === 'pending') ??
            (run.implementation.verification?.status === 'pending' ? run.implementation.verification : undefined);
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
        delete run.recovery.question;
        delete run.recovery.options;
        run.recovery.reason = error.reason || error.message;
        run.recovery.currentStepId ??= current.id;
      }
      await persistRun(run);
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
    const completion = (async () => {
      const clarifications = run.recovery.clarifications ?? [];
      const context = clarifications.length
        ? `\n\nUser clarifications for this flow:\n${clarifications.map(({ reason, question, answer }) => `Obstacle: ${reason}\nQuestion: ${question}\nAnswer: ${answer}`).join('\n\n')}`
        : '';
      await execute(run, prompt + context);
    })();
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
      implementation: {
        id: 'implementation', label: 'Implement request', status: 'pending', output: '', startedAt: null, finishedAt: null, sessionId: null,
        verification: {
          id: 'implementation-tests', label: 'Implement tests and run verification', status: 'pending',
          output: '', startedAt: null, finishedAt: null,
        },
      },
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

  async function answer(id, value) {
    await ready;
    if (closed) throw new Error('Dev Flow is shutting down.');
    if (typeof value === 'string') {
      if (!value.trim() || value.length > 10000) {
        throw Object.assign(new Error('Answer must contain between 1 and 10000 characters.'), { statusCode: 400 });
      }
    } else if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw Object.assign(new Error('Answer must contain between 1 and 10000 characters.'), { statusCode: 400 });
    }
    const run = runs.get(id);
    if (!run) throw Object.assign(new Error('Run not found.'), { statusCode: 404 });
    if (run.recovery.status !== 'waiting') throw Object.assign(new Error('This flow is not waiting for an answer.'), { statusCode: 409 });
    const submitted = submittedResponse(value, run.recovery.options);
    if (activeCompletion && activeRun !== run) throw Object.assign(new Error('A Dev Flow is already running in this session.'), { statusCode: 409 });
    if (queueProcessing && activeRun !== run) throw Object.assign(new Error('A Dev Flow is already running in this session.'), { statusCode: 409 });
    if (run.ownerSessionId !== ownerSessionId && await isSessionActive(run.ownerSessionId)) {
      throw Object.assign(new Error('Answer this question in the dashboard of the session running this flow.'), { statusCode: 409 });
    }
    const choice = run.recovery.choiceRequired ? blockedStepChoice(submitted.answer) : undefined;
    if (run.recovery.choiceRequired && !choice) {
      throw Object.assign(new Error('Choose whether Copilot should find a solution or interrupt the flow.'), { statusCode: 400 });
    }
    await recoveryStore.flush();
    const release = await recoveryStore.claim(run.id, 'waiting');
    try {
      if (run.recovery.status !== 'waiting') throw Object.assign(new Error('This flow is not waiting for an answer.'), { statusCode: 409 });
      const queuedItem = queue.find((item) => item.runId === run.id);
      if (choice === 'interrupt') {
        delete run.recovery.choiceRequired;
        delete run.recovery.options;
        markStopped(run);
        if (queuedItem) queuedItem.status = 'stopped';
        await persistRun(run);
        const wake = answerWaiters.get(id);
        if (wake) {
          answerWaiters.delete(id);
          wake();
        }
        return run;
      }
      const answer = choice === 'solution'
        ? `Please try to find a solution. User's answer: ${submitted.answer}`
        : submitted.answer;
      (run.recovery.clarifications ??= []).push({
        reason: run.recovery.reason,
        question: run.recovery.question,
        ...(run.recovery.options ? { options: run.recovery.options } : {}),
        answer,
        ...(submitted.response ? { response: submitted.response } : {}),
      });
      run.ownerSessionId = ownerSessionId;
      run.recovery.status = 'running';
      if (queuedItem) queuedItem.status = 'running';
      delete run.recovery.choiceRequired;
      delete run.recovery.options;
      delete run.recovery.question;
      delete run.recovery.reason;
      await persistRun(run);
      const wake = answerWaiters.get(id);
      if (wake) {
        answerWaiters.delete(id);
        wake();
      } else if (!activeCompletion) {
        launchExecution(run, run.prompt);
      }
    } finally {
      await release();
    }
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
        const tasks = runTasks(run);
        if (item.status !== 'stopped') {
          item.status = tasks.some((task) => task.status === 'failed') ? 'failed'
            : tasks.some((task) => task.status === 'blocked') ? 'blocked' : 'done';
        }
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
    answer,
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
      const persistedRuns = await recoveryStore.load();
      const persistedRunIds = new Set(persistedRuns.map((run) => run.id));
      for (const id of runs.keys()) {
        if (!persistedRunIds.has(id) && id !== activeRun?.id) runs.delete(id);
      }
      return persistedRuns;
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
      for (const wake of answerWaiters.values()) wake();
      answerWaiters.clear();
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
