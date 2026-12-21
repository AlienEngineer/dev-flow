import { afterEach, describe, expect, test } from 'bun:test';
import { access, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { registerSession } from './sessions.mjs';
import { createRecoveryStore } from './recovery-store.mjs';
import { createServer } from './server.mjs';
import { openDevFlow } from './browser.mjs';
import { createWorkflow, implementationResponseSchema, implementationVerificationResponseSchema } from './workflow.mjs';
import { createQueueTool } from './queue-tool.mjs';
import { integrate } from './integration-agent.mjs';
import { createProjectInstructions } from './project-instructions.mjs';
import { testCaseAgent, testCaseResponseSchema } from './test-case-agent.mjs';
import { implementationAgent, userQuestionGuidance } from './implementation-agent.mjs';
import { taskPlanningAgent } from './task-planning-agent.mjs';
import { updateDevFlow } from './update.mjs';

const git = promisify(execFile);

const cleanup: Array<() => Promise<void>> = [];
const successfulGh = async (_command: string, args: string[]) => ({
  stdout: args[1] === 'create' ? 'https://github.com/test/repo/pull/1\n' : '',
  stderr: '',
});
const createTestWorkflow = (options: Parameters<typeof createWorkflow>[0]) => createWorkflow({
  ...options,
  runGh: options.runGh || successfulGh,
  runShell: options.runShell || (async (command: string, args: string[], config: Parameters<typeof git>[2]) => {
    return git(command, args, {
      ...config,
      env: { ...config?.env, ZDOTDIR: join(dirname(options.worktreeDirectory), 'shell') },
    });
  }),
});

afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

async function setupRegistry(sessionId: string) {
  const directory = await mkdtemp(join(tmpdir(), 'dev-flow-test-'));
  cleanup.push(() => rm(directory, { recursive: true, force: true }));
  const registry = await registerSession(directory, sessionId, (error: Error) => { throw error; });
  cleanup.push(() => registry.close());
  return { directory, registry };
}

async function setupRepository() {
  const root = await mkdtemp(join(tmpdir(), 'dev-flow-git-'));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const directory = join(root, 'source');
  const remote = join(root, 'remote.git');
  const worktreeDirectory = join(root, 'worktrees');
  const shellDirectory = join(root, 'shell');
  await mkdir(shellDirectory);
  await writeFile(join(shellDirectory, '.zshrc'), `
z() { cd -- "$@"; }
_is_worktree_help_request() { return 1; }
cw() {
  git clone --bare -- "$1" "$2" || return 1
  z "$2" || return 1
  local default_branch=$(git --git-dir="$PWD" symbolic-ref --short HEAD) || return 1
  git --git-dir="$PWD" config remote.origin.fetch '+refs/heads/*:refs/remotes/origin/*' || return 1
  git --git-dir="$PWD" config user.name Test || return 1
  git --git-dir="$PWD" config user.email test@example.com || return 1
  git --git-dir="$PWD" fetch origin || return 1
  aw main || return 1
  git branch --set-upstream-to="origin/$default_branch" main
}
aw() {
  local branch="$1"
  local folder=$(echo "$branch" | sed "s/\\//-/g")
  if ! git --git-dir="$PWD" worktree add "$folder" -b "$branch" 2>/dev/null; then
    git --git-dir="$PWD" worktree add "$folder" "$branch" || return 1
  fi
  z "$folder"
}
sw() {
  local working_dir=$(pwd)
  local branch="$1"
  local folder=$(echo "$branch" | sed "s/\\//-/g")
  local current_branch=$(git branch --show-current 2>/dev/null)
  if [ "$current_branch" = "dev" ] || [ "$current_branch" = "main" ]; then
    git pull
  fi
  while [ ! -f "HEAD" ]; do
    if [ "$(pwd)" = "/" ]; then
      z "$working_dir"
      return 1
    fi
    z ..
  done
  if [ ! -d "$folder" ]; then
    aw "$branch"
  else
    z "$folder"
  fi
}
`);
  await mkdir(directory);
  await git('git', ['init', '--bare', '-b', 'main', remote]);
  await git('git', ['init', '-b', 'main'], { cwd: directory });
  await git('git', ['config', 'user.name', 'Test'], { cwd: directory });
  await git('git', ['config', 'user.email', 'test@example.com'], { cwd: directory });
  await writeFile(join(directory, 'shared.txt'), 'base\n');
  await git('git', ['add', 'shared.txt'], { cwd: directory });
  await git('git', ['commit', '-m', 'Initial'], { cwd: directory });
  await git('git', ['remote', 'add', 'origin', remote], { cwd: directory });
  await git('git', ['push', '-u', 'origin', 'main'], { cwd: directory });
  return { directory, remote, root, worktreeDirectory };
}

async function setupBareRepository() {
  const repository = await setupRepository();
  const bareDirectory = join(repository.root, 'bare-source.git');
  await git('git', ['clone', '--bare', repository.remote, bareDirectory]);
  await git('git', ['--git-dir', bareDirectory, 'config', 'user.name', 'Test'], { cwd: repository.root });
  await git('git', ['--git-dir', bareDirectory, 'config', 'user.email', 'test@example.com'], { cwd: repository.root });
  return { ...repository, bareDirectory };
}

function completedSession(id: string) {
  return {
    id,
    ownerSessionId: 'session-a',
    recovery: { status: 'completed', currentStepId: null, lastCompletedStepId: 'integration' },
    testCase: { id: 'test-cases', label: 'Define behavior-focused test cases', status: 'done', output: '', startedAt: null, finishedAt: null, specification: null },
    implementation: {
      id: 'implementation', label: 'Implement request', status: 'done', output: '', startedAt: null, finishedAt: null, tasks: [],
      verification: {
        id: 'implementation-tests', label: 'Implement tests and run verification', status: 'done', output: '',
        startedAt: null, finishedAt: null, implementedCases: ['C1'],
        testResults: { commands: ['bun test'], passed: 1, failed: 0, output: '1 pass' },
      },
    },
  };
}

async function setupRunServer(runs: ReturnType<typeof completedSession>[] = []) {
  const directory = await mkdtemp(join(tmpdir(), 'dev-flow-runs-'));
  cleanup.push(() => rm(directory, { recursive: true, force: true }));
  const recoveryDirectory = join(directory, 'runs');
  const store = await createRecoveryStore(recoveryDirectory);
  for (const run of runs) await store.save(run);
  const workflow = createTestWorkflow({
    ownerSessionId: 'session-a',
    worktreeDirectory: join(directory, 'worktrees'),
    recoveryDirectory,
    createClient: () => fakeClient(new Promise<string>(() => {})),
    getWorkingDirectory: async () => directory,
  });
  cleanup.push(() => workflow.close());
  await workflow.ready;
  const server = createServer(async () => [], 'session-a', workflow);
  cleanup.push(() => server.close());
  return { url: await server.open(), workflow, recoveryDirectory };
}

async function waitFor(predicate: () => boolean) {
  const deadline = Date.now() + 5000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for workflow');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function flowArrowStates(page: string, taskStatus: string) {
  const stageStatusSource = page.match(/function stageStatus\(stageTasks\) \{[\s\S]*?\n    \}/)?.[0];
  const completedLinksSource = page.match(/const completedLinks = \{([\s\S]*?)\n      \};/)?.[1];
  if (!stageStatusSource || !completedLinksSource) throw new Error('Flow arrow status logic was not found');

  const stageStatus = new Function(`${stageStatusSource}; return stageStatus;`)() as (tasks: Array<{ status: string }>) => string;
  const status = stageStatus([{ status: taskStatus }]);
  const getCompletedLinks = new Function(
    'setupStatus', 'planStatus', 'testCaseState', 'implStatus',
    `return ({${completedLinksSource}});`,
  ) as (...statuses: string[]) => Record<string, boolean>;
  return getCompletedLinks(status, status, status, status);
}

function flowLinkAttributes(page: string, id: string) {
  const attributes = page.match(new RegExp('<path\\s+id="' + id + '"([^>]*)>'))?.[1];
  if (!attributes) throw new Error('Flow link ' + id + ' was not found');
  return {
    classes: attributes.match(/\bclass="([^"]*)"/)?.[1]?.split(/\s+/) ?? [],
    markerEnd: attributes.match(/\bmarker-end="([^"]*)"/)?.[1],
  };
}

type SidebarTask = { status: string };
type SidebarRun = {
  id?: string;
  branch?: string;
  ownerSessionId: string;
  recovery?: { status: string };
  tasks?: SidebarTask[];
  planning?: SidebarTask;
  testCase?: SidebarTask;
  implementation?: SidebarTask & { tasks?: SidebarTask[]; verification?: SidebarTask };
  integration?: SidebarTask[];
};

function sidebarProgressRun(options: {
  setupStatuses?: string[];
  planningStatus?: string;
  testCaseStatus?: string;
  implementationStatuses?: string[];
  verificationStatus?: string;
  integrationStatuses?: string[];
} = {}): SidebarRun {
  const setupStatuses = options.setupStatuses || ['done'];
  const planningStatus = options.planningStatus || 'done';
  const testCaseStatus = options.testCaseStatus || 'pending';
  const implementationStatuses = options.implementationStatuses || ['done'];
  const verificationStatus = options.verificationStatus || 'running';
  const integrationStatuses = options.integrationStatuses || ['pending'];
  return {
    id: 'run-a',
    branch: 'feature/session-a',
    ownerSessionId: 'session-a',
    recovery: { status: 'running' },
    tasks: setupStatuses.map((status) => ({ status })),
    planning: { status: planningStatus },
    testCase: { status: testCaseStatus },
    implementation: {
      status: 'running',
      tasks: implementationStatuses.map((status) => ({ status })),
      verification: { status: verificationStatus },
    },
    integration: integrationStatuses.map((status) => ({ status })),
  };
}

function sidebarPanelStatus(page: string, sessionId: string, runs: SidebarRun[]) {
  const functions = ['runTaskGroups', 'completionPercentage', 'sidebarStatus', 'sessionStatus', 'createSidebarButton'].map((name) => {
    const source = page.match(new RegExp('function ' + name + '\\([^)]*\\) \\{[\\s\\S]*?\\n    \\}'))?.[0];
    if (!source) throw new Error('Sidebar ' + name + ' logic was not found');
    return source;
  });
  const document = {
    createElement() {
      return {
        children: [] as Array<{ textContent: string; className: string }>,
        append(...children: Array<{ textContent: string; className: string }>) { this.children.push(...children); },
      };
    },
  };
  const sidebar = new Function('runs', 'document', functions.join('\n') + '\nreturn { sessionStatus, createSidebarButton };')(runs, document);
  const button = sidebar.createSidebarButton(sessionId, sidebar.sessionStatus(sessionId));
  const badge = button.children[1];
  return { label: badge.textContent, className: badge.className };
}

function sidebarRefreshKey(page: string, sessions: string[], currentSession: string, runs: SidebarRun[]) {
  const functions = ['runTaskGroups', 'completionPercentage'].map((name) => {
    const source = page.match(new RegExp('function ' + name + '\\([^)]*\\) \\{[\\s\\S]*?\\n    \\}'))?.[0];
    if (!source) throw new Error('Sidebar ' + name + ' logic was not found');
    return source;
  });
  const expression = page.match(/const sessionKey = ([^\n]+);/)?.[1];
  if (!expression) throw new Error('Sidebar refresh key was not found');
  return new Function('data', 'runs', functions.join('\n') + '\nreturn ' + expression + ';')({ sessions, currentSession }, runs);
}

function fakeClient(response: Promise<string>, implementation = Promise.resolve('{"status":"completed","summary":"Done","commitMessage":"feat: add greeting"}'), options: {
  onImplement?: (directory: string) => Promise<void>;
  onConflict?: (directory: string) => Promise<void>;
  onPrompt?: (prompt: string, session: number) => void;
  usage?: { inputTokens: number; outputTokens: number };
  planning?: Promise<string>;
  implementationResponses?: string[];
  conflictResponses?: string[];
  verificationResponses?: string[];
  testCases?: Promise<string>;
  onSession?: (config: { workingDirectory: string; agent?: string | { name: string }; customAgents?: Array<{ name: string; model?: string }>; availableTools?: string[] }) => void;
} = {}) {
  let count = 0;
  return {
    async createSession(config: { workingDirectory: string; agent?: string | { name: string }; customAgents?: Array<{ name: string; model?: string }>; availableTools?: string[] }) {
      options.onSession?.(config);
      count++;
      const current = count;
      let sends = 0;
      let verificationSends = 0;
      const handlers = new Map<string, (event: any) => void>();
      return {
        sessionId: `fake-${current}`,
        on(name: string, handler: (event: any) => void) { handlers.set(name, handler); },
        async sendAndWait(request: { prompt: string }) {
          options.onPrompt?.(request.prompt, current);
          if (options.usage) handlers.get('assistant.usage')?.({ data: options.usage });
          const agentName = typeof config.agent === 'string' ? config.agent : config.agent?.name;
          if (agentName === 'dev-flow-task-planning') {
            return { data: { content: await (options.planning ?? Promise.resolve('{"tasks":["Add greeting support"]}')) } };
          }
          if (agentName === 'dev-flow-test-case-author') {
            return { data: { content: await (options.testCases ?? Promise.resolve(JSON.stringify({ testCases: [{ id: 'C1', behavior: 'A valid request returns its result', inputs: 'Submit a valid request with value X', expectedOutcome: 'The result contains value X' }] }))) } };
          }
          if (agentName !== 'dev-flow-implementation') return { data: { content: await response } };
          handlers.get('tool.execution_start')?.({ data: { toolName: 'edit', arguments: { path: 'example' } } });
          handlers.get('tool.execution_complete')?.({ data: { result: { detailedContent: 'File updated' } } });
          if (request.prompt.includes('Test-case specification:\n')) {
            const caseSpecification = JSON.parse(request.prompt.split('Test-case specification:\n').at(-1) ?? '{"testCases":[]}');
            const result = options.verificationResponses?.[verificationSends++] ?? JSON.stringify({
              status: 'completed',
              summary: 'Implemented the behavior tests and verified the suite',
              commitMessage: 'feat: add greeting',
              implementedCases: caseSpecification.testCases.map((testCase: { id: string }) => testCase.id),
              testResults: { commands: ['bun test'], passed: 1, failed: 0, output: '1 pass' },
            });
            return { data: { content: result } };
          }
          sends++;
          const result = (sends > 1 ? options.conflictResponses?.[sends - 2] : undefined) ??
            options.implementationResponses?.[sends - 1] ?? await implementation;
          if (sends === 1) {
            if (JSON.parse(result).status === 'completed') {
              await (options.onImplement?.(config.workingDirectory) ?? writeFile(join(config.workingDirectory, 'hello.txt'), 'hello\n'));
            }
          } else if (options.conflictResponses || JSON.parse(result).status === 'completed') {
            await options.onConflict?.(config.workingDirectory);
          }
          return { data: { content: result } };
        },
      };
    },
    async stop() { return []; },
  };
}

async function runBareRepositoryWorkflow() {
  const { bareDirectory, root, worktreeDirectory } = await setupBareRepository();
  const sessions: Array<{ workingDirectory: string }> = [];
  const workflow = createTestWorkflow({
    createClient: () => fakeClient(Promise.resolve('feature/bare-workflow'), undefined, {
      onSession: (config) => sessions.push(config),
    }),
    worktreeDirectory,
    getWorkingDirectory: async () => bareDirectory,
    onError: (error: Error) => { throw error; },
  });
  cleanup.push(() => workflow.close());
  const run = workflow.start('Create a greeting from a bare repository');
  await waitFor(() => ['completed', 'failed'].includes(run.recovery.status));
  return { bareDirectory, root, worktreeDirectory, sessions, run };
}

describe('dev-flow', () => {
  test('assigns test changes and verification to Implementation', () => {
    expect(testCaseAgent.prompt).toContain('observable expected outcome');
    expect(testCaseAgent.prompt).toContain('Do not edit files, write tests');
    expect(implementationAgent.prompt).toContain('Use the Test-case Author\'s behavior specification');
    expect(implementationAgent.prompt).toContain('Create or update tests');
    expect(implementationAgent.prompt).toContain('Run relevant tests and checks');
    expect(implementationAgent.prompt).toContain(userQuestionGuidance);
    expect(userQuestionGuidance).toContain('Never ask the user what Dev Flow should do');
    expect(userQuestionGuidance).toContain('choose the safest conventional behavior');
    expect(taskPlanningAgent.prompt).toContain('rather than asking the user');
    expect(testCaseAgent.prompt).toContain('never ask the user to decide');
    expect(taskPlanningAgent.prompt).toContain('Include test-only tasks and subtasks when requested');
    expect(implementationVerificationResponseSchema.properties.options).toEqual({
      type: 'array', items: { type: 'string', minLength: 1 },
    });
    expect(implementationVerificationResponseSchema.required).toEqual([
      'status', 'summary', 'question', 'options', 'commitMessage', 'implementedCases', 'testResults',
    ]);
    expect([...implementationResponseSchema.required].sort()).toEqual(Object.keys(implementationResponseSchema.properties).sort());
    expect([...implementationVerificationResponseSchema.required].sort()).toEqual(Object.keys(implementationVerificationResponseSchema.properties).sort());
    expect(implementationVerificationResponseSchema.properties.testResults.required).toEqual([
      'commands', 'passed', 'failed', 'output',
    ]);
  });

  test('requires every test-case response property in the structured output schema', () => {
    const schema = testCaseResponseSchema.properties.testCases.items;
    expect(schema.required).toContain('author');
    expect([...schema.required].sort()).toEqual(Object.keys(schema.properties).sort());
  });

  test('lists distinct active sessions and excludes stale registrations', async () => {
    const { directory, registry } = await setupRegistry('session-a');
    const other = await registerSession(directory, 'session-b', (error: Error) => { throw error; });
    cleanup.push(() => other.close());
    const duplicate = await registerSession(directory, 'session-a', (error: Error) => { throw error; });
    cleanup.push(() => duplicate.close());
    await writeFile(join(directory, 'stale.json'), JSON.stringify({ sessionId: 'old', updatedAt: 0 }));

    expect(await registry.list()).toEqual(['session-a', 'session-b']);
    expect(await registry.listActive()).toEqual(['session-a', 'session-b']);
    await expect(access(join(directory, 'stale.json'))).rejects.toThrow();
    await other.close();
    cleanup.pop();
    cleanup.pop();
    cleanup.push(() => duplicate.close());
    expect(await registry.list()).toEqual(['session-a']);
  });

  test('C1 omits unavailable session records from the available-session list', async () => {
    const { directory, registry } = await setupRegistry('session-1');
    const staleFile = join(directory, 'stale-session.json');
    await writeFile(staleFile, JSON.stringify({ sessionId: 'session-2', updatedAt: 0 }));
    const server = createServer(() => registry.list(), 'session-1');
    cleanup.push(() => server.close());
    const url = await server.open();

    const response = await fetch(url + 'sessions');
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ sessions: ['session-1'], activeSessions: ['session-1'], currentSession: 'session-1' });
    await expect(access(staleFile)).rejects.toThrow();
  });

  test('C2 omits a session after its underlying registration is removed', async () => {
    const { directory, registry } = await setupRegistry('observer-session');
    const session = await registerSession(directory, 'session-1', (error: Error) => { throw error; });
    cleanup.push(() => session.close());
    const server = createServer(() => registry.list(), 'observer-session');
    cleanup.push(() => server.close());
    const url = await server.open();

    expect((await (await fetch(url + 'sessions')).json()).sessions).toContain('session-1');
    await session.close();
    const response = await fetch(url + 'sessions');
    expect(response.status).toBe(200);
    expect((await response.json()).sessions).not.toContain('session-1');
  });

  test('C3 loads without user action when a stored session reference is stale', async () => {
    const { directory, registry } = await setupRegistry('observer-session');
    const staleFile = join(directory, 'stale-session.json');
    await writeFile(staleFile, JSON.stringify({ sessionId: 'session-1', updatedAt: 0 }));
    const server = createServer(() => registry.list(), 'observer-session');
    cleanup.push(() => server.close());
    const url = await server.open();

    const response = await fetch(url + 'sessions');
    expect(response.status).toBe(200);
    expect((await response.json()).sessions).toEqual(['observer-session']);
    await expect(access(staleFile)).rejects.toThrow();
  });

  test('shares active task output with other Dev Flow sessions', async () => {
    const { directory, registry } = await setupRegistry('session-a');
    const other = await registerSession(directory, 'session-b', (error: Error) => { throw error; });
    cleanup.push(() => other.close());
    other.setRunProvider(() => [{ id: 'run-b', tasks: [{ status: 'running', output: 'working' }] }]);
    let runs: any[] = [];
    for (let attempt = 0; attempt < 30 && runs.length === 0; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      runs = await registry.listRuns();
    }
    expect(runs).toEqual([{ id: 'run-b', tasks: [{ status: 'running', output: 'working' }] }]);
  });

  test('hides live registrations across dashboards without stopping them or hiding their runs', async () => {
    const { directory, registry } = await setupRegistry('session-a');
    const other = await registerSession(directory, 'session-b', (error: Error) => { throw error; });
    cleanup.push(() => other.close());
    const duplicate = await registerSession(directory, 'session-b', (error: Error) => { throw error; });
    cleanup.push(() => duplicate.close());
    other.setRunProvider(() => [{ id: 'run-b' }]);
    await new Promise((resolve) => setTimeout(resolve, 1100));

    await registry.hide('session-b');
    await new Promise((resolve) => setTimeout(resolve, 1100));
    expect(await registry.list()).toEqual(['session-a']);
    expect(await other.list()).toEqual(['session-a']);
    expect(await registry.listActive()).toEqual(['session-a', 'session-b']);
    expect(await registry.listRuns()).toEqual([{ id: 'run-b' }]);

    const reopened = await registerSession(directory, 'session-b', (error: Error) => { throw error; });
    cleanup.push(() => reopened.close());
    expect(await registry.list()).toEqual(['session-a', 'session-b']);
  });

  test('hides a session through the dashboard without affecting other sessions', async () => {
    const { directory, registry } = await setupRegistry('session-a');
    const other = await registerSession(directory, 'session-b', (error: Error) => { throw error; });
    cleanup.push(() => other.close());
    const server = createServer(
      () => registry.list(), 'session-a', undefined, undefined, undefined,
      (id: string) => registry.hide(id), () => registry.listActive(),
    );
    cleanup.push(() => server.close());
    const url = await server.open();
    const headers = { Origin: new URL(url).origin, 'Content-Type': 'application/json' };

    expect((await fetch(url + 'sessions/session-b', { method: 'DELETE', headers: { ...headers, Origin: 'https://untrusted.example' } })).status).toBe(403);
    expect((await fetch(url + 'sessions/missing', { method: 'DELETE', headers })).status).toBe(404);
    const response = await fetch(url + 'sessions/session-b', { method: 'DELETE', headers });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ id: 'session-b' });
    expect(await (await fetch(url + 'sessions')).json()).toEqual({
      sessions: ['session-a'], activeSessions: ['session-a', 'session-b'], currentSession: 'session-a',
    });
  });

  test('reads project instruction Markdown files and opens them without overwriting', async () => {
    const projectA = await mkdtemp(join(tmpdir(), 'dev-flow-project-a-'));
    const projectB = await mkdtemp(join(tmpdir(), 'dev-flow-project-b-'));
    cleanup.push(() => rm(projectA, { recursive: true, force: true }));
    cleanup.push(() => rm(projectB, { recursive: true, force: true }));
    let cwd = projectA;
    const opened: Array<{ filePath: string; cwd: string }> = [];
    const store = createProjectInstructions({
      getWorkingDirectory: async () => cwd,
      openFile: async (filePath, workingDirectory) => { opened.push({ filePath, cwd: workingDirectory }); },
    });
    expect(await store.read()).toEqual({ setup: '', planning: '', implementation: '', integration: '' });

    const instructionDirectory = join(projectA, '.github', 'agent-instructions');
    await mkdir(instructionDirectory, { recursive: true });
    await writeFile(join(instructionDirectory, 'dev-flow-implementation.md'), 'Keep compatibility.\n');
    expect(await store.read()).toEqual({ setup: '', planning: '', implementation: 'Keep compatibility.\n', integration: '' });
    expect(await store.open('planning')).toMatchObject({
      step: 'planning',
      relativePath: '.github/agent-instructions/dev-flow-planning.md',
      existed: false,
    });
    expect(await store.open('setup')).toMatchObject({
      step: 'setup',
      relativePath: '.github/agent-instructions/dev-flow-setup.md',
      existed: false,
    });
    expect(await readFile(join(instructionDirectory, 'dev-flow-setup.md'), 'utf8')).toBe('');
    expect(await readFile(join(instructionDirectory, 'dev-flow-planning.md'), 'utf8')).toBe('');
    const projectRoot = await realpath(projectA);
    expect(opened).toEqual([
      { filePath: join(projectRoot, '.github', 'agent-instructions', 'dev-flow-planning.md'), cwd: projectRoot },
      { filePath: join(projectRoot, '.github', 'agent-instructions', 'dev-flow-setup.md'), cwd: projectRoot },
    ]);

    await writeFile(join(instructionDirectory, 'dev-flow-setup.md'), 'Keep the existing file.\n');
    expect((await store.open('setup')).existed).toBe(true);
    expect(await readFile(join(instructionDirectory, 'dev-flow-setup.md'), 'utf8')).toBe('Keep the existing file.\n');
    await expect(store.open('unknown')).rejects.toMatchObject({ statusCode: 400 });

    cwd = projectB;
    expect(await store.read()).toEqual({ setup: '', planning: '', implementation: '', integration: '' });
  });

  test('serves the static flow and live session list at a private URL', async () => {
    const { registry } = await setupRegistry('session-a');
    const server = createServer(() => registry.list(), 'session-a');
    cleanup.push(() => server.close());
    const url = await server.open();
    expect(await server.open()).toBe(url);

    const html = await fetch(url);
    expect(html.status).toBe(200);
    const page = await html.text();
    const clientScript = page.match(/<script>([\s\S]*)<\/script>/)?.[1];
    expect(clientScript).toBeDefined();
    expect(() => new Function(clientScript!)).not.toThrow();
    expect(page).toContain('<dialog id="failure-dialog" aria-labelledby="failure-title" aria-describedby="failure-what failure-next">');
    expect(page).toContain('<dialog id="question-dialog" aria-labelledby="question-title"');
    expect(page).toContain('id="question-owner-notice"');
    expect(page).toContain('<fieldset id="clarification-options" aria-labelledby="clarification-question" hidden>');
    expect(page).toContain('questionDialog.showModal()');
    expect(page).toContain("input.type = 'radio'");
    expect(page).toContain('Other (please specify)');
    expect(page).toContain('{ selectedOption, otherText: clarificationAnswer.value }');
    expect(page).toContain('body: JSON.stringify({ answer })');
    expect(page).toContain('? clarificationAnswer.value');
    expect(page).toContain('showFailurePrompt({');
    expect(page).toContain('Retry failed flow to retry from the failed step.');
    expect(page).toContain('aria-label="Repository Setup, Task Planning, Test-case Author, Implementation, Integration"');
    expect(page).not.toContain('Test-writer');
    expect(page).toContain("removeButton.textContent = 'X';");
    expect(page).toContain("if (!['running', 'waiting'].includes(run.recovery?.status))");
    expect(page).toContain('X hides live sessions without closing their CLI');
    expect(page).toContain("hideButton.setAttribute('aria-label', 'Hide session: ' + id)");
    expect(page).toContain("fetch('sessions/' + encodeURIComponent(id)");
    expect(page).toContain('id="update-button"');
    expect(page.match(/<p class="cost-label">Cost<\/p>/g)).toHaveLength(5);
    expect(page.match(/<span>Total elapsed time<\/span>/g)).toHaveLength(5);
    expect(page.match(/<span>Total AI token usage<\/span>/g)).toHaveLength(5);
    expect(page).toContain("fetch('update'");
    expect(page).toContain('.flow-links > path { fill: none; stroke: #7a94ba;');
    expect(page).toContain('id="setup-link" marker-end="url(#flow-arrow)"');
    expect(page).toContain('id="planning-test-cases-link" marker-end="url(#flow-arrow)"');
    expect(page).toContain('id="test-cases-implementation-link" marker-end="url(#flow-arrow)"');
    expect(page).toContain('id="implementation-integration-link" marker-end="url(#flow-arrow)"');
    expect(page).toContain('<marker id="flow-arrow"');
    expect(page).toContain("['planning-test-cases-link', point(nodes.planning, 'bottom'), point(nodes.testCases, 'top')]");
    expect(page).toContain("['test-cases-implementation-link', point(nodes.testCases, 'bottom'), point(nodes.implementation, 'top')]");
    expect(page).toContain("['implementation-integration-link', point(nodes.implementation, 'bottom'), point(nodes.integration, 'top')]");
    expect(page).toContain('const routeY = start.y + 12;');
    expect(page).toContain("document.getElementById(id).setAttribute('d', ['M', start.x, start.y, 'L', start.x, routeY, 'L', end.x, routeY, 'L', end.x, end.y].join(' '));");
    expect(page).toContain('const flowResizeObserver = new ResizeObserver');
    expect(page).toContain('.agent.collapsed .agent-header');
    expect(page).toContain('.agent.collapsed { align-self: center;');
    expect(page).toContain("repositoryAgent.classList.toggle('collapsed', setupStatus === 'pending')");
    expect(page).toContain('.flow { position: relative; display: grid; grid-template-columns: minmax(0, 1fr); grid-template-rows: repeat(5, auto);');
    expect(page).toContain('.repository-agent { grid-column: 1; grid-row: 1; width: min(300px, 100%); }');
    expect(page).toContain('.task-planning-agent { grid-column: 1; grid-row: 2; width: min(300px, calc(100% - 48px)); margin-left: 48px; }');
    expect(page).toContain('.test-case-agent { grid-column: 1; grid-row: 3;');
    expect(page).toContain('.implementation-agent { grid-column: 1; grid-row: 4;');
    expect(page).toContain('<h3>Test-case Author</h3>');
    expect(page).toContain('const testCaseTask = run?.testCase || initialTestCase;');
    expect(page).toContain('const implementationVerification = run?.implementation?.verification || initialImplementationVerification;');
    expect(page).toContain('...setupTasks, planningTask, testCaseTask, ...implementationStageTasks, ...integration');
    expect(page).not.toContain('Prompt Critique');
    expect(page).not.toContain('critique');
    expect(page.indexOf('<h3>Repository Setup</h3>')).toBeLessThan(page.indexOf('<h3>Task Planning</h3>'));
    expect(page.indexOf('<h3>Task Planning</h3>')).toBeLessThan(page.indexOf('<h3>Implementation</h3>'));
    expect(page.indexOf('<h3>Test-case Author</h3>')).toBeLessThan(page.indexOf('<h3>Implementation</h3>'));
    expect(page.indexOf('<h3>Implementation</h3>')).toBeLessThan(page.indexOf('<h3>Integration</h3>'));
    expect(page).toContain('.integration-agent { grid-column: 1; grid-row: 5; width: min(300px, calc(100% - 192px)); margin-left: 192px; }');
    expect(page).toContain('.task-planning-agent { width: min(300px, calc(100% - 36px)); margin-left: 36px; }');
    expect(page).toContain('.graph-scroll { overflow-x: auto;');
    expect(page).toContain('@media (max-width: 720px) {');
    expect(page).toContain('.task button { display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; flex: 1; min-width: 0; overflow: hidden;');
    expect(page).toContain('.integration-agent { width: min(300px, calc(100% - 108px)); margin-left: 108px; }');
    expect(page).not.toContain('queue-form');
    expect(page).not.toContain('Add to queue');
    expect(page).not.toContain('Describe the change to implement');
    expect(page).toContain('data-instruction-step="setup"');
    expect(page).toContain('data-instruction-step="planning"');
    expect(page).toContain('data-instruction-step="implementation"');
    expect(page).toContain('run?.implementation?.tasks?.length');
    expect(page).toContain('data-instruction-step="integration"');
    expect(page).toContain("fetch('instructions/open'");
    expect(page).not.toContain('instructions-form');
    expect(page).not.toContain('Save instructions');
    expect(page).toContain('id="recovery-controls"');
    expect(page).toContain("run?.recovery?.status === 'failed' ? 'retry'");
    expect(page).toContain("run?.recovery?.status === 'stopped' ? 'resume'");
    expect(page).toContain("fetch(`runs/${encodeURIComponent(run.id)}/${action}`");
    const sessions = await fetch(`${url}sessions`);
    expect(await sessions.json()).toEqual({ sessions: ['session-a'], activeSessions: ['session-a'], currentSession: 'session-a' });
    expect((await fetch(new URL('/', url))).status).toBe(404);
    expect((await fetch(url, { method: 'POST' })).status).toBe(405);
  });

  test('C1 shows a pending session with a compact close button inside its upper-right corner', async () => {
    const page = await readFile(new URL('./view.html', import.meta.url), 'utf8');
    const itemStyle = page.match(/\.sidebar-item \{([^}]*)\}/)?.[1];
    const removeStyle = page.match(/\.sidebar-list \.sidebar-remove \{([^}]*)\}/)?.[1];

    expect(itemStyle).toContain('position: relative');
    expect(removeStyle).toContain('position: absolute');
    expect(removeStyle).toContain('top: 6px');
    expect(removeStyle).toContain('right: 6px');
    expect(removeStyle).toContain('padding: 3px 5px');
    expect(removeStyle).toContain('font-size: 11px');
    expect(removeStyle).toContain('line-height: 1');
    expect(removeStyle).not.toMatch(/(?:^|;)\s*(?:min-)?height\s*:/);
    expect(page).toContain('.sidebar-item.has-remove > button:first-child { padding-right: 36px; }');
    expect(page).toContain("item.classList.add('has-remove');");
    expect(page).toContain('item.append(hideButton)');
    expect(page).toContain('item.append(removeButton)');
  });

  test('C2 closes only the pending session whose close button is activated', async () => {
    const { directory, registry } = await setupRegistry('session-a');
    const other = await registerSession(directory, 'session-b', (error: Error) => { throw error; });
    cleanup.push(() => other.close());
    const server = createServer(
      () => registry.list(), 'session-a', undefined, undefined, undefined,
      (id: string) => registry.hide(id), () => registry.listActive(),
    );
    cleanup.push(() => server.close());
    const url = await server.open();
    const page = await readFile(new URL('./view.html', import.meta.url), 'utf8');
    const sessionLoop = page.match(/for \(const id of data\.sessions\) \{[\s\S]*?^          \}/m)?.[0];
    const hideSessionSource = page.match(/async function hideSession\(id, button\) \{[\s\S]*?^    \}/m)?.[0];
    expect(sessionLoop).toBeDefined();
    expect(hideSessionSource).toBeDefined();

    class FakeElement {
      children: FakeElement[] = [];
      className = '';
      dataset: Record<string, string> = {};
      disabled = false;
      textContent = '';
      type = '';
      attributes = new Map<string, string>();
      listeners = new Map<string, () => void | Promise<void>>();
      classList = { add: (name: string) => { this.className = `${this.className} ${name}`.trim(); } };

      constructor(readonly tagName: string) {}
      append(...children: FakeElement[]) { this.children.push(...children); }
      replaceChildren(...children: FakeElement[]) { this.children = children; }
      setAttribute(name: string, value: string) { this.attributes.set(name, value); }
      addEventListener(name: string, listener: () => void | Promise<void>) { this.listeners.set(name, listener); }
      async click() { await this.listeners.get('click')?.(); }
    }

    const document = { createElement: (tagName: string) => new FakeElement(tagName) };
    const list = new FakeElement('ul');
    const createSidebarButton = (label: string, status: { label: string; className: string }) => {
      const button = document.createElement('button');
      const name = document.createElement('span');
      name.className = 'sidebar-session-label';
      name.textContent = label;
      const state = document.createElement('span');
      state.className = `queue-state sidebar-session-status ${status.className}`;
      state.textContent = status.label;
      button.append(name, state);
      return button;
    };
    const renderSessions = new Function(
      'data', 'runs', 'list', 'document', 'selected', 'createSidebarButton', 'sessionStatus', 'hideSession',
      `list.replaceChildren();\n${sessionLoop}`,
    ) as (
      data: { sessions: string[]; currentSession: string }, runs: { id: string }[], list: FakeElement,
      document: typeof document, selected: string,
      createSidebarButton: (label: string, status: { label: string; className: string }) => FakeElement,
      sessionStatus: (id: string) => { label: string; className: string },
      hideSession: (id: string, button: FakeElement) => Promise<void>,
    ) => void;
    const fetchForUi = (input: string, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      headers.set('Origin', new URL(url).origin);
      return fetch(new URL(input, url), { ...init, headers });
    };
    const error = { textContent: '', hidden: true };
    let renderCount = 0;
    let hideSession: (id: string, button: FakeElement) => Promise<void>;
    const refresh = async () => {
      const response = await fetchForUi('sessions');
      const data = await response.json() as { sessions: string[]; currentSession: string };
      renderSessions(data, [], list, document, 'session-a', createSidebarButton,
        () => ({ label: 'Pending', className: 'pending' }), hideSession);
      renderCount++;
    };
    hideSession = new Function(
      'fetch', 'refresh', 'error', 'showFailurePrompt',
      `let selected = 'session-a'; let selectedTask; let removeError;\n${hideSessionSource}\nreturn hideSession;`,
    ) as (
      fetcher: typeof fetchForUi, refresh: typeof refresh, failureMessage: typeof error,
      showFailurePrompt: (prompt: unknown) => void,
    ) => (id: string, button: FakeElement) => Promise<void>;
    hideSession = hideSession(fetchForUi, refresh, error, () => {});

    await refresh();
    expect(list.children).toHaveLength(2);
    expect(list.children.map((item) => item.children[0].children[0].textContent)).toEqual([
      'session-a (current)', 'session-b',
    ]);
    const secondSessionBefore = list.children[1].children[0].children.map(({ textContent, className }) => [textContent, className]);
    const firstCloseButton = list.children[0].children[1];
    expect(firstCloseButton.attributes.get('aria-label')).toBe('Hide session: session-a');
    await firstCloseButton.click();

    expect(renderCount).toBe(2);
    expect(list.children).toHaveLength(1);
    expect(list.children[0].children[0].dataset.sessionId).toBe('session-b');
    expect(list.children[0].children[0].children.map(({ textContent, className }) => [textContent, className])).toEqual(secondSessionBefore);
    expect(await registry.list()).toEqual(['session-b']);
  });

  test('C1 removes the pictured panel without changing other dashboard content', async () => {
    const { url } = await setupRunServer();
    const response = await fetch(url);
    expect(response.status).toBe(200);
    const page = await response.text();

    expect(page).not.toContain('Things to do');
    expect(page).not.toContain('prompt-queue');
    expect(page).not.toContain('queue-list');
    expect(page).not.toContain('queue-actions');
    expect(page).not.toContain('function renderQueue()');
    expect(page).not.toContain('function updateQueue(');
    expect(page).not.toContain("fetch('queue'");
    expect(page).toContain('<h1>Development flow</h1>');
    expect(page).toContain('<section class="summary" aria-label="Flow progress">');
    expect(page).toContain('<div class="section-heading"><h2>Agent flow</h2>');
    expect(page).toContain('<aside class="sidebar" aria-label="Dev Flow sessions">');
  });

  test('C1 presents multiple selectable answers and an Other option', async () => {
    const page = await readFile(new URL('./view.html', import.meta.url), 'utf8');
    const renderOptionsSource = page.match(/function renderClarificationOptions\(options\) \{[\s\S]*?\n    \}/)?.[0];
    const canAnswerRunSource = page.match(/function canAnswerRun\(run, currentSessionId, activeSessionIds\) \{[\s\S]*?\n    \}/)?.[0];
    const updateAnswerSource = page.match(/function updateClarificationAnswer\(\) \{[\s\S]*?\n    \}/)?.[0];
    const submitSource = page.match(/clarification\.addEventListener\('submit', async \(event\) => \{[\s\S]*?\n    \}\);/)?.[0];
    expect(renderOptionsSource).toBeDefined();
    expect(canAnswerRunSource).toBeDefined();
    expect(updateAnswerSource).toBeDefined();
    expect(submitSource).toBeDefined();
    const canAnswerRun = new Function(
      `${canAnswerRunSource}; return canAnswerRun;`,
    )() as (run: { ownerSessionId: string }, currentSessionId: string, activeSessionIds: Set<string>) => boolean;
    expect(canAnswerRun({ ownerSessionId: 'session-a' }, 'session-a', new Set(['session-a', 'session-b']))).toBe(true);
    expect(canAnswerRun({ ownerSessionId: 'session-b' }, 'session-a', new Set(['session-a', 'session-b']))).toBe(false);
    expect(canAnswerRun({ ownerSessionId: 'session-b' }, 'session-a', new Set(['session-a']))).toBe(true);

    class FakeElement {
      children: FakeElement[] = [];
      textContent = '';
      type = '';
      name = '';
      value = '';
      required = false;
      checked = false;
      hidden = false;
      disabled = false;
      selectedOption: FakeElement | null = null;
      submitHandler?: (event: { preventDefault(): void }) => Promise<void>;

      constructor(readonly tagName: string) {}
      append(...children: FakeElement[]) { this.children.push(...children); }
      replaceChildren() { this.children = []; this.selectedOption = null; }
      querySelector(_selector: string) { return this.selectedOption; }
      addEventListener(_event: string, handler: (event: { preventDefault(): void }) => Promise<void>) {
        this.submitHandler = handler;
      }
    }

    const optionList = new FakeElement('div');
    const optionsFieldset = new FakeElement('fieldset');
    const answerContainer = new FakeElement('div');
    const answerLabel = new FakeElement('label');
    const answerInput = new FakeElement('textarea');
    const renderLogic = new Function(
      'document', 'clarificationOptionList', 'clarificationOptions', 'clarificationAnswerContainer',
      'clarificationAnswerLabel', 'clarificationAnswer',
      renderOptionsSource + '\n' + updateAnswerSource + '\nreturn { renderClarificationOptions, updateClarificationAnswer };',
    )({ createElement: (tag: string) => new FakeElement(tag) }, optionList, optionsFieldset, answerContainer, answerLabel, answerInput) as {
      renderClarificationOptions: (options: string[]) => void;
      updateClarificationAnswer: () => void;
    };
    renderLogic.renderClarificationOptions(['JSON', 'YAML', 'Other']);
    const displayedOptions = optionList.children.map((label) => label.children[1].textContent);
    expect(displayedOptions.slice(0, -1)).toEqual(['JSON', 'YAML']);
    expect(new Set(displayedOptions.slice(0, -1)).size).toBeGreaterThanOrEqual(2);
    expect(displayedOptions.at(-1)).toBe('Other');
    const radios = optionList.children.map((label) => label.children[0]);
    expect(radios.map((radio) => [radio.type, radio.value])).toEqual([['radio', 'JSON'], ['radio', 'YAML'], ['radio', 'Other']]);
    optionsFieldset.hidden = false;
    renderLogic.updateClarificationAnswer();
    expect(answerContainer.hidden).toBe(true);
    radios[0].checked = true;
    optionList.selectedOption = radios[0];
    renderLogic.updateClarificationAnswer();
    expect(answerContainer.hidden).toBe(true);
    radios[0].checked = false;
    radios[2].checked = true;
    optionList.selectedOption = radios[2];
    renderLogic.updateClarificationAnswer();
    expect(answerContainer.hidden).toBe(false);
    expect(answerInput.required).toBe(true);
    expect(answerLabel.textContent).toBe('Other (please specify)');
    optionsFieldset.hidden = true;
    renderLogic.updateClarificationAnswer();
    expect(answerContainer.hidden).toBe(false);
    expect(answerInput.required).toBe(true);
    expect(answerLabel.textContent).toBe('Your answer');

    async function submitAnswer(
      optionsEnabled: boolean,
      selectedOption: string | undefined,
      text: string,
      ownerSessionId = 'session-a',
      currentSessionId = 'session-a',
      activeSessions = ['session-a'],
    ) {
      const form = new FakeElement('form');
      const run = {
        id: 'run-1', ownerSessionId,
        recovery: { status: 'waiting', options: optionsEnabled ? ['JSON', 'Other'] : undefined },
      };
      const choiceList = new FakeElement('div');
      choiceList.selectedOption = selectedOption ? Object.assign(new FakeElement('input'), { value: selectedOption }) : null;
      const fieldset = new FakeElement('fieldset');
      fieldset.hidden = !optionsEnabled;
      const input = new FakeElement('textarea');
      input.value = text;
      const button = new FakeElement('button');
      const status = new FakeElement('p');
      const requests: Array<{ url: string; body: { answer: unknown } }> = [];
      const fetchMock = async (url: string, request: { body: string }) => {
        requests.push({ url, body: JSON.parse(request.body) as { answer: unknown } });
        return { ok: true, json: async () => ({}) };
      };
      const registerSubmit = new Function(
        'clarification', 'runs', 'selectedRun', 'clarificationOptionList', 'clarificationOptions',
        'clarificationAnswer', 'clarificationSubmit', 'clarificationStatus', 'fetch', 'refresh',
        'currentSessionId', 'activeSessionIds', 'canAnswerRun',
        submitSource + '; return clarification.submitHandler;',
      ) as (
        clarification: FakeElement,
        runs: Array<typeof run>,
        selectedRun: string,
        optionList: FakeElement,
        options: FakeElement,
        answer: FakeElement,
        submit: FakeElement,
        message: FakeElement,
        fetcher: typeof fetchMock,
        refresh: () => Promise<void>,
        currentSessionId: string,
        activeSessionIds: Set<string>,
        canAnswerRun: (run: typeof run, currentSessionId: string, activeSessionIds: Set<string>) => boolean,
      ) => (event: { preventDefault(): void }) => Promise<void>;
      const handler = registerSubmit(
        form, [run], run.id, choiceList, fieldset, input, button, status, fetchMock, async () => {},
        currentSessionId, new Set(activeSessions), canAnswerRun,
      );
      await handler({ preventDefault() {} });
      if (!canAnswerRun(run, currentSessionId, new Set(activeSessions))) {
        expect(requests).toHaveLength(0);
        expect(status.textContent).toContain(`session ${ownerSessionId}`);
        return undefined;
      }
      expect(requests[0]?.url).toBe('runs/run-1/answer');
      return requests[0]?.body.answer;
    }

    expect(await submitAnswer(true, 'JSON', '')).toEqual({ selectedOption: 'JSON' });
    expect(await submitAnswer(true, 'Other', 'Use the existing configuration.')).toEqual({
      selectedOption: 'Other', otherText: 'Use the existing configuration.',
    });
    expect(await submitAnswer(false, undefined, 'Legacy free-text answer')).toBe('Legacy free-text answer');
    expect(await submitAnswer(true, 'JSON', '', 'session-b', 'session-a', ['session-a', 'session-b'])).toBeUndefined();
  });

  test('C1 labels a queued session Pending in the side panel', async () => {
    const page = await readFile(new URL('./view.html', import.meta.url), 'utf8');
    expect(sidebarPanelStatus(page, 'session-a', [])).toMatchObject({ label: 'Pending' });
  });

  test('C2 labels an actively executing session with its completion percentage', async () => {
    const page = await readFile(new URL('./view.html', import.meta.url), 'utf8');
    expect(sidebarPanelStatus(page, 'session-a', [sidebarProgressRun()])).toMatchObject({ label: '50%' });
  });

  test('C3 labels a finished session Complete in the side panel', async () => {
    const page = await readFile(new URL('./view.html', import.meta.url), 'utf8');
    expect(sidebarPanelStatus(page, 'session-a', [
      { ownerSessionId: 'session-a', recovery: { status: 'completed' } },
    ])).toMatchObject({ label: 'Complete' });
  });

  test('C1 shows 42% completion instead of Running for an in-progress task', async () => {
    const page = await readFile(new URL('./view.html', import.meta.url), 'utf8');
    const run = sidebarProgressRun({
      setupStatuses: ['done', 'done', 'done', 'pending', 'pending'],
      testCaseStatus: 'done',
      implementationStatuses: ['pending'],
      verificationStatus: 'pending',
      integrationStatuses: ['pending', 'pending', 'pending'],
    });
    const label = sidebarPanelStatus(page, 'session-a', [run]).label;

    expect(label).toBe('42%');
    expect(label).not.toBe('Running');
  });

  test('C2 updates displayed completion from 25% to 70% without reverting to Running', async () => {
    const page = await readFile(new URL('./view.html', import.meta.url), 'utf8');
    const run = sidebarProgressRun({
      setupStatuses: ['done', 'done', 'done', ...Array(11).fill('pending')],
      testCaseStatus: 'done',
      implementationStatuses: ['pending'],
      verificationStatus: 'pending',
      integrationStatuses: ['pending', 'pending'],
    });
    const labels = [sidebarPanelStatus(page, 'session-a', [run]).label];

    for (let index = 3; index < 12; index++) run.tasks![index].status = 'done';
    labels.push(sidebarPanelStatus(page, 'session-a', [run]).label);

    expect(labels).toEqual(['25%', '70%']);
    expect(labels).not.toContain('Running');
  });

  test('C3 shows 100% completion when all task work is complete', async () => {
    const page = await readFile(new URL('./view.html', import.meta.url), 'utf8');
    const run = sidebarProgressRun({
      setupStatuses: Array(5).fill('done'),
      planningStatus: 'done',
      testCaseStatus: 'done',
      implementationStatuses: ['done'],
      verificationStatus: 'done',
      integrationStatuses: Array(3).fill('done'),
    });

    expect(sidebarPanelStatus(page, 'session-a', [run]).label).toBe('100%');
  });

  test('C4 refreshes the side-panel label as progress changes while running, preserving other states', async () => {
    const page = await readFile(new URL('./view.html', import.meta.url), 'utf8');
    const run = sidebarProgressRun();
    run.recovery!.status = 'pending';
    const runs = [run];
    const labels = [sidebarPanelStatus(page, 'session-a', runs).label];
    const refreshKeys = [sidebarRefreshKey(page, ['session-a'], 'session-a', runs)];

    run.recovery!.status = 'running';
    labels.push(sidebarPanelStatus(page, 'session-a', runs).label);
    refreshKeys.push(sidebarRefreshKey(page, ['session-a'], 'session-a', runs));
    run.testCase!.status = 'done';
    labels.push(sidebarPanelStatus(page, 'session-a', runs).label);
    refreshKeys.push(sidebarRefreshKey(page, ['session-a'], 'session-a', runs));
    run.recovery!.status = 'completed';
    labels.push(sidebarPanelStatus(page, 'session-a', runs).label);
    refreshKeys.push(sidebarRefreshKey(page, ['session-a'], 'session-a', runs));

    expect(labels).toEqual(['Pending', '50%', '67%', 'Complete']);
    expect(new Set(refreshKeys).size).toBe(4);
  });

  test('C1 turns flow arrows green after their step finishes', async () => {
    const page = await readFile(new URL('./view.html', import.meta.url), 'utf8');
    expect(page).toContain('.flow-links > path.done { stroke: #75e9a6; marker-end: url(#flow-arrow-done); }');
    expect(page).toContain('<marker id="flow-arrow-done"');
    expect(page).toContain('fill="#75e9a6"');
    expect(flowArrowStates(page, 'done')).toEqual({
      'setup-link': true,
      'planning-test-cases-link': true,
      'test-cases-implementation-link': true,
      'implementation-integration-link': true,
    });
  });

  test('C2 keeps flow arrows in their default color while a step is in progress', async () => {
    const page = await readFile(new URL('./view.html', import.meta.url), 'utf8');
    expect(page).toContain('.flow-links > path { fill: none; stroke: #7a94ba;');
    expect(flowArrowStates(page, 'running')).toEqual({
      'setup-link': false,
      'planning-test-cases-link': false,
      'test-cases-implementation-link': false,
      'implementation-integration-link': false,
    });
  });

  test('C1 renders the behavior-specification handoff as a regular flow arrow', async () => {
    const page = await readFile(new URL('./view.html', import.meta.url), 'utf8');
    const link = flowLinkAttributes(page, 'planning-test-cases-link');

    expect(link.classes).not.toContain('delegated');
    expect(link.markerEnd).toBe('url(#flow-arrow)');
    expect(page).toContain("['planning-test-cases-link', point(nodes.planning, 'bottom'), point(nodes.testCases, 'top')]");
  });

  test('C2 uses regular arrows throughout the sequential agent flow', async () => {
    const page = await readFile(new URL('./view.html', import.meta.url), 'utf8');

    expect(flowLinkAttributes(page, 'planning-test-cases-link').classes).not.toContain('delegated');
    expect(flowLinkAttributes(page, 'setup-link').classes).not.toContain('delegated');
    expect(flowLinkAttributes(page, 'implementation-integration-link').classes).not.toContain('delegated');
  });

  test('C3 routes sequential arrows around the agent cards', async () => {
    const page = await readFile(new URL('./view.html', import.meta.url), 'utf8');

    expect(flowLinkAttributes(page, 'test-cases-implementation-link').markerEnd).toBe('url(#flow-arrow)');
    expect(page).toContain("document.getElementById(id).setAttribute('d', ['M', start.x, start.y, 'L', start.x, routeY, 'L', end.x, routeY, 'L', end.x, end.y].join(' '));");
  });

  test('shows fitting task labels intact and clamps overflowing labels while preserving full accessible text', async () => {
    const page = await readFile(new URL('./view.html', import.meta.url), 'utf8');
    const taskLabelStyle = page.match(/\.task button \{([^}]*)\}/)?.[1];
    expect(taskLabelStyle).toContain('display: -webkit-box;');
    expect(taskLabelStyle).toContain('-webkit-box-orient: vertical;');
    expect(taskLabelStyle).toContain('-webkit-line-clamp: 2;');
    expect(taskLabelStyle).toContain('overflow: hidden;');
    expect(page).toContain('button.textContent = task.label;');
    expect(page).toContain("button.setAttribute('aria-label', `${task.label}: ${task.status}. Show output.`);");
    expect(page).toContain('detailsTitle.textContent = `${task.label} — ${task.status}`;');
  });

  test('routes same-origin retry and resume actions and returns updated run state', async () => {
    const run: any = { id: 'run-a', recovery: { status: 'failed' } };
    let retryCalls = 0;
    let resumeCalls = 0;
    const workflow: any = {
      list: () => [run],
      listPersisted: async () => [run],
      context: async () => '/repo',
      retry: async (id: string) => { expect(id).toBe(run.id); retryCalls++; run.recovery.status = 'running'; return run; },
      resume: async (id: string) => { expect(id).toBe(run.id); resumeCalls++; run.recovery.status = 'running'; return run; },
    };
    const server = createServer(async () => [], 'session-a', workflow);
    cleanup.push(() => server.close());
    const url = await server.open();
    const headers = { Origin: new URL(url).origin, 'Content-Type': 'application/json' };
    const retryUrl = `${url}runs/${run.id}/retry`;
    expect((await fetch(retryUrl, { method: 'POST', headers: { ...headers, Origin: 'https://untrusted.example' }, body: '{}' })).status).toBe(403);
    expect(retryCalls).toBe(0);
    const retried = await fetch(retryUrl, { method: 'POST', headers, body: '{}' });
    expect(retried.status).toBe(200);
    expect(await retried.json()).toMatchObject({ recovery: { status: 'running' } });
    expect(retryCalls).toBe(1);
    expect((await (await fetch(`${url}runs`)).json()).runs[0].recovery.status).toBe('running');
    run.recovery.status = 'stopped';
    const resumed = await fetch(`${url}runs/${run.id}/resume`, { method: 'POST', headers, body: '{}' });
    expect(resumed.status).toBe(200);
    expect(await resumed.json()).toMatchObject({ recovery: { status: 'running' } });
    expect(resumeCalls).toBe(1);
    expect((await (await fetch(`${url}runs`)).json()).runs[0].recovery.status).toBe('running');
  });

  test('C1 removes a previously completed session from the user\'s runs', async () => {
    const { url } = await setupRunServer([completedSession('session-1')]);
    const headers = { Origin: new URL(url).origin, 'Content-Type': 'application/json' };
    expect((await (await fetch(url + 'runs')).json()).runs.map((run: { id: string }) => run.id)).toContain('session-1');

    const removal = await fetch(url + 'runs/session-1', { method: 'DELETE', headers });
    expect(removal.status).toBe(200);
    expect(await removal.json()).toEqual({ id: 'session-1' });
    expect((await (await fetch(url + 'runs')).json()).runs.map((run: { id: string }) => run.id)).not.toContain('session-1');
  });

  test('C2 removes one completed session without changing another', async () => {
    const session2 = completedSession('session-2');
    const { url } = await setupRunServer([completedSession('session-1'), session2]);
    const headers = { Origin: new URL(url).origin, 'Content-Type': 'application/json' };

    const removal = await fetch(url + 'runs/session-1', { method: 'DELETE', headers });
    expect(removal.status).toBe(200);
    const remaining = (await (await fetch(url + 'runs')).json()).runs;
    expect(remaining).toEqual([session2]);
  });

  test('C3 keeps an ongoing session present when completed-session removal is requested', async () => {
    const { directory, worktreeDirectory } = await setupRepository();
    const workflow = createTestWorkflow({
      ownerSessionId: 'session-a',
      worktreeDirectory,
      createClient: () => fakeClient(new Promise<string>(() => {})),
      getWorkingDirectory: async () => directory,
    });
    cleanup.push(() => workflow.close());
    const run = workflow.start('Ongoing session');
    await workflow.flush();
    const server = createServer(async () => [], 'session-a', workflow);
    cleanup.push(() => server.close());
    const url = await server.open();
    const headers = { Origin: new URL(url).origin, 'Content-Type': 'application/json' };

    const removal = await fetch(url + 'runs/' + run.id, { method: 'DELETE', headers });
    expect(removal.status).toBe(409);
    expect(await removal.json()).toEqual({ error: 'Only inactive runs can be removed.' });
    expect(workflow.list().find((entry) => entry.id === run.id)?.recovery.status).toBe('running');
    expect((await (await fetch(url + 'runs')).json()).runs.map((entry: { id: string }) => entry.id)).toContain(run.id);
  });

  test('removes failed and stopped flow records', async () => {
    const failed = { ...completedSession('failed-session'), recovery: { status: 'failed', currentStepId: null, lastCompletedStepId: null } };
    const stopped = { ...completedSession('stopped-session'), recovery: { status: 'stopped', currentStepId: null, lastCompletedStepId: null } };
    const { url } = await setupRunServer([failed, stopped]);
    const headers = { Origin: new URL(url).origin, 'Content-Type': 'application/json' };

    for (const id of [failed.id, stopped.id]) {
      const removal = await fetch(url + 'runs/' + id, { method: 'DELETE', headers });
      expect(removal.status).toBe(200);
      expect(await removal.json()).toEqual({ id });
    }
    expect((await (await fetch(url + 'runs')).json()).runs).toEqual([]);
  });

  test('omits missing runs from the dashboard list even when stale snapshots remain', async () => {
    const staleRun = { ...completedSession('missing-run'), recovery: { status: 'failed' } };
    const workflow: any = {
      list: () => [staleRun],
      listPersisted: async () => [],
      context: async () => '/repo',
    };
    const server = createServer(async () => [], 'session-a', workflow, async () => [staleRun]);
    cleanup.push(() => server.close());
    const url = await server.open();

    const response = await fetch(url + 'runs');
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ runs: [], cwd: '/repo' });
  });

  test('clears stale in-memory state when its persisted run record is missing', async () => {
    const staleRun = { ...completedSession('deleted-run'), recovery: { status: 'failed', currentStepId: null, lastCompletedStepId: null } };
    const { url, workflow, recoveryDirectory } = await setupRunServer([staleRun]);
    expect(workflow.list().map((run: { id: string }) => run.id)).toEqual(['deleted-run']);

    await rm(join(recoveryDirectory, 'deleted-run.json'));
    const response = await fetch(url + 'runs');
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ runs: [], cwd: expect.any(String) });
    expect(workflow.list()).toEqual([]);
  });

  test('C4 leaves other sessions unchanged when removal targets a missing session', async () => {
    const session1 = completedSession('session-1');
    const { url } = await setupRunServer([session1]);
    const headers = { Origin: new URL(url).origin, 'Content-Type': 'application/json' };

    const removal = await fetch(url + 'runs/missing-session', { method: 'DELETE', headers });
    expect(removal.status).toBe(200);
    expect(await removal.json()).toEqual({ id: 'missing-session' });
    expect((await (await fetch(url + 'runs')).json()).runs).toEqual([session1]);
  });

  test('migrates completed Test-writer snapshots to Implementation verification', async () => {
    const legacy = {
      ...completedSession('legacy-run'),
      implementation: { id: 'implementation', label: 'Implement request', status: 'done', output: '', tasks: [] },
      testWriter: {
        id: 'test-writer', label: 'Implement and run tests', status: 'done', output: 'Legacy test output',
        implementedCases: ['C1'], testResults: { commands: ['bun test'], passed: 1, failed: 0, output: '1 pass' },
      },
    };
    const { workflow } = await setupRunServer([legacy]);
    const run = workflow.list()[0];

    expect(run.testWriter).toBeUndefined();
    expect(run.implementation.verification).toMatchObject({
      status: 'done',
      implementedCases: ['C1'],
      testResults: { commands: ['bun test'], passed: 1, failed: 0, output: '1 pass' },
    });
  });

  test('migrates persisted waiting questions to failed runs without prompting', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dev-flow-waiting-migration-'));
    cleanup.push(() => rm(directory, { recursive: true, force: true }));
    const recoveryDirectory = join(directory, 'runs');
    const store = await createRecoveryStore(recoveryDirectory);
    const base = completedSession('legacy-waiting');
    const legacy = {
      ...base,
      tasks: [],
      planning: { id: 'planning', label: 'Plan', status: 'done', output: '', startedAt: null, finishedAt: null, tasks: [] },
      testCase: { id: 'test-cases', label: 'Cases', status: 'done', output: '', startedAt: null, finishedAt: null },
      integration: [],
      recovery: {
        status: 'waiting', currentStepId: 'implementation-1', lastCompletedStepId: null,
        question: 'Which format should Dev Flow use?',
      },
      implementation: {
        ...base.implementation,
        status: 'waiting',
        tasks: [{
          id: 'implementation-1', label: 'Implement request', status: 'waiting', output: '',
          startedAt: 1, finishedAt: null,
        }],
      },
    };
    await store.save(legacy);
    const workflow = createTestWorkflow({
      worktreeDirectory: join(directory, 'worktrees'),
      recoveryDirectory,
      createClient: () => fakeClient(Promise.resolve('unused')),
      getWorkingDirectory: async () => directory,
    });
    cleanup.push(() => workflow.close());
    await workflow.ready;
    const migrated = workflow.list()[0];
    expect(migrated.recovery).toMatchObject({ status: 'failed', currentStepId: 'implementation-1' });
    expect(migrated.recovery.question).toBeUndefined();
    expect(migrated.implementation.tasks[0].status).toBe('failed');
  });

  test('downloads and runs the official installer and removes its temporary directory', async () => {
    const calls: Array<[string, string[]]> = [];
    await updateDevFlow(async (command: string, args: string[]) => { calls.push([command, args]); });
    expect(calls).toHaveLength(2);
    expect(calls[0][0]).toBe('curl');
    expect(calls[0][1].slice(0, 2)).toEqual(['-fsSL', 'https://raw.githubusercontent.com/AlienEngineer/dev-flow/main/install.sh']);
    expect(calls[1]).toEqual(['sh', [calls[0][1][3]]]);
    await expect(access(dirname(calls[0][1][3]))).rejects.toThrow();

    let script = '';
    await expect(updateDevFlow(async (_command: string, args: string[]) => {
      script = args[3];
      throw Object.assign(new Error('curl failed'), { stderr: 'network unavailable\n' });
    })).rejects.toThrow('network unavailable');
    await expect(access(dirname(script))).rejects.toThrow();

    await expect(updateDevFlow(async (command: string, args: string[]) => {
      if (command === 'curl') { script = args[3]; return; }
      throw Object.assign(new Error('installer failed'), { stderr: 'permission denied\n' });
    })).rejects.toThrow('permission denied');
    await expect(access(dirname(script))).rejects.toThrow();
  });

  test('protects the update endpoint, prevents concurrent updates, and reports failures', async () => {
    let resolveUpdate!: () => void;
    let calls = 0;
    const server = createServer(async () => [], 'session-a', undefined, async () => [], async () => {
      calls++;
      if (calls === 1) await new Promise<void>((resolve) => { resolveUpdate = resolve; });
      else throw new Error('installer failed');
    });
    cleanup.push(() => server.close());
    const url = await server.open();
    const headers = { Origin: new URL(url).origin, 'Content-Type': 'application/json' };
    expect((await fetch(`${url}update`, { method: 'POST', headers: { ...headers, Origin: 'https://example.com' } })).status).toBe(403);
    expect((await fetch(`${url}update`, { method: 'POST', headers: { Origin: headers.Origin } })).status).toBe(403);
    expect(calls).toBe(0);
    const first = fetch(`${url}update`, { method: 'POST', headers });
    await waitFor(() => calls === 1);
    expect((await fetch(`${url}update`, { method: 'POST', headers })).status).toBe(409);
    resolveUpdate();
    const success = await first;
    expect(success.status).toBe(200);
    expect((await success.json()).message).toContain('Restart Copilot CLI');
    const failure = await fetch(`${url}update`, { method: 'POST', headers });
    expect(failure.status).toBe(500);
    expect(await failure.json()).toEqual({ error: 'Update failed: installer failed' });
  });

  test('reports registry failures instead of returning an empty session list', async () => {
    const server = createServer(async () => { throw new Error('registry unavailable'); }, 'session-a');
    cleanup.push(() => server.close());
    const response = await fetch(`${await server.open()}sessions`);
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: 'Could not read sessions: registry unavailable' });
  });

  test('opens the live app in the browser and reuses its server', async () => {
    const { registry } = await setupRegistry('session-a');
    const server = createServer(() => registry.list(), 'session-a');
    cleanup.push(() => server.close());
    const launches: Array<[string, string[]]> = [];
    const launch = async (command: string, args: string[]) => { launches.push([command, args]); };
    const url = await openDevFlow(server, launch, 'darwin');
    expect(await openDevFlow(server, launch, 'linux')).toBe(url);
    expect(launches).toEqual([['open', [url]], ['xdg-open', [url]]]);
    expect((await fetch(url)).status).toBe(200);
  });

  test('reports browser launch failures with the app URL', async () => {
    const server = createServer(async () => [], 'session-a');
    cleanup.push(() => server.close());
    const url = await server.open();
    const launch = async () => { throw new Error('launcher failed'); };
    await expect(openDevFlow(server, launch, 'darwin')).rejects.toThrow(`launcher failed. Open ${url} manually.`);
  });

  test('runs queued prompts sequentially and tracks their runs', async () => {
    const { directory, worktreeDirectory } = await setupRepository();
    let finishFirstPlanning!: (value: string) => void;
    const firstPlanning = new Promise<string>((resolve) => { finishFirstPlanning = resolve; });
    let clientCount = 0;
    const prompts: string[] = [];
    const workflow = createTestWorkflow({
      createClient: () => {
        const index = clientCount++;
        return fakeClient(Promise.resolve('unused'), undefined, {
          planning: index === 0 ? firstPlanning : undefined,
          onPrompt: (prompt) => prompts.push(prompt),
        });
      },
      worktreeDirectory,
      getWorkingDirectory: async () => directory,
      onError: (error: Error) => { throw error; },
    });
    cleanup.push(() => workflow.close());

    const tool = createQueueTool(() => workflow);
    const first = JSON.parse(await tool.handler({ prompt: 'First prompt' }));
    const second = JSON.parse(await tool.handler({ prompt: 'Second prompt' }));
    const third = workflow.enqueue('Third prompt');
    const removed = workflow.enqueue('Remove me');
    expect(first).toMatchObject({ status: 'running', runId: workflow.list()[0].id });
    expect(second).toMatchObject({ status: 'pending', runId: null });
    expect(workflow.moveQueuedTask(third.id, 'up')).toMatchObject({ id: third.id });
    expect(workflow.listQueue().map((item) => item.prompt)).toEqual(['First prompt', 'Third prompt', 'Second prompt', 'Remove me']);
    workflow.moveQueuedTask(third.id, 'down');
    expect(workflow.listQueue().map((item) => item.prompt)).toEqual(['First prompt', 'Second prompt', 'Third prompt', 'Remove me']);
    workflow.moveQueuedTask(third.id, 'up');
    workflow.moveQueuedTask(removed.id, 'down');
    expect(workflow.listQueue().map((item) => item.prompt)).toEqual(['First prompt', 'Third prompt', 'Second prompt', 'Remove me']);
    expect(workflow.removeQueuedTask(removed.id)).toMatchObject({ id: removed.id });
    expect(workflow.listQueue().map((item) => item.id)).toEqual([first.queueId, third.id, second.queueId]);
    expect(() => workflow.moveQueuedTask(first.queueId, 'up')).toThrow('Only pending prompts can be changed.');
    expect(() => workflow.removeQueuedTask('missing')).toThrow('Queued prompt not found.');
    expect(() => workflow.moveQueuedTask(second.queueId, 'sideways')).toThrow('Direction must be up or down.');
    await expect(tool.handler({ prompt: '  ' })).rejects.toThrow();
    expect(workflow.listQueue().map((item) => item.status)).toEqual(['running', 'pending', 'pending']);
    expect(workflow.list()).toHaveLength(1);
    expect(() => workflow.start('Direct start')).toThrow('already running');

    finishFirstPlanning('{"tasks":["Add greeting support"]}');
    await waitFor(() => workflow.listQueue().every((item) => item.status === 'done' || item.status === 'failed'));
    expect(workflow.listQueue().map((item) => item.status)).toEqual(['done', 'done', 'done']);
    const branches = workflow.list().map((run) => run.branch);
    expect(new Set(branches).size).toBe(3);
    expect(branches.every((branch) => branch.startsWith('dev-flow/'))).toBe(true);
    expect(prompts.some((prompt) => prompt.includes('Request:\nSecond prompt'))).toBe(true);
    expect(workflow.listQueue().map((item) => item.runId)).toEqual(workflow.list().map((run) => run.id));
  });

  test('queues a chat request behind a directly started flow', async () => {
    const { directory, worktreeDirectory } = await setupRepository();
    let finishFirstPlanning!: (value: string) => void;
    const firstPlanning = new Promise<string>((resolve) => { finishFirstPlanning = resolve; });
    let clientCount = 0;
    const workflow = createTestWorkflow({
      createClient: () => fakeClient(Promise.resolve('unused'), undefined, {
        planning: clientCount++ === 0 ? firstPlanning : undefined,
      }),
      worktreeDirectory,
      getWorkingDirectory: async () => directory,
      onError: (error: Error) => { throw error; },
    });
    cleanup.push(() => workflow.close());

    workflow.start('Direct prompt');
    const tool = createQueueTool(() => workflow);
    const queued = JSON.parse(await tool.handler({ prompt: 'Queued prompt' }));
    expect(queued).toMatchObject({ status: 'pending', runId: null });
    expect(workflow.list()).toHaveLength(1);

    finishFirstPlanning('{"tasks":["Add greeting support"]}');
    await waitFor(() => workflow.listQueue()[0].status === 'done' || workflow.listQueue()[0].status === 'failed');
    expect(workflow.listQueue()[0].status).toBe('done');
    const branches = workflow.list().map((run) => run.branch);
    expect(new Set(branches).size).toBe(2);
  });

  test('prepares a local branch name and creates and verifies the worktree before starting agents', async () => {
    const { directory, remote, worktreeDirectory } = await setupRepository();
    let time = 1000;
    const prompts: string[] = [];
    const sessions: Array<{ workingDirectory: string; agent?: string | { name: string }; customAgents?: Array<{ name: string; model?: string }>; availableTools?: string[] }> = [];
    let worktreeExistsWhenClientCreated = false;
    let workflow: ReturnType<typeof createTestWorkflow>;
    workflow = createTestWorkflow({
      createClient: () => {
        worktreeExistsWhenClientCreated = workflow.list()[0].tasks[2].status === 'done';
        return fakeClient(Promise.resolve('unused'), undefined, {
          onConflict: async (directory) => writeFile(join(directory, 'hello.txt'), 'hello\n'),
          onPrompt: (prompt) => prompts.push(prompt),
          onSession: (config) => sessions.push(config),
          usage: { inputTokens: 120, outputTokens: 30 },
          planning: Promise.resolve(JSON.stringify({ tasks: [
            'Inspect the existing login flow',
            'Add login support',
            'Run focused login checks',
          ] })),
        });
      },
      worktreeDirectory,
      getWorkingDirectory: async () => directory,
      getProjectInstructions: async () => ({ setup: 'Use the feature prefix.', planning: 'Keep the task list focused.', implementation: "Follow this project's conventions.", integration: '' }),
      onError: (error: Error) => { throw error; },
      now: () => time,
    });
    cleanup.push(() => workflow.close());
    const run = workflow.start('Add login');
    expect(run.tasks.map((task: { label: string }) => task.label)).toEqual([
      'Prepare worktree branch', 'Pull from default branch', 'Create branch and worktree',
    ]);
    expect(run.integration.map((task: { label: string }) => task.label)).toEqual([
      'Commit changes', 'Merge default branch', 'Push branch', 'Create the PR', 'Merge the PR when all checks pass',
      'Pull latest changes from main',
    ]);
    expect(run.tasks.map((task: { status: string }) => task.status)).toEqual(['running', 'pending', 'pending']);
    expect(run.tasks[0].startedAt).toBe(1000);
    expect(run.tasks.map((task: { startedAt: number | null }) => task.startedAt)).toEqual([1000, null, null]);
    expect(run.tasks[0].finishedAt).toBeNull();
    expect(run).not.toHaveProperty('critique');
    expect(() => workflow.start('Another request')).toThrow('already running');
    time = 4500;
    await waitFor(() => run.recovery.status === 'completed' || run.recovery.status === 'failed');
    expect(run.tasks.map((task: { status: string }) => task.status)).toEqual(['done', 'done', 'done']);
    expect(run.tasks.map((task: { finishedAt: number | null }) => task.finishedAt)).toEqual([4500, 4500, 4500]);
    expect(run.tasks[2].startedAt).toBe(4500);
    expect(run.branch).toMatch(/^dev-flow\/add-login-[a-f0-9]{12}$/);
    expect(run.tasks[0].output).toContain(run.branch);
    expect(prompts.some((prompt) => prompt.includes('Generate one short git branch name'))).toBe(false);
    expect(prompts[0]).toContain('Keep the task list focused.');
    expect(prompts[0]).toContain('The Implementation agent owns production changes, test changes, and test execution');
    const implementationPrompts = prompts.filter((value) => value.includes('Current task:\n'));
    expect(implementationPrompts[0]).toContain("Follow this project's conventions.");
    expect(implementationPrompts[0]).toContain('1. Inspect the existing login flow');
    expect(implementationPrompts[0]).toContain('Current task:\n1. Inspect the existing login flow');
    expect(implementationPrompts[1]).toContain('Current task:\n2. Add login support');
    expect(implementationPrompts[2]).toContain('Current task:\n3. Run focused login checks');
    expect(run.planning).toMatchObject({ status: 'done', tasks: [
      'Inspect the existing login flow', 'Add login support', 'Run focused login checks',
    ] });
    expect(run.implementation.tasks.map((task: { label: string; status: string }) => [task.label, task.status])).toEqual([
      ['Inspect the existing login flow', 'done'],
      ['Add login support', 'done'],
      ['Run focused login checks', 'done'],
    ]);
    expect(run.tasks[0].aiTokenUsage).toBeUndefined();
    expect(run.planning.aiTokenUsage).toBe(150);
    expect(run.implementation.aiTokenUsage).toBe(600);
    expect(run.implementation.tasks.map((task: { aiTokenUsage: number }) => task.aiTokenUsage)).toEqual([150, 150, 150]);
    expect(run.tasks[1].output).toContain('refs/remotes/origin/main');
    expect(run.tasks[2].output).toContain('$ cw ');
    expect(run.tasks[2].output).toContain(`sw ${run.branch}`);
    expect((await git('git', ['branch', '--show-current'], { cwd: directory })).stdout.trim()).toBe('main');
    expect((await git('git', ['branch', '--show-current'], { cwd: run.cwd })).stdout.trim()).toBe(run.branch);
    await waitFor(() => run.implementation.status === 'done');
    expect(run.integration.map((task: { status: string }) => task.status)).toEqual(['done', 'done', 'done', 'done', 'done', 'done']);
    expect((await git('git', ['--git-dir', remote, 'rev-parse', `refs/heads/${run.branch}`])).stdout.trim())
      .toBe((await git('git', ['rev-parse', 'HEAD'], { cwd: run.cwd })).stdout.trim());
    expect((await git('git', ['log', '-1', '--format=%B'], { cwd: run.cwd })).stdout)
      .toContain('Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>');
    expect(run.implementation.output).toContain('File updated');
    expect(run.implementation.sessionId).toBe('fake-2');
    expect(worktreeExistsWhenClientCreated).toBe(true);
    expect(sessions[0]).toMatchObject({ agent: 'dev-flow-task-planning', customAgents: [{ name: 'dev-flow-task-planning' }], availableTools: [] });
    expect(sessions.map((session) => session.workingDirectory)).toEqual([run.cwd, run.cwd, run.cwd]);
  });

  test('C1: Repository Setup creates and checks out a new branch based on main in a linked worktree', async () => {
    const { bareDirectory, root, worktreeDirectory } = await setupBareRepository();
    const sessions: Array<{ workingDirectory: string }> = [];
    const workflow = createTestWorkflow({
      createClient: () => fakeClient(Promise.resolve('feature/bare-workflow'), undefined, {
        onSession: (config) => sessions.push(config),
      }),
      worktreeDirectory,
      getWorkingDirectory: async () => bareDirectory,
      onError: (error: Error) => { throw error; },
    });
    cleanup.push(() => workflow.close());
    const run = workflow.start('Create a greeting from a bare repository');
    await waitFor(() => ['completed', 'failed'].includes(run.recovery.status));

    expect(run.recovery.status).toBe('completed');
    expect(run.sourceIsBare).toBe(true);
    expect(run.cwd).toBe(join(await realpath(bareDirectory), run.branch.replaceAll('/', '-')));
    expect(sessions.map((session) => session.workingDirectory)).toEqual([run.cwd, run.cwd, run.cwd]);
    expect(run.tasks[2].output).toContain(`sw ${run.branch}`);
    expect((await git('git', ['branch', '--show-current'], { cwd: run.cwd })).stdout.trim()).toBe(run.branch);
    expect((await git('git', ['--git-dir', bareDirectory, 'branch', '--list', run.branch], { cwd: root })).stdout).toContain(run.branch);
    const worktrees = (await git('git', ['--git-dir', bareDirectory, 'worktree', 'list', '--porcelain'], { cwd: root })).stdout;
    expect(worktrees).toContain(`worktree ${await realpath(run.cwd)}`);
    expect(worktrees).toContain(`branch refs/heads/${run.branch}`);
    expect(run.integration[5].status).toBe('skipped');
    expect(run.baseBranch).toBe('main');
    expect(run.branch).not.toBe('main');
    expect((await git('git', ['rev-parse', 'HEAD^'], { cwd: run.cwd })).stdout.trim()).toBe(run.initialHead);
    expect(run.integration[5].output).toContain('bare repository has no checked-out default branch');
  });

  test('C2: Task files and commits stay in the setup worktree, not the bare checkout', async () => {
    const { bareDirectory, root, worktreeDirectory, sessions, run } = await runBareRepositoryWorkflow();
    expect(run.recovery.status).toBe('completed');
    expect(run.cwd).toBe(join(await realpath(bareDirectory), run.branch.replaceAll('/', '-')));
    expect(sessions.map((session) => session.workingDirectory)).toEqual([run.cwd, run.cwd, run.cwd]);
    expect((await git('git', ['branch', '--show-current'], { cwd: run.cwd })).stdout.trim()).toBe(run.branch);
    expect(await readFile(join(run.cwd, 'hello.txt'), 'utf8')).toBe('hello\n');
    expect((await git('git', ['show', 'HEAD:hello.txt'], { cwd: run.cwd })).stdout).toBe('hello\n');
    expect((await git('git', ['log', '-1', '--format=%s'], { cwd: run.cwd })).stdout.trim()).toBe('feat: add greeting');
    expect((await git('git', ['rev-parse', 'HEAD^'], { cwd: run.cwd })).stdout.trim()).toBe(run.initialHead);
    expect((await git('git', ['--git-dir', bareDirectory, 'rev-parse', 'refs/heads/main'], { cwd: root })).stdout.trim()).toBe(run.sourceHead);
    expect((await git('git', ['--git-dir', bareDirectory, 'ls-tree', '-r', '--name-only', 'refs/heads/main'], { cwd: root })).stdout)
      .not.toContain('hello.txt');
    const bareFileExists = await access(join(bareDirectory, 'hello.txt')).then(() => true, (error) => {
      if (error.code !== 'ENOENT') throw error;
      return false;
    });
    expect(bareFileExists).toBe(false);
  });

  test('uses sw from a linked checkout without cloning or changing its branch', async () => {
    const { bareDirectory, root, worktreeDirectory } = await setupBareRepository();
    const directory = join(bareDirectory, 'main');
    await git('git', ['--git-dir', bareDirectory, 'worktree', 'add', directory, 'main']);
    const sourceHead = (await git('git', ['rev-parse', 'HEAD'], { cwd: directory })).stdout.trim();
    const workflow = createTestWorkflow({
      worktreeDirectory,
      getWorkingDirectory: async () => directory,
      createClient: () => fakeClient(Promise.resolve('feature/linked-setup')),
    });
    cleanup.push(() => workflow.close());
    const run = workflow.start('Create a greeting from a linked checkout');
    await waitFor(() => ['completed', 'failed'].includes(run.recovery.status));

    expect(run.recovery.status).toBe('completed');
    expect(run.setupDirectory).toBe(await realpath(bareDirectory));
    expect(run.tasks[2].output).toContain(`$ sw ${run.branch}`);
    expect(run.tasks[2].output).not.toContain('$ cw ');
    expect((await git('git', ['branch', '--show-current'], { cwd: directory })).stdout.trim()).toBe('main');
    expect((await git('git', ['rev-parse', 'HEAD'], { cwd: directory })).stdout.trim()).toBe(sourceHead);
    expect((await git('git', ['rev-parse', 'HEAD^'], { cwd: run.cwd })).stdout.trim()).toBe(run.initialHead);
    expect((await git('git', ['--git-dir', bareDirectory, 'worktree', 'list'], { cwd: root })).stdout).toContain(run.cwd);
  });

  test('reports a missing sw function and retries the recorded branch without a Git fallback', async () => {
    const { bareDirectory, worktreeDirectory } = await setupBareRepository();
    let functionAvailable = false;
    const workflow = createTestWorkflow({
      worktreeDirectory,
      getWorkingDirectory: async () => bareDirectory,
      createClient: () => fakeClient(Promise.resolve('feature/function-retry')),
      runShell: async (command: string, args: string[], config: Parameters<typeof git>[2]) => git(command,
        functionAvailable ? args : args.map((arg) => arg === '-ic' ? '-fc' : arg), {
          ...config,
          env: { ...config?.env, ZDOTDIR: join(dirname(worktreeDirectory), 'shell') },
        }),
    });
    cleanup.push(() => workflow.close());
    const run = workflow.start('Create a greeting');
    await waitFor(() => run.recovery.status === 'failed');
    expect(run.tasks[2].status).toBe('failed');
    expect(run.tasks[2].output).toContain('Required worktree function is unavailable: sw');
    expect(run.planning.status).toBe('pending');
    const branchName = run.branch;
    functionAvailable = true;
    await workflow.retry(run.id);
    await waitFor(() => ['completed', 'failed'].includes(run.recovery.status));
    expect(run.recovery.status).toBe('completed');
    expect(run.branch).toBe(branchName);
    expect(run.tasks[2].output).toContain(`$ sw ${run.branch}`);
  });

  test('creates a task branch distinct from the default branch', async () => {
    const { bareDirectory, worktreeDirectory } = await setupBareRepository();
    const workflow = createTestWorkflow({
      worktreeDirectory,
      getWorkingDirectory: async () => bareDirectory,
      createClient: () => fakeClient(Promise.resolve('main')),
    });
    cleanup.push(() => workflow.close());
    const run = workflow.start('Create a greeting');
    await waitFor(() => ['completed', 'failed'].includes(run.recovery.status));
    expect(run.recovery.status).toBe('completed');
    expect(run.branch).not.toBe(run.baseBranch);
    expect(run.tasks[2].status).toBe('done');
  });

  test('completes test-only implementation tasks and runs verification before integration', async () => {
    const { directory, worktreeDirectory } = await setupRepository();
    const prompts: string[] = [];
    const workflow = createTestWorkflow({
      createClient: () => fakeClient(Promise.resolve('feature/skip-tests'), undefined, {
        planning: Promise.resolve(JSON.stringify({ tasks: ['Add greeting support', 'Update greeting tests', 'Check greeting behavior'] })),
        implementationResponses: [
          JSON.stringify({ status: 'completed', summary: 'Added greeting', commitMessage: 'feat: add greeting' }),
          JSON.stringify({ status: 'completed', summary: 'Updated greeting tests', commitMessage: 'feat: add greeting' }),
          JSON.stringify({ status: 'completed', summary: 'Checked greeting', commitMessage: 'feat: add greeting' }),
        ],
        onPrompt: (prompt) => prompts.push(prompt),
      }),
      worktreeDirectory,
      getWorkingDirectory: async () => directory,
      onError: (error: Error) => { throw error; },
    });
    cleanup.push(() => workflow.close());
    const run = workflow.start('Add greeting and update its tests');
    await waitFor(() => ['completed', 'failed'].includes(run.recovery.status));

    expect(run.recovery.status).toBe('completed');
    expect(run.implementation.tasks.map((task: { status: string }) => task.status)).toEqual(['done', 'done', 'done']);
    expect(run.implementation.verification.status).toBe('done');
    expect(prompts.find((prompt) => prompt.includes('Define an ordered, request-specific list'))).toContain('Include test work when the request calls for it');
    expect(prompts.filter((prompt) => prompt.includes('Current task:\n'))).toHaveLength(3);
    const persisted = JSON.parse(await readFile(join(worktreeDirectory, '..', 'runs', `${run.id}.json`), 'utf8'));
    expect(persisted.run.implementation.tasks[1].status).toBe('done');
  });

  test('waits for test cases before Implementation writes and runs tests', async () => {
    const { directory, worktreeDirectory } = await setupRepository();
    let finishImplementation!: (value: string) => void;
    let finishTestCases!: (value: string) => void;
    const implementation = new Promise<string>((resolve) => { finishImplementation = resolve; });
    const testCases = new Promise<string>((resolve) => { finishTestCases = resolve; });
    const caseSpec = { testCases: [{ id: 'C1', behavior: 'A valid request returns its result', inputs: 'Submit value X', expectedOutcome: 'The result contains X' }] };
    const verificationPrompts: string[] = [];
    const sessions: Array<{ agent?: string | { name: string } }> = [];
    const workflow = createTestWorkflow({
      createClient: () => fakeClient(Promise.resolve('feature/sequential-agents'), implementation, {
        onSession: (config) => sessions.push(config),
        onPrompt: (prompt) => { if (prompt.includes('Test-case specification:\n')) verificationPrompts.push(prompt); },
        testCases,
      }),
      worktreeDirectory,
      getWorkingDirectory: async () => directory,
      onError: (error: Error) => { throw error; },
    });
    cleanup.push(() => workflow.close());

    const run = workflow.start('Add greeting support');
    await waitFor(() => run.testCase.status === 'running');
    expect(run.implementation.tasks[0].status).toBe('pending');
    expect(run.implementation.verification.status).toBe('pending');
    expect(sessions.some((session) => (typeof session.agent === 'string' ? session.agent : session.agent?.name) === 'dev-flow-test-writer')).toBe(false);

    finishTestCases(JSON.stringify(caseSpec));
    await waitFor(() => run.testCase.status === 'done' && run.implementation.tasks?.[0]?.status === 'running');
    expect(run.implementation.tasks[0].status).toBe('running');
    expect(sessions.some((session) => (typeof session.agent === 'string' ? session.agent : session.agent?.name) === 'dev-flow-test-writer')).toBe(false);

    finishImplementation(JSON.stringify({ status: 'completed', summary: 'Implemented', commitMessage: 'feat: add greeting' }));
    await waitFor(() => run.implementation.verification.status === 'done' || run.integration.some((task: { status: string }) => task.status === 'failed'));
    expect(run.testCase.specification).toEqual(caseSpec);
    expect(verificationPrompts).toHaveLength(1);
    expect(verificationPrompts[0]).toContain(JSON.stringify(caseSpec, null, 2));
    expect(sessions.some((session) => (typeof session.agent === 'string' ? session.agent : session.agent?.name) === 'dev-flow-implementation')).toBe(true);
    await waitFor(() => run.integration[5].status === 'done' || run.integration.some((task: { status: string }) => task.status === 'failed'));
    expect(run.implementation.verification.status).toBe('done');
    expect(run.implementation.verification.implementedCases).toEqual(['C1']);
    expect(run.implementation.verification.testResults).toMatchObject({ commands: ['bun test'], passed: 1, failed: 0 });
  });

  test('C1 gives Implementation the exact ordered behavior cases', async () => {
    const { directory, worktreeDirectory } = await setupRepository();
    const caseSpec = { testCases: [
      { id: 'C1', behavior: 'Save a draft', inputs: 'Save a draft', expectedOutcome: 'The draft is saved' },
      { id: 'C2', behavior: 'Submit a form', inputs: 'Submit a form', expectedOutcome: 'The form is submitted' },
    ] };
    const verificationPrompt: string[] = [];
    const workflow = createTestWorkflow({
      createClient: () => fakeClient(Promise.resolve('feature/exact-writer-cases'), undefined, {
        onPrompt: (prompt) => { if (prompt.includes('Test-case specification:\n')) verificationPrompt.push(prompt); },
        testCases: Promise.resolve(JSON.stringify(caseSpec)),
      }),
      worktreeDirectory,
      getWorkingDirectory: async () => directory,
      onError: (error: Error) => { throw error; },
    });
    cleanup.push(() => workflow.close());

    const run = workflow.start('Create form tests');
    await waitFor(() => run.integration[5].status === 'done' || run.implementation.verification.status === 'failed');

    expect(verificationPrompt).toHaveLength(1);
    expect(verificationPrompt[0]).toContain(JSON.stringify(caseSpec, null, 2));
    expect(run.implementation.verification.status).toBe('done');
    expect(run.implementation.verification.implementedCases).toEqual(['C1', 'C2']);
  });

  test('C2 gives Implementation the latest author-provided cases', async () => {
    const { directory, worktreeDirectory } = await setupRepository();
    const previousCases = [
      { id: 'C1', behavior: 'Save a draft', inputs: 'Save a draft', expectedOutcome: 'The draft is saved' },
      { id: 'C2', behavior: 'Submit a form', inputs: 'Submit a form', expectedOutcome: 'The form is submitted' },
    ];
    const latestCases = [
      { id: 'C3', behavior: 'Cancel an order', inputs: 'Cancel an order', expectedOutcome: 'The order is cancelled' },
      { id: 'C4', behavior: 'View order status', inputs: 'View order status', expectedOutcome: 'The status is shown' },
    ];
    const verificationPrompt: string[] = [];
    const workflow = createTestWorkflow({
      createClient: () => fakeClient(Promise.resolve('feature/replaced-writer-cases'), undefined, {
        onPrompt: (prompt) => { if (prompt.includes('Test-case specification:\n')) verificationPrompt.push(prompt); },
        testCases: Promise.resolve(JSON.stringify({ testCases: latestCases })),
      }),
      worktreeDirectory,
      getWorkingDirectory: async () => directory,
      onError: (error: Error) => { throw error; },
    });
    cleanup.push(() => workflow.close());

    const run = workflow.start('Replace the form tests with order tests');
    await waitFor(() => run.integration[5].status === 'done' || run.implementation.verification.status === 'failed');

    expect(verificationPrompt).toHaveLength(1);
    expect(verificationPrompt[0]).toContain(JSON.stringify({ testCases: latestCases }, null, 2));
    for (const previousCase of previousCases) expect(verificationPrompt[0]).not.toContain(previousCase.behavior);
    expect(run.implementation.verification.status).toBe('done');
    expect(run.implementation.verification.implementedCases).toEqual(['C3', 'C4']);
  });

  test('C3 still runs existing tests when the author provides no cases', async () => {
    const { directory, worktreeDirectory } = await setupRepository();
    const workflow = createTestWorkflow({
      createClient: () => fakeClient(Promise.resolve('feature/empty-writer-cases'), undefined, {
        testCases: Promise.resolve('{"testCases":[]}'),
      }),
      worktreeDirectory,
      getWorkingDirectory: async () => directory,
      onError: (error: Error) => { throw error; },
    });
    cleanup.push(() => workflow.close());

    const run = workflow.start('No test cases');
    await waitFor(() => run.implementation.verification.status === 'done' || run.testCase.status === 'failed');

    expect(run.testCase.specification).toEqual({ testCases: [] });
    expect(run.implementation.verification.status).toBe('done');
    expect(run.implementation.verification.implementedCases).toEqual([]);
    expect(run.implementation.verification.testResults.commands).toEqual(['bun test']);
  });

  test('completes verification when no cases or runnable tests exist', async () => {
    const { directory, worktreeDirectory } = await setupRepository();
    const workflow = createTestWorkflow({
      createClient: () => fakeClient(Promise.resolve('feature/no-tests'), undefined, {
        testCases: Promise.resolve('{"testCases":[]}'),
        verificationResponses: [JSON.stringify({
          status: 'completed',
          summary: 'No behavior cases or runnable tests were found; relevant checks passed',
          question: '',
          commitMessage: 'feat: add greeting',
          implementedCases: [],
          testResults: { commands: ['bun test'], passed: 0, failed: 0, output: 'No tests found' },
        })],
      }),
      worktreeDirectory,
      getWorkingDirectory: async () => directory,
      onError: (error: Error) => { throw error; },
    });
    cleanup.push(() => workflow.close());

    const run = workflow.start('Update a repository without tests');
    await waitFor(() => ['completed', 'failed'].includes(run.recovery.status));

    expect(run.recovery.status).toBe('completed');
    expect(run.implementation.verification.status).toBe('done');
    expect(run.implementation.verification.testResults).toMatchObject({ passed: 0, failed: 0 });
  });

  test('C1 records the authored behavior case as implemented by Implementation', async () => {
    const { directory, worktreeDirectory } = await setupRepository();
    const testCase = { id: 'C1', behavior: 'Save a draft', inputs: 'Save a draft', expectedOutcome: 'The draft is saved' };
    const workflow = createTestWorkflow({
      createClient: () => fakeClient(Promise.resolve('feature/writer-case-task'), undefined, {
        testCases: Promise.resolve(JSON.stringify({ testCases: [testCase] })),
      }),
      worktreeDirectory,
      getWorkingDirectory: async () => directory,
      onError: (error: Error) => { throw error; },
    });
    cleanup.push(() => workflow.close());

    const run = workflow.start('Create draft tests');
    await waitFor(() => run.integration[5].status === 'done' || run.implementation.verification.status === 'failed');

    expect(run.implementation.verification.implementedCases).toEqual([testCase.id]);
  });

  test('C2 reports all authored cases in their original order', async () => {
    const { directory, worktreeDirectory } = await setupRepository();
    const testCases = [
      { id: 'C1', behavior: 'Save a draft', inputs: 'Save a draft', expectedOutcome: 'The draft is saved' },
      { id: 'C2', behavior: 'Submit a form', inputs: 'Submit a form', expectedOutcome: 'The form is submitted' },
    ];
    const workflow = createTestWorkflow({
      createClient: () => fakeClient(Promise.resolve('feature/writer-case-tasks'), undefined, {
        testCases: Promise.resolve(JSON.stringify({ testCases })),
      }),
      worktreeDirectory,
      getWorkingDirectory: async () => directory,
      onError: (error: Error) => { throw error; },
    });
    cleanup.push(() => workflow.close());

    const run = workflow.start('Create form tests');
    await waitFor(() => run.integration[5].status === 'done' || run.implementation.verification.status === 'failed');

    expect(run.implementation.verification.implementedCases).toEqual(['C1', 'C2']);
  });

  test('C3 excludes a case authored by someone other than the Test-case Author', async () => {
    const { directory, worktreeDirectory } = await setupRepository();
    const testCases = [
      { id: 'C1', behavior: 'Save a draft', inputs: 'Save a draft', expectedOutcome: 'The draft is saved', author: 'dev-flow-test-case-author' },
      { id: 'C2', behavior: 'Delete a draft', inputs: 'Delete a draft', expectedOutcome: 'The draft is deleted', author: 'another-author' },
    ];
    const workflow = createTestWorkflow({
      createClient: () => fakeClient(Promise.resolve('feature/author-filtered-writer-tasks'), undefined, {
        testCases: Promise.resolve(JSON.stringify({ testCases })),
      }),
      worktreeDirectory,
      getWorkingDirectory: async () => directory,
      onError: (error: Error) => { throw error; },
    });
    cleanup.push(() => workflow.close());

    const run = workflow.start('Create draft tests from the Test-case Author');
    await waitFor(() => run.testCase.status === 'failed' || run.integration[5].status === 'done');

    expect(run.implementation.verification.implementedCases).toEqual(['C1']);
  });

  test('repairs a failed verification before integration', async () => {
    const { directory, worktreeDirectory } = await setupRepository();
    const failureOutput = 'Biome CLI version does not match the repository configuration';
    const failing = JSON.stringify({
      status: 'blocked', summary: 'Tool version mismatch', commitMessage: 'feat: add greeting',
      implementedCases: [], testResults: { commands: ['bun test', 'bun biome check'], passed: 1, failed: 1, output: failureOutput },
    });
    const prompts: string[] = [];
    const workflow = createTestWorkflow({
      createClient: () => fakeClient(Promise.resolve('feature/repair-check'), undefined, {
        verificationResponses: [failing],
        onPrompt: (prompt) => { if (prompt.includes('Test-case specification:\n')) prompts.push(prompt); },
      }),
      worktreeDirectory,
      getWorkingDirectory: async () => directory,
      onError: (error: Error) => { throw error; },
    });
    cleanup.push(() => workflow.close());

    const run = workflow.start('Add greeting support');
    await waitFor(() => ['completed', 'failed'].includes(run.recovery.status));
    expect(run.recovery.status).toBe('completed');
    expect(run.implementation.verification.status).toBe('done');
    expect(run.implementation.verification.output).toContain(failureOutput);
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain(failureOutput);
    expect(prompts[1]).toContain('Diagnose and fix the underlying issues');
    expect(run.integration.every((task: { status: string }) => ['done', 'skipped'].includes(task.status))).toBe(true);
  });

  test('rejects verification results that do not return exact case IDs', async () => {
    const { directory, worktreeDirectory } = await setupRepository();
    const incomplete = JSON.stringify({
      status: 'completed', summary: 'Done', commitMessage: 'feat: add greeting',
      implementedCases: ['C1: Add greeting support'],
      testResults: { commands: ['bun test'], passed: 1, failed: 0, output: '1 pass' },
    });
    const prompts: string[] = [];
    const workflow = createTestWorkflow({
      createClient: () => fakeClient(Promise.resolve('feature/repair-result'), undefined, {
        verificationResponses: [incomplete],
        onPrompt: (prompt) => { if (prompt.includes('Test-case specification:\n')) prompts.push(prompt); },
      }),
      worktreeDirectory,
      getWorkingDirectory: async () => directory,
      onError: (error: Error) => { throw error; },
    });
    cleanup.push(() => workflow.close());

    const run = workflow.start('Add greeting support');
    await waitFor(() => ['completed', 'failed'].includes(run.recovery.status));
    expect(run.recovery.status).toBe('completed');
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain('invalid test verification result');
    expect(run.implementation.verification.implementedCases).toEqual(['C1']);
  });

  test('blocks integration with failure evidence after bounded verification repairs', async () => {
    const { directory, worktreeDirectory } = await setupRepository();
    const failureOutput = 'FAIL C1: expected value X, received value Y';
    const failing = JSON.stringify({
      status: 'blocked', summary: 'C1 remains failing', commitMessage: 'feat: add greeting',
      implementedCases: ['C1'], testResults: { commands: ['bun test'], passed: 0, failed: 1, output: failureOutput },
    });
    const prompts: string[] = [];
    const sessions: Array<{ agent?: string | { name: string } }> = [];
    const workflow = createTestWorkflow({
      createClient: () => fakeClient(Promise.resolve('feature/test-fix'), undefined, {
        onPrompt: (prompt) => prompts.push(prompt),
        onSession: (config) => sessions.push(config),
        verificationResponses: [failing, failing, failing],
      }),
      worktreeDirectory,
      getWorkingDirectory: async () => directory,
      onError: (error: Error) => { throw error; },
    });
    cleanup.push(() => workflow.close());

    const run = workflow.start('Add greeting support');
    await waitFor(() => run.recovery.status === 'failed');
    expect(run.recovery.reason).toContain('C1 remains failing');
    expect(run.recovery.question).toBeUndefined();
    expect(run.implementation.verification.testResults).toMatchObject({ failed: 1, output: failureOutput });
    expect(run.implementation.verification.output).toContain(failureOutput);
    expect(prompts.filter((prompt) => prompt.includes('Complete the test work'))).toHaveLength(3);
    expect(prompts.find((prompt) => prompt.includes('Complete the test work'))).toContain('fix the production behavior or test and rerun');
    expect(sessions.map((session) => typeof session.agent === 'string' ? session.agent : session.agent?.name))
      .not.toContain('dev-flow-test-writer');
    expect(run.integration.every((task: { status: string }) => task.status === 'pending')).toBe(true);
  });

  test('uses the implementation agent to resolve ambiguous verification without asking the user', async () => {
    const { directory, worktreeDirectory } = await setupRepository();
    let clients = 0;
    const prompts: string[] = [];
    const blocked = JSON.stringify({
      status: 'blocked', summary: 'The expected behavior is unclear', question: 'Should empty input be rejected?',
      commitMessage: '', implementedCases: [],
      testResults: { commands: [], passed: 0, failed: 0, output: 'Cannot verify without the expected behavior.' },
    });
    const workflow = createTestWorkflow({
      worktreeDirectory,
      getWorkingDirectory: async () => directory,
      createClient: () => fakeClient(Promise.resolve('feature/ask-verification'), undefined, {
        verificationResponses: clients++ === 0 ? [blocked] : [],
        onPrompt: (prompt) => { if (prompt.includes('Test-case specification:\n')) prompts.push(prompt); },
      }),
      onError: (error: Error) => { throw error; },
    });
    cleanup.push(() => workflow.close());
    const run = workflow.start('Add greeting support');
    await waitFor(() => run.recovery.status === 'completed');
    expect(prompts).toHaveLength(2);
    expect(prompts[0]).toContain(userQuestionGuidance);
    expect(prompts[1]).toContain('Verification attempt 1 failed');
    expect(prompts[1]).toContain('never ask the user what Dev Flow should do');
    expect(run.recovery.question).toBeUndefined();
    expect(run.implementation.verification.status).toBe('done');
  });

  test('creates a valid task branch name locally without opening a naming session', async () => {
    const { directory, worktreeDirectory } = await setupRepository();
    let namingPromptCount = 0;
    let clientCreatedAfterWorktree = false;
    let workflow: ReturnType<typeof createTestWorkflow>;
    workflow = createTestWorkflow({
      createClient: () => {
        const run = workflow.list()[0];
        clientCreatedAfterWorktree = Boolean(run.cwd && run.tasks[2].status === 'done');
        return fakeClient(Promise.resolve('unused'), undefined, {
          onPrompt: (prompt) => {
            if (prompt.includes('Generate one short git branch name')) namingPromptCount++;
          },
        });
      },
      worktreeDirectory,
      getWorkingDirectory: async () => directory,
      onError: (error: Error) => { throw error; },
    });
    cleanup.push(() => workflow.close());
    const run = workflow.start('A request');
    await waitFor(() => ['completed', 'failed'].includes(run.recovery.status));

    expect(run.recovery.status).toBe('completed');
    expect(run.branch).toMatch(/^dev-flow\/a-request-[a-f0-9]{12}$/);
    expect(clientCreatedAfterWorktree).toBe(true);
    expect(namingPromptCount).toBe(0);
    expect((await git('git', ['check-ref-format', '--branch', run.branch])).stdout.trim()).toBe(run.branch);
  });

  test('reports Git branch-name validation failures without continuing setup', async () => {
    const { directory, worktreeDirectory } = await setupRepository();
    const workflow = createTestWorkflow({
      createClient: () => fakeClient(Promise.resolve('unused')),
      runGit: async (command: string, args: string[], config: Parameters<typeof git>[2]) => {
        if (args.includes('check-ref-format')) throw new Error('injected ref format failure');
        return git(command, args, config);
      },
      worktreeDirectory,
      getWorkingDirectory: async () => directory,
      onError: (error: Error) => { throw error; },
      now: () => 6000,
    });
    cleanup.push(() => workflow.close());
    const invalid = workflow.start('A request');
    await waitFor(() => invalid.recovery.status === 'failed');
    expect(invalid.tasks[0].output).toContain('injected ref format failure');
    expect(invalid.tasks[0].finishedAt).not.toBeNull();
    expect(invalid.tasks[1].status).toBe('pending');
    expect(invalid.tasks[2].status).toBe('pending');
    expect(invalid.implementation.status).toBe('pending');
  });

  test('does not start implementation when task planning returns an invalid task list', async () => {
    const { directory, worktreeDirectory } = await setupRepository();
    const workflow = createTestWorkflow({
      createClient: () => fakeClient(Promise.resolve('feature/invalid-plan'), undefined, {
        planning: Promise.resolve('{"tasks":[]}'),
      }),
      worktreeDirectory,
      getWorkingDirectory: async () => directory,
      onError: (error: Error) => { throw error; },
    });
    cleanup.push(() => workflow.close());

    const run = workflow.start('Implement the request');
    await waitFor(() => run.recovery.status === 'failed');
    expect(run.planning.output).toContain('invalid task list');
    expect(run.implementation.status).toBe('pending');
    expect(run.integration.every((task: { status: string }) => task.status === 'pending')).toBe(true);
  });

  test('persists a failed step and completed setup steps across workflow restart', async () => {
    const { directory, root, worktreeDirectory } = await setupRepository();
    const options = {
      createClient: () => fakeClient(Promise.resolve('feature/invalid-plan'), undefined, {
        planning: Promise.resolve('{"tasks":[]}'),
      }),
      worktreeDirectory,
      recoveryDirectory: join(root, 'recovery'),
      getWorkingDirectory: async () => directory,
      onError: (error: Error) => { throw error; },
    };
    const workflow = createTestWorkflow(options);
    cleanup.push(() => workflow.close());
    await workflow.ready;
    const run = workflow.start('Implement the request');
    await waitFor(() => run.recovery.status === 'failed');
    await workflow.flush();
    await workflow.close();

    const prompts: string[] = [];
    const restarted = createTestWorkflow({
      ...options,
      createClient: () => fakeClient(Promise.resolve('unused'), undefined, { onPrompt: (prompt) => prompts.push(prompt) }),
    });
    cleanup.push(() => restarted.close());
    await restarted.ready;
    const restored = restarted.list().find((entry) => entry.id === run.id)!;
    expect(restored.recovery).toMatchObject({ status: 'failed', currentStepId: 'planning', lastCompletedStepId: 'branch' });
    expect(restored.recovery.reason).toContain('invalid task list');
    expect(restored.tasks.map((task: { status: string }) => task.status)).toEqual(['done', 'done', 'done']);
    expect(restored.planning.status).toBe('failed');
    expect(restored.implementation.status).toBe('pending');
    await expect(restarted.resume(run.id)).rejects.toMatchObject({ statusCode: 409 });
    await expect(restarted.retry('missing-run')).rejects.toMatchObject({ statusCode: 404 });
    await restarted.retry(run.id);
    await waitFor(() => restored.recovery.status === 'completed');
    expect(prompts.filter((prompt) => prompt.includes('Define an ordered, request-specific list'))).toHaveLength(1);
    expect(prompts.some((prompt) => prompt.includes('Generate one short git branch name'))).toBe(false);
  });

  test('persists an intentional stop after setup when a planning response arrives late', async () => {
    const { directory, root, worktreeDirectory } = await setupRepository();
    let finishPlanning!: (value: string) => void;
    let markPromptStarted!: () => void;
    const planning = new Promise<string>((resolve) => { finishPlanning = resolve; });
    const promptStarted = new Promise<void>((resolve) => { markPromptStarted = resolve; });
    const workflow = createTestWorkflow({
      createClient: () => fakeClient(Promise.resolve('unused'), undefined, {
        planning,
        onPrompt: () => markPromptStarted(),
      }),
      worktreeDirectory,
      recoveryDirectory: join(root, 'recovery'),
      getWorkingDirectory: async () => directory,
      onError: (error: Error) => { throw error; },
    });
    cleanup.push(() => workflow.close());
    await workflow.ready;
    const run = workflow.start('Stop this request');
    await promptStarted;
    await workflow.close();
    expect(run.recovery.status).toBe('stopped');
    expect(run.tasks.map((task: { status: string }) => task.status)).toEqual(['done', 'done', 'done']);
    expect(run.planning.status).toBe('stopped');

    finishPlanning('{"tasks":["Add greeting support"]}');
    await waitFor(() => run.recovery.status === 'stopped' && run.planning.status === 'done');
    await workflow.flush();
    const persisted = (await (await createRecoveryStore(join(root, 'recovery'))).load())[0];
    expect(persisted.recovery).toMatchObject({ status: 'stopped', currentStepId: null, lastCompletedStepId: 'planning' });
    expect(persisted.tasks.map((task: { status: string }) => task.status)).toEqual(['done', 'done', 'done']);
  });

  test('marks persisted in-progress work stopped without resetting completed or pending tasks', async () => {
    const { directory, root, worktreeDirectory } = await setupRepository();
    const makeTask = (id: string, status: string) => ({
      id,
      label: id,
      status,
      output: '',
      startedAt: status === 'pending' ? null : 100,
      finishedAt: status === 'done' ? 200 : null,
    });
    const interrupted = {
      id: 'interrupted-run',
      ownerSessionId: 'previous-session',
      prompt: 'Continue the interrupted request',
      recovery: { status: 'running', currentStepId: 'implementation-2', lastCompletedStepId: 'implementation-1' },
      cwd: null,
      branch: 'feature/interrupted',
      tasks: ['name', 'pull', 'branch'].map((id) => makeTask(id, 'done')),
      planning: { ...makeTask('planning', 'done'), tasks: ['First', 'Second', 'Third'] },
      implementation: {
        ...makeTask('implementation', 'running'),
        tasks: [makeTask('implementation-1', 'done'), makeTask('implementation-2', 'running'), makeTask('implementation-3', 'pending')],
      },
      integration: ['commit', 'merge', 'push', 'create-pr', 'merge-pr', 'pull-main'].map((id) => makeTask(id, 'pending')),
    };
    const recoveryStore = await createRecoveryStore(join(root, 'recovery'));
    await recoveryStore.save(interrupted);
    const options = {
      createClient: () => fakeClient(Promise.resolve('unused')),
      worktreeDirectory,
      recoveryDirectory: join(root, 'recovery'),
      getWorkingDirectory: async () => directory,
      onError: (error: Error) => { throw error; },
    };
    const workflow = createTestWorkflow(options);
    cleanup.push(() => workflow.close());
    await workflow.ready;
    const restored = workflow.list()[0];
    expect(restored.recovery).toMatchObject({ status: 'stopped', currentStepId: 'implementation-2', lastCompletedStepId: 'implementation-1' });
    expect(restored.tasks.map((task: { status: string }) => task.status)).toEqual(['done', 'done', 'done']);
    expect(restored.planning.status).toBe('done');
    expect(restored.implementation.status).toBe('stopped');
    expect(restored.implementation.tasks.map((task: { status: string }) => task.status)).toEqual(['done', 'stopped', 'pending']);
    await expect(workflow.retry(restored.id)).rejects.toMatchObject({ statusCode: 409 });
    expect(restored.implementation.tasks.map((task: { status: string }) => task.status)).toEqual(['done', 'stopped', 'pending']);

    await workflow.close();
    const restarted = createTestWorkflow(options);
    cleanup.push(() => restarted.close());
    await restarted.ready;
    expect(restarted.list()[0].implementation.tasks.map((task: { status: string }) => task.status)).toEqual(['done', 'stopped', 'pending']);
  });

  test('retries a failed step without requesting user direction', async () => {
    const { directory, root, worktreeDirectory } = await setupRepository();
    let clientCount = 0;
    let finishPlanning!: (value: string) => void;
    let markRetryPlanningStarted!: () => void;
    const retryPlanning = new Promise<string>((resolve) => { finishPlanning = resolve; });
    const retryPromptStarted = new Promise<void>((resolve) => { markRetryPlanningStarted = resolve; });
    const prompts: string[] = [];
    const workflow = createTestWorkflow({
      createClient: () => {
        const attempt = clientCount++;
        return attempt === 0
          ? fakeClient(Promise.resolve('feature/retry-planning'), undefined, {
            planning: Promise.resolve('{"tasks":[]}'),
            onPrompt: (prompt) => prompts.push(prompt),
          })
          : attempt === 1
            ? fakeClient(Promise.resolve('unused'), undefined, {
              planning: retryPlanning,
              onPrompt: (prompt, session) => {
                prompts.push(prompt);
                if (session === 1) markRetryPlanningStarted();
              },
            })
            : fakeClient(Promise.resolve('unused'), undefined, {
              onPrompt: (prompt) => prompts.push(prompt),
            });
      },
      worktreeDirectory,
      recoveryDirectory: join(root, 'recovery'),
      getWorkingDirectory: async () => directory,
      onError: (error: Error) => { throw error; },
    });
    cleanup.push(() => workflow.close());
    await workflow.ready;
    const run = workflow.start('Retry task planning');
    await waitFor(() => run.recovery.status === 'failed');

    const retry = workflow.retry(run.id);
    await retryPromptStarted;
    await workflow.close();
    finishPlanning('{"tasks":["Implement retry support"]}');
    await retry;
    await waitFor(() => run.recovery.status === 'stopped' && run.planning.status === 'done');
    await workflow.flush();
    await workflow.close();
    expect(run.tasks.map((task: { status: string }) => task.status)).toEqual(['done', 'done', 'done']);

    const restarted = createTestWorkflow({
      createClient: () => fakeClient(Promise.resolve('unused'), undefined, {
        onPrompt: (prompt) => prompts.push(prompt),
      }),
      worktreeDirectory,
      recoveryDirectory: join(root, 'recovery'),
      getWorkingDirectory: async () => directory,
      onError: (error: Error) => { throw error; },
    });
    cleanup.push(() => restarted.close());
    await restarted.ready;
    await expect(restarted.retry(run.id)).rejects.toMatchObject({ statusCode: 409 });
    const resumed = await restarted.resume(run.id);
    await waitFor(() => resumed.recovery.status === 'completed');
    expect(resumed.tasks.map((task: { status: string }) => task.status)).toEqual(['done', 'done', 'done']);
    expect(resumed.planning.status).toBe('done');
    expect(prompts.some((prompt) => prompt.includes('Generate one short git branch name'))).toBe(false);
    expect(prompts.filter((prompt) => prompt.includes('Define an ordered, request-specific list')).length).toBe(2);
    await expect(restarted.retry(run.id)).rejects.toMatchObject({ statusCode: 409 });
  });

  test('resumes a stopped implementation after completed tasks without rerunning them', async () => {
    const { directory, root, worktreeDirectory } = await setupRepository();
    let finishFirstTask!: (value: string) => void;
    let markFirstTaskStarted!: () => void;
    const firstImplementation = new Promise<string>((resolve) => { finishFirstTask = resolve; });
    const firstTaskStarted = new Promise<void>((resolve) => { markFirstTaskStarted = resolve; });
    let clientCount = 0;
    const prompts: string[] = [];
    const options = {
      createClient: () => {
        const attempt = clientCount++;
        return attempt === 0
          ? fakeClient(Promise.resolve('feature/resume-tasks'), firstImplementation, {
            planning: Promise.resolve('{"tasks":["First implementation step","Second implementation step"]}'),
            onPrompt: (prompt) => {
              prompts.push(prompt);
              if (prompt.includes('Current task:\n1.')) markFirstTaskStarted();
            },
          })
          : fakeClient(Promise.resolve('unused'), undefined, {
            onPrompt: (prompt) => prompts.push(prompt),
          });
      },
      worktreeDirectory,
      recoveryDirectory: join(root, 'recovery'),
      getWorkingDirectory: async () => directory,
      onError: (error: Error) => { throw error; },
    };
    const workflow = createTestWorkflow(options);
    cleanup.push(() => workflow.close());
    await workflow.ready;
    const run = workflow.start('Resume implementation');
    await firstTaskStarted;
    await workflow.close();
    expect(run.implementation.tasks[0].status).toBe('stopped');

    finishFirstTask('{"status":"completed","summary":"First complete","commitMessage":"feat: resume implementation"}');
    await waitFor(() => run.recovery.status === 'stopped' && run.implementation.tasks[0].status === 'done');
    await workflow.flush();
    await workflow.close();

    const restarted = createTestWorkflow(options);
    cleanup.push(() => restarted.close());
    await restarted.ready;
    const resumed = await restarted.resume(run.id);
    expect(resumed.id).toBe(run.id);
    await waitFor(() => resumed.recovery.status === 'completed');
    expect(resumed.implementation.tasks.map((task: { status: string }) => task.status)).toEqual(['done', 'done']);
    expect(resumed.tasks.map((task: { status: string }) => task.status)).toEqual(['done', 'done', 'done']);
    expect(prompts.filter((prompt) => prompt.includes('Current task:\n1.')).length).toBe(1);
    expect(prompts.filter((prompt) => prompt.includes('Current task:\n2.')).length).toBe(1);
  });

  test('asks the implementation agent to resolve a blocked implementation without user input', async () => {
    const { directory, worktreeDirectory } = await setupRepository();
    const prompts: string[] = [];
    const blocked = JSON.stringify({
      status: 'blocked', summary: 'The format is unspecified', question: 'Which format should be used?', commitMessage: '',
    });
    const completed = JSON.stringify({
      status: 'completed', summary: 'Implemented the request using the existing project format.', question: '',
      options: [], commitMessage: 'feat: add greeting',
    });
    const workflow = createTestWorkflow({
      createClient: () => fakeClient(Promise.resolve('feature/blocked'), undefined, {
        implementationResponses: [blocked, completed],
        onConflict: async (directory) => writeFile(join(directory, 'hello.txt'), 'hello\n'),
        onPrompt: (prompt) => prompts.push(prompt),
      }),
      worktreeDirectory,
      getWorkingDirectory: async () => directory,
      onError: (error: Error) => { throw error; },
    });
    cleanup.push(() => workflow.close());
    const run = workflow.start('Implement the request');
    expect(run.implementation.status).toBe('pending');
    await waitFor(() => run.recovery.status === 'completed');
    const resolutionPrompt = prompts.find((prompt) => prompt.includes('The previous attempt did not complete this task'));
    expect(resolutionPrompt).toContain('The format is unspecified');
    expect(resolutionPrompt).toContain('Do not ask the user what Dev Flow should do');
    expect(run.recovery.question).toBeUndefined();
    expect(run.integration.every((task: { status: string }) => task.status === 'done')).toBe(true);
  });

  test('automatically resolves a blocked queued flow before completing it', async () => {
    const { directory, worktreeDirectory, root } = await setupRepository();
    const prompts: string[] = [];
    const workflow = createTestWorkflow({
      worktreeDirectory,
      recoveryDirectory: join(root, 'recovery'),
      getWorkingDirectory: async () => directory,
      createClient: () => {
        return fakeClient(Promise.resolve('feature/blocked-interrupt'), undefined, {
          planning: Promise.resolve('{"tasks":["First task","Second task"]}'),
          implementationResponses: [
            JSON.stringify({ status: 'blocked', summary: 'Missing requirement', question: 'Which format?', commitMessage: '' }),
          ],
          onConflict: async (directory) => writeFile(join(directory, 'hello.txt'), 'hello\n'),
          onPrompt: (prompt) => prompts.push(prompt),
        });
      },
      onError: (error: Error) => { throw error; },
    });
    cleanup.push(() => workflow.close());
    workflow.enqueue('Implement the request');
    await waitFor(() => workflow.listQueue()[0].status === 'done');
    const run = workflow.list()[0];
    const persisted = (await workflow.listPersisted())[0];
    expect(run.recovery).toMatchObject({ status: 'completed' });
    expect(run.recovery.question).toBeUndefined();
    expect(persisted.recovery).toMatchObject({ status: 'completed' });
    expect(prompts.some((prompt) => prompt.includes('Do not ask the user what Dev Flow should do'))).toBe(true);
  });

  test('continues the queue after the implementation agent resolves an ambiguity', async () => {
    const { directory, worktreeDirectory } = await setupRepository();
    let clients = 0;
    const prompts: string[] = [];
    const workflow = createTestWorkflow({
      worktreeDirectory,
      getWorkingDirectory: async () => directory,
      createClient: () => {
        const attempt = clients++;
        return fakeClient(Promise.resolve(attempt === 0 ? 'feature/ask' : 'feature/next'), undefined, {
          ...(attempt === 0 ? { implementationResponses: [JSON.stringify({
            status: 'blocked', summary: 'The format is unspecified', question: 'Which format should be used?', commitMessage: '',
          })] } : {}),
          onConflict: async (directory) => writeFile(join(directory, 'hello.txt'), 'hello\n'),
          onPrompt: (prompt) => prompts.push(prompt),
        });
      },
      onError: (error: Error) => { throw error; },
    });
    cleanup.push(() => workflow.close());
    workflow.enqueue('Implement the first request');
    workflow.enqueue('Implement the second request');
    await waitFor(() => workflow.listQueue().every((item) => item.status === 'done'));
    const firstRun = workflow.list().find((entry) => entry.prompt === 'Implement the first request')!;
    expect(firstRun.recovery.status).toBe('completed');
    expect(firstRun.recovery.question).toBeUndefined();
    expect(prompts.some((prompt) => prompt.includes('The previous attempt did not complete this task'))).toBe(true);
  });

  test('rejects a dirty checkout without creating a branch', async () => {
    const { directory, worktreeDirectory } = await setupRepository();
    await writeFile(join(directory, 'personal.txt'), 'existing work');
    let clients = 0;
    const workflow = createTestWorkflow({
      worktreeDirectory,
      createClient: () => { clients++; return fakeClient(Promise.resolve('feature/dirty')); },
      getWorkingDirectory: async () => directory,
      onError: (error: Error) => { throw error; },
    });
    cleanup.push(() => workflow.close());
    const run = workflow.start('Implement a change');
    await waitFor(() => run.recovery.status === 'failed');
    expect(run.tasks[0].output).toContain('checkout must be clean');
    expect(clients).toBe(0);
    expect(await readFile(join(directory, 'personal.txt'), 'utf8')).toBe('existing work');
  });

  test('creates the worktree from the latest origin default branch', async () => {
    const { directory, remote, root, worktreeDirectory } = await setupRepository();
    const contributor = join(root, 'contributor');
    await git('git', ['clone', remote, contributor]);
    await git('git', ['config', 'user.name', 'Test'], { cwd: contributor });
    await git('git', ['config', 'user.email', 'test@example.com'], { cwd: contributor });
    await writeFile(join(contributor, 'default.txt'), 'latest default\n');
    await git('git', ['add', 'default.txt'], { cwd: contributor });
    await git('git', ['commit', '-m', 'Default branch update'], { cwd: contributor });
    await git('git', ['push', 'origin', 'main'], { cwd: contributor });
    const workflow = createTestWorkflow({
      worktreeDirectory,
      createClient: () => fakeClient(Promise.resolve('feature/latest-default')),
      getWorkingDirectory: async () => directory,
      onError: (error: Error) => { throw error; },
    });
    cleanup.push(() => workflow.close());
    const run = workflow.start('Create a greeting');
    await waitFor(() => run.integration[5].status === 'done' || run.integration.some((task: { status: string }) => task.status === 'failed'));
    expect(run.tasks[1].status).toBe('done');
    expect(await readFile(join(run.cwd, 'default.txt'), 'utf8')).toBe('latest default\n');
    expect(run.integration[5].status).toBe('done');
  });

  test('merges the origin default branch even when it is named master', async () => {
    const { directory, remote, worktreeDirectory } = await setupRepository();
    await git('git', ['branch', 'master'], { cwd: directory });
    await git('git', ['push', 'origin', 'master'], { cwd: directory });
    await git('git', ['--git-dir', remote, 'symbolic-ref', 'HEAD', 'refs/heads/master']);
    await git('git', ['checkout', 'master'], { cwd: directory });
    const workflow = createTestWorkflow({
      worktreeDirectory,
      createClient: () => fakeClient(Promise.resolve('feature/master-base')),
      getWorkingDirectory: async () => directory,
      onError: (error: Error) => { throw error; },
    });
    cleanup.push(() => workflow.close());
    const run = workflow.start('Create a greeting');
    await waitFor(() => run.integration[5].status === 'done' || run.integration.some((task: { status: string }) => task.status === 'failed'));
    expect(run.integration.map((task: { status: string }) => task.status)).toEqual(['done', 'done', 'done', 'done', 'done', 'done']);
    expect(run.integration[1].output).toContain('refs/remotes/origin/master');
  });

  test('does not merge a pull request when its checks fail', async () => {
    const { directory, worktreeDirectory } = await setupRepository();
    const ghCalls: string[][] = [];
    const runGh = async (_command: string, args: string[]) => {
      ghCalls.push(args);
      if (args[1] === 'create') return { stdout: 'https://github.com/test/repo/pull/42\n', stderr: '' };
      if (args[1] === 'checks') throw new Error('checks failed');
      return { stdout: '', stderr: '' };
    };
    const workflow = createTestWorkflow({
      worktreeDirectory,
      createClient: () => fakeClient(Promise.resolve('feature/check-failure')),
      getWorkingDirectory: async () => directory,
      runGh,
      onError: (error: Error) => { throw error; },
    });
    cleanup.push(() => workflow.close());
    const run = workflow.start('Create a greeting');
    await waitFor(() => run.recovery.status === 'failed');
    expect(run.integration.map((task: { status: string }) => task.status))
      .toEqual(['done', 'done', 'done', 'done', 'failed', 'pending']);
    expect(ghCalls.map((args) => args.slice(0, 2))).toEqual([['pr', 'create'], ['pr', 'checks']]);
    expect(run.integration[4].output).toContain('checks failed');
  });

  test('pulls the latest main after merging a pull request without checks', async () => {
    const { directory, remote, worktreeDirectory } = await setupRepository();
    const ghCalls: string[][] = [];
    const runGh = async (_command: string, args: string[], options: { cwd: string }) => {
      ghCalls.push(args);
      if (args[1] === 'create') return { stdout: 'https://github.com/test/repo/pull/42\n', stderr: '' };
      if (args[1] === 'checks') throw new Error("no checks reported on the 'feature/no-checks' branch");
      if (args[1] === 'merge') {
        const head = (await git('git', ['rev-parse', 'HEAD'], { cwd: options.cwd })).stdout.trim();
        await git('git', ['--git-dir', remote, 'update-ref', 'refs/heads/main', head]);
      }
      return { stdout: '', stderr: '' };
    };
    const workflow = createTestWorkflow({
      worktreeDirectory,
      createClient: () => fakeClient(Promise.resolve('feature/no-checks')),
      getWorkingDirectory: async () => directory,
      runGh,
      onError: (error: Error) => { throw error; },
    });
    cleanup.push(() => workflow.close());
    const run = workflow.start('Create a greeting');
    await waitFor(() => run.integration[5].status === 'done' || run.integration.some((task: { status: string }) => task.status === 'failed'));
    expect(run.integration.map((task: { status: string }) => task.status))
      .toEqual(['done', 'done', 'done', 'done', 'done', 'done']);
    expect(ghCalls.map((args) => args.slice(0, 2))).toEqual([['pr', 'create'], ['pr', 'checks'], ['pr', 'merge']]);
    expect(run.integration[5].output).toContain('git pull --ff-only origin main');
    expect(await readFile(join(directory, 'hello.txt'), 'utf8')).toBe('hello\n');
  });

  test('C1: continues when a conflict is resolved in the working tree without confirmation', async () => {
    const { directory, remote, root, worktreeDirectory } = await setupRepository();
    const contributor = join(root, 'contributor');
    await git('git', ['clone', remote, contributor]);
    await git('git', ['config', 'user.name', 'Test'], { cwd: contributor });
    await git('git', ['config', 'user.email', 'test@example.com'], { cwd: contributor });
    let finishImplementation!: (value: string) => void;
    const implementation = new Promise<string>((resolve) => { finishImplementation = resolve; });
    let markConflictAgentStarted!: () => void;
    const conflictAgentStarted = new Promise<void>((resolve) => { markConflictAgentStarted = resolve; });
    let allowConflictAgentToReturn!: () => void;
    const conflictAgentGate = new Promise<void>((resolve) => { allowConflictAgentToReturn = resolve; });
    let unresolvedFiles = '';
    let conflictAttempts = 0;
    const conflictPrompts: string[] = [];
    const workflow = createTestWorkflow({
      worktreeDirectory,
      createClient: () => fakeClient(Promise.resolve('feature/pre-resolved'), implementation, {
        onPrompt: (prompt) => conflictPrompts.push(prompt),
        conflictResponses: [JSON.stringify({
          status: 'blocked', summary: 'The conflict may be resolved.', question: 'Should I continue?', commitMessage: '',
        })],
        onImplement: (worktree) => writeFile(join(worktree, 'shared.txt'), 'ours\n'),
        onConflict: async (worktree) => {
          conflictAttempts++;
          unresolvedFiles = (await git('git', ['diff', '--name-only', '--diff-filter=U'], { cwd: worktree })).stdout;
          markConflictAgentStarted();
          await conflictAgentGate;
        },
      }),
      getWorkingDirectory: async () => directory,
      onError: (error: Error) => { throw error; },
    });
    cleanup.push(() => workflow.close());

    const run = workflow.start('Change shared file');
    await waitFor(() => run.implementation.status === 'running');
    await writeFile(join(contributor, 'shared.txt'), 'theirs\n');
    await git('git', ['add', 'shared.txt'], { cwd: contributor });
    await git('git', ['commit', '-m', 'Remote change'], { cwd: contributor });
    await git('git', ['push', 'origin', 'main'], { cwd: contributor });
    finishImplementation('{"status":"completed","summary":"Done","commitMessage":"feat: change shared file"}');
    await conflictAgentStarted;

    expect(unresolvedFiles).toContain('shared.txt');
    await writeFile(join(run.cwd, 'shared.txt'), 'resolved externally\n');
    allowConflictAgentToReturn();
    await waitFor(() => run.recovery.status === 'completed' || run.recovery.status === 'failed');

    expect(run.integration.map((task: { status: string }) => task.status))
      .toEqual(['done', 'done', 'done', 'done', 'done', 'done']);
    expect(run.recovery.status).toBe('completed');
    expect(run.recovery.question).toBeUndefined();
    expect(conflictAttempts).toBe(2);
    expect(conflictPrompts.at(-1)).toContain('never ask the user to confirm that conflicts are resolved');
    expect((await git('git', ['--git-dir', remote, 'show', `refs/heads/${run.branch}:shared.txt`])).stdout)
      .toBe('resolved externally\n');
  });

  test('C2: resolves a conflict the agent can safely handle', async () => {
    const { directory, remote, root, worktreeDirectory } = await setupRepository();
    const contributor = join(root, 'contributor');
    await git('git', ['clone', remote, contributor]);
    await git('git', ['config', 'user.name', 'Test'], { cwd: contributor });
    await git('git', ['config', 'user.email', 'test@example.com'], { cwd: contributor });
    let finishImplementation!: (value: string) => void;
    const implementation = new Promise<string>((resolve) => { finishImplementation = resolve; });
    let resolveConflict!: () => void;
    const conflictGate = new Promise<void>((resolve) => { resolveConflict = resolve; });
    let conflictsRequested = 0;
    const conflictPrompts: string[] = [];
    const workflow = createTestWorkflow({
      worktreeDirectory,
      createClient: () => fakeClient(Promise.resolve('feature/conflict'), implementation, {
        onPrompt: (prompt) => conflictPrompts.push(prompt),
        conflictResponses: [
          JSON.stringify({ status: 'completed', summary: 'Still resolving', question: '', commitMessage: '' }),
          JSON.stringify({ status: 'blocked', summary: 'The conflict is resolved in the working tree.', question: 'Is the conflict resolved?', commitMessage: '' }),
        ],
        onImplement: (worktree) => writeFile(join(worktree, 'shared.txt'), 'ours\n'),
        onConflict: async (worktree) => {
          conflictsRequested++;
          await conflictGate;
          if (conflictsRequested > 1) await writeFile(join(worktree, 'shared.txt'), 'resolved\n');
        },
      }),
      getWorkingDirectory: async () => directory,
      getProjectInstructions: async () => ({ setup: '', planning: '', implementation: '', integration: 'Preserve the remote release notes.' }),
      onError: (error: Error) => { throw error; },
    });
    cleanup.push(() => workflow.close());
    const run = workflow.start('Change shared file');
    await waitFor(() => run.implementation.status === 'running');
    await writeFile(join(contributor, 'shared.txt'), 'theirs\n');
    await git('git', ['add', 'shared.txt'], { cwd: contributor });
    await git('git', ['commit', '-m', 'Remote change'], { cwd: contributor });
    await git('git', ['push', 'origin', 'main'], { cwd: contributor });
    finishImplementation('{"status":"completed","summary":"Done","commitMessage":"feat: change shared file"}');
    await waitFor(() => conflictsRequested === 1 || run.integration[1].status === 'failed');
    expect(conflictsRequested).toBe(1);
    expect(conflictPrompts.at(-1)).toContain('Preserve the remote release notes.');
    expect(run.implementation.status).toBe('running');
    expect(run.integration[1].status).toBe('running');
    expect(run.integration[2].status).toBe('pending');
    resolveConflict();
    await waitFor(() => run.recovery.status === 'completed' || run.recovery.status === 'failed');
    expect(conflictsRequested).toBe(3);
    expect(run.integration.map((task: { status: string }) => task.status)).toEqual(['done', 'done', 'done', 'done', 'done', 'done']);
    expect(conflictPrompts.at(-1)).toContain('The previous conflict-resolution attempt did not resolve the conflicts');
    expect(conflictPrompts.at(-1)).toContain('never ask the user to confirm that conflicts are resolved');
    expect(run.recovery.status).toBe('completed');
    expect(run.recovery.question).toBeUndefined();
    expect((await git('git', ['--git-dir', remote, 'show', `refs/heads/${run.branch}:shared.txt`])).stdout).toBe('resolved\n');
    expect((await git('git', ['log', '-1', '--format=%B'], { cwd: run.cwd })).stdout)
      .toContain('Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>');
  });

  test('C3: explains and blocks conflicts that need an unresolved decision', async () => {
    const { directory, remote, root, worktreeDirectory } = await setupRepository();
    const contributor = join(root, 'contributor');
    await git('git', ['clone', remote, contributor]);
    await git('git', ['config', 'user.name', 'Test'], { cwd: contributor });
    await git('git', ['config', 'user.email', 'test@example.com'], { cwd: contributor });
    let finishImplementation!: (value: string) => void;
    const implementation = new Promise<string>((resolve) => { finishImplementation = resolve; });
    let conflictAttempts = 0;
    const conflictQuestion = 'Which side should take precedence?';
    const prompts: string[] = [];
    const workflow = createTestWorkflow({
      worktreeDirectory,
      createClient: () => fakeClient(Promise.resolve('feature/unresolved'), implementation, {
        onPrompt: (prompt) => prompts.push(prompt),
        conflictResponses: [JSON.stringify({
          status: 'blocked', summary: 'Conflict markers remain.', question: conflictQuestion, options: ['Ours', 'other'], commitMessage: '',
        })],
        onImplement: (worktree) => writeFile(join(worktree, 'shared.txt'), 'ours\n'),
        onConflict: async () => { conflictAttempts++; },
      }),
      getWorkingDirectory: async () => directory,
      onError: (error: Error) => { throw error; },
    });
    cleanup.push(() => workflow.close());

    const run = workflow.start('Change shared file');
    await waitFor(() => run.implementation.status === 'running');
    await writeFile(join(contributor, 'shared.txt'), 'theirs\n');
    await git('git', ['add', 'shared.txt'], { cwd: contributor });
    await git('git', ['commit', '-m', 'Remote change'], { cwd: contributor });
    await git('git', ['push', 'origin', 'main'], { cwd: contributor });
    finishImplementation('{"status":"completed","summary":"Done","commitMessage":"feat: change shared file"}');
    await waitFor(() => ['failed', 'done', 'waiting'].includes(run.integration[1].status));

    expect(run.integration.map((task: { status: string }) => task.status))
      .toEqual(['done', 'failed', 'pending', 'pending', 'pending', 'pending']);
    expect(run.recovery.status).toBe('failed');
    expect(prompts.find((prompt) => prompt.includes('Resolve the merge conflicts'))).toContain(userQuestionGuidance);
    expect(run.recovery.question).toBeUndefined();
    expect(run.recovery.options).toBeUndefined();
    expect(conflictAttempts).toBe(3);
    await expect(git('git', ['--git-dir', remote, 'rev-parse', '--verify', `refs/heads/${run.branch}`]))
      .rejects.toThrow();
  });

  test('does not request conflict resolution for a conflict-free merge', async () => {
    const { directory, worktreeDirectory } = await setupRepository();
    let conflictAttempts = 0;
    const conflictPrompts: string[] = [];
    const workflow = createTestWorkflow({
      worktreeDirectory,
      createClient: () => fakeClient(Promise.resolve('feature/no-conflict'), undefined, {
        onPrompt: (prompt) => conflictPrompts.push(prompt),
        onConflict: async () => { conflictAttempts++; },
      }),
      getWorkingDirectory: async () => directory,
      onError: (error: Error) => { throw error; },
    });
    cleanup.push(() => workflow.close());

    const run = workflow.start('Create a greeting');
    await waitFor(() => run.recovery.status === 'completed' || run.recovery.status === 'failed');

    expect(run.integration.map((task: { status: string }) => task.status))
      .toEqual(['done', 'done', 'done', 'done', 'done', 'done']);
    expect(run.recovery.status).toBe('completed');
    expect(conflictAttempts).toBe(0);
    expect(conflictPrompts.some((prompt) => prompt.includes('Resolve the merge conflicts'))).toBe(false);
  });

  test('continues an integration step without repeating completed integration work', async () => {
    const { directory, worktreeDirectory } = await setupRepository();
    let pushAttempts = 0;
    let commits = 0;
    let merges = 0;
    const workflow = createTestWorkflow({
      worktreeDirectory,
      recoveryDirectory: join(worktreeDirectory, '..', 'recovery'),
      createClient: () => fakeClient(Promise.resolve('feature/retry-push')),
      getWorkingDirectory: async () => directory,
      runGit: async (command: string, args: string[], options: any) => {
        if (args[0] === 'commit') commits++;
        if (args[0] === 'merge') merges++;
        if (args[0] === 'push' && ++pushAttempts === 1) throw new Error('temporary push failure');
        return git(command, args, options);
      },
      onError: (error: Error) => { throw error; },
    });
    cleanup.push(() => workflow.close());
    const run = workflow.start('Retry integration');
    await waitFor(() => run.recovery.status === 'failed');
    expect(run.integration.map((task: { status: string }) => task.status)).toEqual(['done', 'done', 'failed', 'pending', 'pending', 'pending']);
    expect(run.recovery.question).toBeUndefined();

    await workflow.retry(run.id);
    await waitFor(() => run.recovery.status === 'completed');
    expect(run.integration.map((task: { status: string }) => task.status)).toEqual(['done', 'done', 'done', 'done', 'done', 'done']);
    expect(pushAttempts).toBe(2);
    expect(commits).toBe(1);
    expect(merges).toBe(1);
  });

  test('does not push when the push command fails', async () => {
    const { directory, remote, worktreeDirectory } = await setupRepository();
    const workflow = createTestWorkflow({
      worktreeDirectory,
      createClient: () => fakeClient(Promise.resolve('feature/push-fails')),
      getWorkingDirectory: async () => directory,
      runGit: async (command: string, args: string[], options: any) => {
        if (args[0] === 'push') throw new Error('push denied');
        return git(command, args, options);
      },
      onError: (error: Error) => { throw error; },
    });
    cleanup.push(() => workflow.close());
    const run = workflow.start('Create a greeting');
    await waitFor(() => run.recovery.status === 'failed');
    expect(run.integration.map((task: { status: string }) => task.status)).toEqual(['done', 'done', 'failed', 'pending', 'pending', 'pending']);
    expect(run.recovery.question).toBeUndefined();
    expect(run.integration[2].output).toContain('push denied');
    await expect(git('git', ['--git-dir', remote, 'rev-parse', '--verify', `refs/heads/${run.branch}`])).rejects.toThrow();
  });

  test('leaves push pending when conflict resolution fails', async () => {
    const calls: string[] = [];
    let committed = false;
    const run = {
      cwd: '/repo',
      branch: 'feature/test',
      integration: [
        { status: 'pending', output: '' },
        { status: 'pending', output: '' },
        { status: 'pending', output: '' },
      ],
    };
    await integrate({
      run,
      git: async (cwd: string, args: string[]) => {
        calls.push(args.join(' '));
        if (args[0] === 'branch') return cwd === '/base' ? 'main\n' : 'feature/test\n';
        if (args[0] === 'rev-parse') return 'head\n';
        if (args[0] === 'commit') committed = true;
        if (args[0] === 'status') return committed ? '' : '?? file\0';
        if (args[0] === 'ls-remote') return 'ref: refs/heads/main\tHEAD\n';
        if (args[0] === 'merge') throw new Error('conflict');
        if (args.includes('--diff-filter=U')) return 'shared.txt\0';
        return '';
      },
      initialHead: 'head',
      sourceDirectory: '/base',
      commitMessage: 'feat: test',
      resolveConflicts: async () => { throw new Error('cannot resolve'); },
      now: () => 1,
      isClosed: () => false,
    });
    expect(run.integration.map((task) => task.status)).toEqual(['done', 'failed', 'pending']);
    expect(run.integration[1].output).toContain('cannot resolve');
    expect(calls.some((call) => call.startsWith('push '))).toBe(false);
  });


  test('opens project instruction Markdown files through same-origin requests', async () => {
    const value = { setup: '', planning: '', implementation: '', integration: '' };
    const opened: string[] = [];
    const workflow = {
      instructions: async () => value,
      openInstruction: async (step: string) => {
        opened.push(step);
        return { step, relativePath: '.github/agent-instructions/dev-flow-' + step + '.md', existed: false };
      },
      context: async () => '/repo',
    };
    const server = createServer(async () => [], 'session-a', workflow);
    cleanup.push(() => server.close());
    const url = await server.open();
    expect(await (await fetch(url + 'instructions')).json()).toEqual({ instructions: value, cwd: '/repo' });
    const open = (origin: string, body: unknown) => fetch(url + 'instructions/open', {
      method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    expect((await open('https://untrusted.example', { step: 'setup' })).status).toBe(403);
    expect(opened).toEqual([]);
    expect((await open(new URL(url).origin, { step: 'not-a-step' })).status).toBe(400);
    expect(opened).toEqual([]);
    const planningResponse = await open(new URL(url).origin, { step: 'planning' });
    expect(planningResponse.status).toBe(200);
    expect((await planningResponse.json()).relativePath).toBe('.github/agent-instructions/dev-flow-planning.md');
    const response = await open(new URL(url).origin, { step: 'implementation' });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      step: 'implementation',
      relativePath: '.github/agent-instructions/dev-flow-implementation.md',
      existed: false,
      cwd: '/repo',
    });
    expect(opened).toEqual(['planning', 'implementation']);
  });

  test('accepts multiple same-origin queue submissions and lists queue state', async () => {
    const items: Array<{ id: string; prompt: string; status: string; runId: string | null }> = [];
    const workflow = {
      enqueue(prompt: string) {
        const item = { id: `queue-${items.length + 1}`, prompt, status: 'pending', runId: null };
        items.push(item);
        return item;
      },
      listQueue() { return items; },
      moveQueuedTask(id: string, direction: string) {
        const index = items.findIndex((item) => item.id === id);
        const neighborIndex = index + (direction === 'up' ? -1 : 1);
        const neighbor = items[neighborIndex];
        if (index < 0 || !neighbor) return items[index];
        [items[index], items[neighborIndex]] = [neighbor, items[index]];
        return items.find((item) => item.id === id);
      },
      removeQueuedTask(id: string) {
        const index = items.findIndex((item) => item.id === id);
        return index < 0 ? undefined : items.splice(index, 1)[0];
      },
    };
    const server = createServer(async () => [], 'session-a', workflow);
    cleanup.push(() => server.close());
    const url = await server.open();
    const submit = (prompt: string, origin: string) => fetch(`${url}queue`, {
      method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt }),
    });

    expect(await (await fetch(`${url}queue`)).json()).toEqual([]);
    expect((await submit('Rejected prompt', 'https://untrusted.example')).status).toBe(403);
    expect((await submit('First prompt', new URL(url).origin)).status).toBe(202);
    expect((await submit('Second prompt', new URL(url).origin)).status).toBe(202);
    expect(await (await fetch(`${url}queue`)).json()).toEqual(items);
    expect(items.map((item) => item.prompt)).toEqual(['First prompt', 'Second prompt']);
    const move = (id: string, direction: string, origin = new URL(url).origin) => fetch(`${url}queue/${id}/move`, {
      method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ direction }),
    });
    expect((await move('queue-2', 'up', 'https://untrusted.example')).status).toBe(403);
    expect((await move('queue-2', 'up')).status).toBe(200);
    expect(items.map((item) => item.prompt)).toEqual(['Second prompt', 'First prompt']);
    expect((await move('queue-2', 'down')).status).toBe(200);
    expect(items.map((item) => item.prompt)).toEqual(['First prompt', 'Second prompt']);
    expect((await move('queue-2', 'up')).status).toBe(200);
    const remove = await fetch(`${url}queue/queue-1`, {
      method: 'DELETE',
      headers: { Origin: new URL(url).origin, 'Content-Type': 'application/json' },
    });
    expect(remove.status).toBe(200);
    expect(await remove.json()).toMatchObject({ id: 'queue-1' });
    expect(items.map((item) => item.prompt)).toEqual(['Second prompt']);
  });

  test('accepts same-origin JSON prompts and rejects cross-origin requests', async () => {
    const prompts: string[] = [];
    const workflow = {
      start(prompt: string) { prompts.push(prompt); return { id: 'run' }; },
      list() { return [{ id: 'run' }]; },
      listPersisted: async () => [{ id: 'run' }],
      context: async () => '/repo',
    };
    const server = createServer(async () => [], 'session-a', workflow);
    cleanup.push(() => server.close());
    const url = await server.open();
    const submit = (origin: string) => fetch(`${url}runs`, {
      method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: 'Build something' }),
    });
    expect((await submit('https://untrusted.example')).status).toBe(403);
    expect(prompts).toEqual([]);
    expect((await submit(new URL(url).origin)).status).toBe(202);
    expect(prompts).toEqual(['Build something']);
    expect(await (await fetch(`${url}runs`)).json()).toEqual({ runs: [{ id: 'run' }], cwd: '/repo' });
  });

});
