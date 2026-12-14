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
import { createWorkflow } from './workflow.mjs';
import { createQueueTool } from './queue-tool.mjs';
import { integrate } from './integration-agent.mjs';
import { createProjectInstructions } from './project-instructions.mjs';
import { testWriterAgent, testWriterResponseSchema } from './test-writer-agent.mjs';
import { testCaseAgent, testCaseResponseSchema } from './test-case-agent.mjs';
import { implementationAgent } from './implementation-agent.mjs';
import { taskPlanningAgent } from './task-planning-agent.mjs';
import { updateDevFlow } from './update.mjs';

const git = promisify(execFile);

const cleanup: Array<() => Promise<void>> = [];
const successfulGh = async (_command: string, args: string[]) => ({
  stdout: args[1] === 'create' ? 'https://github.com/test/repo/pull/1\n' : '',
  stderr: '',
});
const createTestWorkflow = (options: Parameters<typeof createWorkflow>[0]) => createWorkflow({ ...options, runGh: options.runGh || successfulGh });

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

function completedSession(id: string) {
  return {
    id,
    ownerSessionId: 'session-a',
    recovery: { status: 'completed', currentStepId: null, lastCompletedStepId: 'integration' },
    testCase: { id: 'test-cases', label: 'Define behavior-focused test cases', status: 'done', output: '', startedAt: null, finishedAt: null, specification: null },
    testWriter: { id: 'test-writer', label: 'Implement and run tests', status: 'done', output: '', startedAt: null, finishedAt: null },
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
  return { url: await server.open(), workflow };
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
    'setupStatus', 'planStatus', 'testCaseState', 'implStatus', 'testWriterState',
    `return ({${completedLinksSource}});`,
  ) as (...statuses: string[]) => Record<string, boolean>;
  return getCompletedLinks(status, status, status, status, status);
}

function flowLinkAttributes(page: string, id: string) {
  const attributes = page.match(new RegExp('<path\\s+id="' + id + '"([^>]*)>'))?.[1];
  if (!attributes) throw new Error('Flow link ' + id + ' was not found');
  return {
    classes: attributes.match(/\bclass="([^"]*)"/)?.[1]?.split(/\s+/) ?? [],
    markerEnd: attributes.match(/\bmarker-end="([^"]*)"/)?.[1],
  };
}

function sidebarPanelStatus(page: string, sessionId: string, runs: Array<{ ownerSessionId: string; recovery?: { status: string } }>) {
  const functions = ['sidebarStatus', 'sessionStatus', 'createSidebarButton'].map((name) => {
    const source = page.match(new RegExp(`function ${name}\\([^)]*\\) \\{[\\s\\S]*?\\n    \\}`))?.[0];
    if (!source) throw new Error(`Sidebar ${name} logic was not found`);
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
  const sidebar = new Function('runs', 'document', `${functions.join('\n')}; return { sessionStatus, createSidebarButton };`)(runs, document);
  const button = sidebar.createSidebarButton(sessionId, sidebar.sessionStatus(sessionId));
  const badge = button.children[1];
  return { label: badge.textContent, className: badge.className };
}

function sidebarRefreshKey(page: string, sessions: string[], currentSession: string, runs: Array<{ id: string; branch: string; recovery?: { status: string } }>) {
  const expression = page.match(/const sessionKey = ([^\n]+);/)?.[1];
  if (!expression) throw new Error('Sidebar refresh key was not found');
  return new Function('data', 'runs', `return ${expression};`)({ sessions, currentSession }, runs);
}

function fakeClient(response: Promise<string>, implementation = Promise.resolve('{"status":"completed","summary":"Done","commitMessage":"feat: add greeting"}'), options: {
  onImplement?: (directory: string) => Promise<void>;
  onConflict?: (directory: string) => Promise<void>;
  onPrompt?: (prompt: string, session: number) => void;
  usage?: { inputTokens: number; outputTokens: number };
  planning?: Promise<string>;
  implementationResponses?: string[];
  testCases?: Promise<string>;
  testWriter?: Promise<string>;
  testWriterResponses?: string[];
  onSession?: (config: { agent?: string | { name: string }; customAgents?: Array<{ name: string; model?: string }>; availableTools?: string[] }) => void;
} = {}) {
  let count = 0;
  return {
    async createSession(config: { workingDirectory: string; agent?: string | { name: string }; customAgents?: Array<{ name: string; model?: string }>; availableTools?: string[] }) {
      options.onSession?.(config);
      count++;
      const current = count;
      let sends = 0;
      let writerSends = 0;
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
          if (agentName === 'dev-flow-test-writer') {
            const configured = options.testWriterResponses?.[writerSends++];
            return { data: { content: configured ?? await (options.testWriter ?? Promise.resolve(JSON.stringify({ status: 'completed', summary: 'Implemented and ran specified tests', implementedCases: ['C1'], failedCases: [], testResults: { commands: ['bun test'], passed: 1, failed: 0, output: '1 pass' } }))) } };
          }
          if (agentName !== 'dev-flow-implementation') return { data: { content: await response } };
          sends++;
          handlers.get('tool.execution_start')?.({ data: { toolName: 'edit', arguments: { path: 'example' } } });
          handlers.get('tool.execution_complete')?.({ data: { result: { detailedContent: 'File updated' } } });
          const result = options.implementationResponses?.[sends - 1] ?? await implementation;
          if (JSON.parse(result).status === 'completed') {
            if (sends === 1) {
              await (options.onImplement?.(config.workingDirectory) ?? writeFile(join(config.workingDirectory, 'hello.txt'), 'hello\n'));
            } else {
              await options.onConflict?.(config.workingDirectory);
            }
          }
          return { data: { content: result } };
        },
      };
    },
    async stop() { return []; },
  };
}

describe('dev-flow', () => {
  test('enforces agent ownership boundaries and structured test reports', () => {
    expect(testWriterAgent.name).toBe('dev-flow-test-writer');
    expect(testWriterAgent.prompt).toContain('testCases array as the complete ordered task list');
    expect(testWriterAgent.prompt).toContain('Modify test files only');
    expect(testWriterAgent.prompt).toContain('Do not create, edit, or delete production source');
    expect(testWriterAgent.prompt).toContain('Run the relevant tests after editing');
    expect(testWriterAgent.prompt).toContain('Do not claim success when tests fail');
    expect(testWriterResponseSchema.required).toEqual(['status', 'summary', 'implementedCases', 'failedCases', 'testResults']);
    expect(testWriterResponseSchema.properties.testResults.required).toEqual(['commands', 'passed', 'failed', 'output']);
    expect(testCaseAgent.prompt).toContain('observable expected outcome');
    expect(testCaseAgent.prompt).toContain('Do not edit files, write tests');
    expect(implementationAgent.prompt).toContain('Work independently of the Test-case Author');
    expect(implementationAgent.prompt).toContain('Make focused production-code changes only');
    expect(implementationAgent.prompt).toContain('Never create, edit, or delete tests');
    expect(implementationAgent.prompt).toContain('do not run tests');
    expect(taskPlanningAgent.prompt).toContain('Do not assign creating, editing, deleting, or running tests');
    expect(taskPlanningAgent.prompt).toContain('verification assigned to Implementation must be non-test checks');
    expect(taskPlanningAgent.prompt).toContain('Never include a test task or a test-work subtask');
    expect(implementationAgent.prompt).toContain('skip it and return status "skipped"');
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
    await other.close();
    cleanup.pop();
    cleanup.pop();
    cleanup.push(() => duplicate.close());
    expect(await registry.list()).toEqual(['session-a']);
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
    expect(page).toContain('aria-label="Repository Setup, Task Planning, Test-case Author and Implementation in parallel, Test-writer, Integration"');
    expect(page).toContain('id="update-button"');
    expect(page.match(/<p class="cost-label">Cost<\/p>/g)).toHaveLength(6);
    expect(page.match(/<span>Total elapsed time<\/span>/g)).toHaveLength(6);
    expect(page.match(/<span>Total AI token usage<\/span>/g)).toHaveLength(6);
    expect(page).toContain("fetch('update'");
    expect(page).toContain('.flow-links > path { fill: none; stroke: #7a94ba;');
    expect(page).toContain('id="setup-link" marker-end="url(#flow-arrow)"');
    expect(page).toContain('id="planning-test-cases-link" class="delegated" marker-end="url(#flow-arrow)"');
    expect(page).toContain('id="planning-implementation-link" class="delegated" marker-end="url(#flow-arrow)"');
    expect(page).toContain('id="test-cases-writer-link" marker-end="url(#flow-arrow)"');
    expect(page).toContain('id="implementation-writer-link" marker-end="url(#flow-arrow)"');
    expect(page).toContain('id="writer-integration-link" marker-end="url(#flow-arrow)"');
    expect(page).toContain('<marker id="flow-arrow"');
    expect(page).toContain("['planning-test-cases-link', point(nodes.planning, 'bottom'), point(nodes.testCases, 'top'), 'start']");
    expect(page).toContain("['planning-implementation-link', point(nodes.planning, 'bottom'), point(nodes.implementation, 'top'), 'start']");
    expect(page).toContain("['test-cases-writer-link', point(nodes.testCases, 'bottom'), point(nodes.testWriter, 'top'), 'end']");
    expect(page).toContain("['implementation-writer-link', point(nodes.implementation, 'bottom'), point(nodes.testWriter, 'top'), 'end']");
    expect(page).toContain('const routeY = route === \'end\' ? end.y - 12 : start.y + 12;');
    expect(page).toContain("document.getElementById(id).setAttribute('d', ['M', start.x, start.y, 'L', start.x, routeY, 'L', end.x, routeY, 'L', end.x, end.y].join(' '));");
    expect(page).toContain('const flowResizeObserver = new ResizeObserver');
    expect(page).toContain('.agent.collapsed .agent-header');
    expect(page).toContain('.agent.collapsed { align-self: center;');
    expect(page).toContain("repositoryAgent.classList.toggle('collapsed', setupStatus === 'pending')");
    expect(page).toContain('.flow { position: relative; display: grid; grid-template-columns: minmax(0, 1fr); grid-template-rows: repeat(5, auto);');
    expect(page).toContain('.repository-agent { grid-column: 1; grid-row: 1; width: min(300px, 100%); }');
    expect(page).toContain('.task-planning-agent { grid-column: 1; grid-row: 2; width: min(300px, calc(100% - 48px)); margin-left: 48px; }');
    expect(page).toContain('.parallel-agents { grid-column: 1; grid-row: 3; display: grid; grid-template-columns: repeat(2, minmax(0, 1fr));');
    expect(page).toContain('<h3>Test-case Author</h3>');
    expect(page).toContain('<h3>Test-writer</h3>');
    expect(page).toContain('.test-writer-agent { grid-column: 1; grid-row: 4;');
    expect(page).toContain('const testCaseTask = run?.testCase || initialTestCase;');
    expect(page).toContain('const testWriterTask = run?.testWriter || initialTestWriter;');
    expect(page).toContain('...setupTasks, planningTask, testCaseTask, ...implementationStageTasks, testWriterTask, ...integration');
    expect(page).toContain('run.testCase, run.implementation, run.testWriter');
    expect(page).not.toContain('Prompt Critique');
    expect(page).not.toContain('critique');
    expect(page.indexOf('<h3>Repository Setup</h3>')).toBeLessThan(page.indexOf('<h3>Task Planning</h3>'));
    expect(page.indexOf('<h3>Task Planning</h3>')).toBeLessThan(page.indexOf('<h3>Implementation</h3>'));
    expect(page.indexOf('<h3>Test-case Author</h3>')).toBeLessThan(page.indexOf('<h3>Test-writer</h3>'));
    expect(page.indexOf('<h3>Implementation</h3>')).toBeLessThan(page.indexOf('<h3>Integration</h3>'));
    expect(page).toContain('.integration-agent { grid-column: 1; grid-row: 5; width: min(300px, calc(100% - 192px)); margin-left: 192px; }');
    expect(page).toContain('.task-planning-agent { width: min(300px, calc(100% - 36px)); margin-left: 36px; }');
    expect(page).toContain('.parallel-agents { grid-template-columns: minmax(0, 1fr);');
    expect(page).toContain('.test-writer-agent { width: min(600px, calc(100% - 72px)); margin-left: 72px; }');
    expect(page).toContain('.graph-scroll { overflow-x: auto;');
    expect(page).toContain('@media (max-width: 720px) {');
    expect(page).toContain('.task button { display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; flex: 1; min-width: 0; overflow: hidden;');
    expect(page).toContain('.integration-agent { width: min(300px, calc(100% - 108px)); margin-left: 108px; }');
    expect(page).not.toContain('queue-form');
    expect(page).not.toContain('Add to queue');
    expect(page).not.toContain('Describe the change to implement');
    expect(page).toContain('<h2 id="queue-heading">Things to do</h2>');
    expect(page).toContain('data-instruction-step="setup"');
    expect(page).toContain('data-instruction-step="planning"');
    expect(page).toContain('data-instruction-step="implementation"');
    expect(page).toContain('run?.implementation?.tasks?.length');
    expect(page).toContain('data-instruction-step="integration"');
    expect(page).toContain("fetch('instructions/open'");
    expect(page).not.toContain('instructions-form');
    expect(page).not.toContain('Save instructions');
    expect(page).toContain('id="queue-list"');
    expect(page).toContain('id="recovery-controls"');
    expect(page).toContain("run?.recovery?.status === 'failed' ? 'retry'");
    expect(page).toContain("run?.recovery?.status === 'stopped' ? 'resume'");
    expect(page).toContain("fetch(`runs/${encodeURIComponent(run.id)}/${action}`");
    expect(page).toContain('queue-actions');
    expect(page).toContain('updateQueue(entry, action)');
    const sessions = await fetch(`${url}sessions`);
    expect(await sessions.json()).toEqual({ sessions: ['session-a'], currentSession: 'session-a' });
    expect((await fetch(new URL('/', url))).status).toBe(404);
    expect((await fetch(url, { method: 'POST' })).status).toBe(405);
  });

  test('C1 labels a queued session Pending in the side panel', async () => {
    const page = await readFile(new URL('./view.html', import.meta.url), 'utf8');
    expect(sidebarPanelStatus(page, 'session-a', [])).toMatchObject({ label: 'Pending' });
  });

  test('C2 labels an actively executing session Running in the side panel', async () => {
    const page = await readFile(new URL('./view.html', import.meta.url), 'utf8');
    expect(sidebarPanelStatus(page, 'session-a', [
      { ownerSessionId: 'session-a', recovery: { status: 'running' } },
    ])).toMatchObject({ label: 'Running' });
  });

  test('C3 labels a finished session Complete in the side panel', async () => {
    const page = await readFile(new URL('./view.html', import.meta.url), 'utf8');
    expect(sidebarPanelStatus(page, 'session-a', [
      { ownerSessionId: 'session-a', recovery: { status: 'completed' } },
    ])).toMatchObject({ label: 'Complete' });
  });

  test('C4 refreshes the side-panel label as a session moves from Pending to Running to Complete', async () => {
    const page = await readFile(new URL('./view.html', import.meta.url), 'utf8');
    const runs = [{ id: 'run-a', branch: 'feature/session-a', ownerSessionId: 'session-a', recovery: { status: 'pending' } }];
    const labels = [sidebarPanelStatus(page, 'session-a', runs).label];
    const refreshKeys = [sidebarRefreshKey(page, ['session-a'], 'session-a', runs)];

    runs[0].recovery.status = 'running';
    labels.push(sidebarPanelStatus(page, 'session-a', runs).label);
    refreshKeys.push(sidebarRefreshKey(page, ['session-a'], 'session-a', runs));
    runs[0].recovery.status = 'completed';
    labels.push(sidebarPanelStatus(page, 'session-a', runs).label);
    refreshKeys.push(sidebarRefreshKey(page, ['session-a'], 'session-a', runs));

    expect(labels).toEqual(['Pending', 'Running', 'Complete']);
    expect(new Set(refreshKeys).size).toBe(3);
  });

  test('C1 turns flow arrows green after their step finishes', async () => {
    const page = await readFile(new URL('./view.html', import.meta.url), 'utf8');
    expect(page).toContain('.flow-links > path.done { stroke: #75e9a6; marker-end: url(#flow-arrow-done); }');
    expect(page).toContain('<marker id="flow-arrow-done"');
    expect(page).toContain('fill="#75e9a6"');
    expect(flowArrowStates(page, 'done')).toEqual({
      'setup-link': true,
      'planning-test-cases-link': true,
      'planning-implementation-link': true,
      'test-cases-writer-link': true,
      'implementation-writer-link': true,
      'writer-integration-link': true,
    });
  });

  test('C2 keeps flow arrows in their default color while a step is in progress', async () => {
    const page = await readFile(new URL('./view.html', import.meta.url), 'utf8');
    expect(page).toContain('.flow-links > path { fill: none; stroke: #7a94ba;');
    expect(flowArrowStates(page, 'running')).toEqual({
      'setup-link': false,
      'planning-test-cases-link': false,
      'planning-implementation-link': false,
      'test-cases-writer-link': false,
      'implementation-writer-link': false,
      'writer-integration-link': false,
    });
  });

  test('C1 animates a delegated flow arrow toward its receiving step', async () => {
    const page = await readFile(new URL('./view.html', import.meta.url), 'utf8');
    const link = flowLinkAttributes(page, 'planning-test-cases-link');

    expect(page).toContain('.flow-links > path.delegated { stroke-dasharray: 8 8; animation: delegation-flow .9s linear infinite; }');
    expect(page).toContain('@keyframes delegation-flow { to { stroke-dashoffset: -16; } }');
    expect(link.classes).toContain('delegated');
    expect(link.markerEnd).toBe('url(#flow-arrow)');
    expect(page).toContain("['planning-test-cases-link', point(nodes.planning, 'bottom'), point(nodes.testCases, 'top'), 'start']");
  });

  test('C2 leaves regular flow arrows static while delegated arrows move', async () => {
    const page = await readFile(new URL('./view.html', import.meta.url), 'utf8');

    expect(flowLinkAttributes(page, 'planning-test-cases-link').classes).toContain('delegated');
    expect(flowLinkAttributes(page, 'setup-link').classes).not.toContain('delegated');
    expect(flowLinkAttributes(page, 'test-cases-writer-link').classes).not.toContain('delegated');
    expect(page).toContain('.flow-links > path.delegated { stroke-dasharray: 8 8; animation: delegation-flow .9s linear infinite; }');
  });

  test('C3 follows the arrow endpoint when a delegation runs in the reverse direction', async () => {
    const page = await readFile(new URL('./view.html', import.meta.url), 'utf8');
    const link = flowLinkAttributes(page, 'planning-test-cases-link');

    expect(link.classes).toContain('delegated');
    expect(link.markerEnd).toBe('url(#flow-arrow)');
    expect(page).toContain('@keyframes delegation-flow { to { stroke-dashoffset: -16; } }');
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
    expect(await removal.json()).toEqual({ error: 'Only completed runs can be removed.' });
    expect(workflow.list().find((entry) => entry.id === run.id)?.recovery.status).toBe('running');
    expect((await (await fetch(url + 'runs')).json()).runs.map((entry: { id: string }) => entry.id)).toContain(run.id);
  });

  test('C4 leaves other sessions unchanged when removal targets a missing session', async () => {
    const session1 = completedSession('session-1');
    const { url } = await setupRunServer([session1]);
    const headers = { Origin: new URL(url).origin, 'Content-Type': 'application/json' };

    const removal = await fetch(url + 'runs/missing-session', { method: 'DELETE', headers });
    expect(removal.status).toBe(404);
    expect(await removal.json()).toEqual({ error: 'Run not found.' });
    expect((await (await fetch(url + 'runs')).json()).runs).toEqual([session1]);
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
    let resolveFirstName!: (value: string) => void;
    const firstName = new Promise<string>((resolve) => { resolveFirstName = resolve; });
    let clientCount = 0;
    const prompts: string[] = [];
    const workflow = createTestWorkflow({
      createClient: () => {
        const index = clientCount++;
        const name = index === 0 ? firstName : Promise.resolve(['feature/queued-third', 'feature/queued-second'][index - 1]);
        return fakeClient(name, undefined, { onPrompt: (prompt) => prompts.push(prompt) });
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

    resolveFirstName('feature/queued-first');
    await waitFor(() => workflow.listQueue().every((item) => item.status === 'done' || item.status === 'failed'));
    expect(workflow.listQueue().map((item) => item.status)).toEqual(['done', 'done', 'done']);
    expect(workflow.list().map((run) => run.branch)).toEqual(['feature/queued-first', 'feature/queued-third', 'feature/queued-second']);
    expect(prompts.some((prompt) => prompt.includes('Request:\nSecond prompt'))).toBe(true);
    expect(workflow.listQueue().map((item) => item.runId)).toEqual(workflow.list().map((run) => run.id));
  });

  test('queues a chat request behind a directly started flow', async () => {
    const { directory, worktreeDirectory } = await setupRepository();
    let resolveFirstName!: (value: string) => void;
    const firstName = new Promise<string>((resolve) => { resolveFirstName = resolve; });
    let clientCount = 0;
    const workflow = createTestWorkflow({
      createClient: () => fakeClient(clientCount++ === 0 ? firstName : Promise.resolve('feature/queued-after-direct')),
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

    resolveFirstName('feature/direct-first');
    await waitFor(() => workflow.listQueue()[0].status === 'done' || workflow.listQueue()[0].status === 'failed');
    expect(workflow.listQueue()[0].status).toBe('done');
    expect(workflow.list().map((run) => run.branch)).toEqual(['feature/direct-first', 'feature/queued-after-direct']);
  });

  test('tracks naming and creates and verifies the branch in a new session', async () => {
    const { directory, remote, worktreeDirectory } = await setupRepository();
    let resolveName!: (value: string) => void;
    let time = 1000;
    const name = new Promise<string>((resolve) => { resolveName = resolve; });
    const prompts: string[] = [];
    const sessions: Array<{ agent?: string | { name: string }; customAgents?: Array<{ name: string; model?: string }>; availableTools?: string[] }> = [];
    const workflow = createTestWorkflow({
      createClient: () => fakeClient(name, undefined, {
        onPrompt: (prompt) => prompts.push(prompt),
        onSession: (config) => sessions.push(config),
        usage: { inputTokens: 120, outputTokens: 30 },
        planning: Promise.resolve(JSON.stringify({ tasks: [
          'Inspect the existing login flow',
          'Add login support',
          'Run focused login checks',
        ] })),
      }),
      worktreeDirectory,
      getWorkingDirectory: async () => directory,
      getProjectInstructions: async () => ({ setup: 'Use the feature prefix.', planning: 'Keep the task list focused.', implementation: "Follow this project's conventions.", integration: '' }),
      onError: (error: Error) => { throw error; },
      now: () => time,
    });
    cleanup.push(() => workflow.close());
    const run = workflow.start('Add login');
    expect(run.tasks.map((task: { label: string }) => task.label)).toEqual([
      'Create a branch name', 'Pull from default branch', 'Create branch and worktree',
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
    resolveName('feature/add-login');
    await waitFor(() => run.integration[5].status === 'done' || run.integration.some((task: { status: string }) => task.status === 'failed'));
    expect(run.tasks.map((task: { status: string }) => task.status)).toEqual(['done', 'done', 'done']);
    expect(run.tasks.map((task: { finishedAt: number | null }) => task.finishedAt)).toEqual([4500, 4500, 4500]);
    expect(run.tasks[2].startedAt).toBe(4500);
    expect(run.tasks[0].output).toContain('feature/add-login');
    expect(prompts[0]).toContain('Generate one short git branch name');
    expect(prompts[0]).toContain('Request:\nAdd login');
    expect(prompts[1]).toContain('Keep the task list focused.');
    expect(prompts[1]).toContain('Do not include tasks to create, edit, delete, or run tests');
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
    expect(run.tasks[0].aiTokenUsage).toBe(150);
    expect(run.planning.aiTokenUsage).toBe(150);
    expect(run.implementation.aiTokenUsage).toBe(450);
    expect(run.implementation.tasks.map((task: { aiTokenUsage: number }) => task.aiTokenUsage)).toEqual([150, 150, 150]);
    expect(run.tasks[1].output).toContain('refs/remotes/origin/main');
    expect(run.tasks[2].output).toContain('git worktree add -b feature/add-login');
    expect((await git('git', ['branch', '--show-current'], { cwd: directory })).stdout.trim()).toBe('main');
    expect((await git('git', ['branch', '--show-current'], { cwd: run.cwd })).stdout.trim()).toBe('feature/add-login');
    await waitFor(() => run.implementation.status === 'done');
    expect(run.integration.map((task: { status: string }) => task.status)).toEqual(['done', 'done', 'done', 'done', 'done', 'done']);
    expect((await git('git', ['--git-dir', remote, 'rev-parse', 'refs/heads/feature/add-login'])).stdout.trim())
      .toBe((await git('git', ['rev-parse', 'HEAD'], { cwd: run.cwd })).stdout.trim());
    expect((await git('git', ['log', '-1', '--format=%B'], { cwd: run.cwd })).stdout)
      .toContain('Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>');
    expect(run.implementation.output).toContain('File updated');
    expect(run.implementation.sessionId).toBe('fake-3');
    expect(sessions[1]).toMatchObject({ agent: 'dev-flow-task-planning', customAgents: [{ name: 'dev-flow-task-planning' }], availableTools: [] });
  });

  test('skips test-only implementation tasks while continuing production work and test writing', async () => {
    const { directory, worktreeDirectory } = await setupRepository();
    const prompts: string[] = [];
    const workflow = createTestWorkflow({
      createClient: () => fakeClient(Promise.resolve('feature/skip-tests'), undefined, {
        planning: Promise.resolve(JSON.stringify({ tasks: ['Add greeting support', 'Update greeting tests', 'Check greeting behavior'] })),
        implementationResponses: [
          JSON.stringify({ status: 'completed', summary: 'Added greeting', commitMessage: 'feat: add greeting' }),
          JSON.stringify({ status: 'skipped', summary: 'Test work belongs to the Test-writer', commitMessage: '' }),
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
    expect(run.implementation.tasks.map((task: { status: string }) => task.status)).toEqual(['done', 'skipped', 'done']);
    expect(run.implementation.tasks[1].output).toContain('Skipped: Test work belongs to the Test-writer');
    expect(run.testWriter.status).toBe('done');
    expect(prompts.find((prompt) => prompt.includes('Define an ordered, request-specific list'))).toContain('never include test work in an implementation task');
    expect(prompts.filter((prompt) => prompt.includes('Current task:\n'))).toHaveLength(3);
    const persisted = JSON.parse(await readFile(join(worktreeDirectory, '..', 'runs', `${run.id}.json`), 'utf8'));
    expect(persisted.run.implementation.tasks[1].status).toBe('skipped');
  });

  test('runs test-case authoring concurrently and delays test writing until both agents finish', async () => {
    const { directory, worktreeDirectory } = await setupRepository();
    let finishImplementation!: (value: string) => void;
    let finishTestCases!: (value: string) => void;
    const implementation = new Promise<string>((resolve) => { finishImplementation = resolve; });
    const testCases = new Promise<string>((resolve) => { finishTestCases = resolve; });
    const caseSpec = { testCases: [{ id: 'C1', behavior: 'A valid request returns its result', inputs: 'Submit value X', expectedOutcome: 'The result contains X' }] };
    const writerPrompts: string[] = [];
    const sessions: Array<{ agent?: string | { name: string } }> = [];
    const workflow = createTestWorkflow({
      createClient: () => fakeClient(Promise.resolve('feature/parallel-agents'), implementation, {
        onSession: (config) => sessions.push(config),
        onPrompt: (prompt) => { if (prompt.includes('Complete test-case specification:')) writerPrompts.push(prompt); },
        testCases,
      }),
      worktreeDirectory,
      getWorkingDirectory: async () => directory,
      onError: (error: Error) => { throw error; },
    });
    cleanup.push(() => workflow.close());

    const run = workflow.start('Add greeting support');
    await waitFor(() => run.testCase.status === 'running' && run.implementation.tasks?.[0]?.status === 'running');
    expect(run.testWriter.status).toBe('pending');
    expect(sessions.some((session) => (typeof session.agent === 'string' ? session.agent : session.agent?.name) === 'dev-flow-test-writer')).toBe(false);

    finishTestCases(JSON.stringify(caseSpec));
    await waitFor(() => run.testCase.status === 'done');
    expect(run.implementation.tasks[0].status).toBe('running');
    expect(run.testWriter.status).toBe('pending');
    expect(sessions.some((session) => (typeof session.agent === 'string' ? session.agent : session.agent?.name) === 'dev-flow-test-writer')).toBe(false);

    finishImplementation(JSON.stringify({ status: 'completed', summary: 'Implemented', commitMessage: 'feat: add greeting' }));
    await waitFor(() => run.testWriter.status === 'done' || run.integration.some((task: { status: string }) => task.status === 'failed'));
    expect(run.testCase.specification).toEqual(caseSpec);
    expect(writerPrompts).toHaveLength(1);
    expect(writerPrompts[0]).toContain(JSON.stringify(caseSpec, null, 2));
    expect(sessions.some((session) => (typeof session.agent === 'string' ? session.agent : session.agent?.name) === 'dev-flow-test-writer')).toBe(true);
    await waitFor(() => run.integration[5].status === 'done' || run.integration.some((task: { status: string }) => task.status === 'failed'));
    expect(run.testWriter.status).toBe('done');
    expect(run.testWriter.implementedCases).toEqual(['C1']);
    expect(run.testWriter.testResults).toMatchObject({ commands: ['bun test'], passed: 1, failed: 0 });
  });

  test('C1 uses exactly the supplied cases as the Test-writer task list', async () => {
    const { directory, worktreeDirectory } = await setupRepository();
    const caseSpec = { testCases: [
      { id: 'C1', behavior: 'Save a draft', inputs: 'Save a draft', expectedOutcome: 'The draft is saved' },
      { id: 'C2', behavior: 'Submit a form', inputs: 'Submit a form', expectedOutcome: 'The form is submitted' },
    ] };
    const writerPrompt: string[] = [];
    const workflow = createTestWorkflow({
      createClient: () => fakeClient(Promise.resolve('feature/exact-writer-cases'), undefined, {
        onPrompt: (prompt) => { if (prompt.includes('Complete test-case specification:')) writerPrompt.push(prompt); },
        testCases: Promise.resolve(JSON.stringify(caseSpec)),
        testWriter: Promise.resolve(JSON.stringify({
          status: 'completed', summary: 'Implemented the supplied cases', implementedCases: ['C1', 'C2'], failedCases: [],
          testResults: { commands: ['bun test'], passed: 2, failed: 0, output: '2 pass' },
        })),
      }),
      worktreeDirectory,
      getWorkingDirectory: async () => directory,
      onError: (error: Error) => { throw error; },
    });
    cleanup.push(() => workflow.close());

    const run = workflow.start('Create form tests');
    await waitFor(() => run.integration[5].status === 'done' || run.testWriter.status === 'failed');

    expect(writerPrompt).toHaveLength(1);
    expect(writerPrompt[0]).toContain(JSON.stringify(caseSpec, null, 2));
    expect(run.testWriter.status).toBe('done');
    expect(run.testWriter.implementedCases).toEqual(['C1', 'C2']);
  });

  test('C2 replaces previously requested tasks with the latest author-provided cases', async () => {
    const { directory, worktreeDirectory } = await setupRepository();
    const previousCases = [
      { id: 'C1', behavior: 'Save a draft', inputs: 'Save a draft', expectedOutcome: 'The draft is saved' },
      { id: 'C2', behavior: 'Submit a form', inputs: 'Submit a form', expectedOutcome: 'The form is submitted' },
    ];
    const latestCases = [
      { id: 'C3', behavior: 'Cancel an order', inputs: 'Cancel an order', expectedOutcome: 'The order is cancelled' },
      { id: 'C4', behavior: 'View order status', inputs: 'View order status', expectedOutcome: 'The status is shown' },
    ];
    const writerPrompt: string[] = [];
    const workflow = createTestWorkflow({
      createClient: () => fakeClient(Promise.resolve('feature/replaced-writer-cases'), undefined, {
        onPrompt: (prompt) => { if (prompt.includes('Complete test-case specification:')) writerPrompt.push(prompt); },
        testCases: Promise.resolve(JSON.stringify({ testCases: latestCases })),
        testWriter: Promise.resolve(JSON.stringify({
          status: 'completed', summary: 'Implemented the latest cases', implementedCases: ['C3', 'C4'], failedCases: [],
          testResults: { commands: ['bun test'], passed: 2, failed: 0, output: '2 pass' },
        })),
      }),
      worktreeDirectory,
      getWorkingDirectory: async () => directory,
      onError: (error: Error) => { throw error; },
    });
    cleanup.push(() => workflow.close());

    const run = workflow.start('Replace the form tests with order tests');
    await waitFor(() => run.integration[5].status === 'done' || run.testWriter.status === 'failed');

    expect(writerPrompt).toHaveLength(1);
    expect(writerPrompt[0]).toContain(JSON.stringify({ testCases: latestCases }, null, 2));
    for (const previousCase of previousCases) expect(writerPrompt[0]).not.toContain(previousCase.behavior);
    expect(run.testWriter.status).toBe('done');
    expect(run.testWriter.implementedCases).toEqual(['C3', 'C4']);
  });

  test('C3 keeps the Test-writer task list empty when the author provides no cases', async () => {
    const { directory, worktreeDirectory } = await setupRepository();
    const workflow = createTestWorkflow({
      createClient: () => fakeClient(Promise.resolve('feature/empty-writer-cases'), undefined, {
        testCases: Promise.resolve('{"testCases":[]}'),
        testWriter: Promise.resolve(JSON.stringify({
          status: 'completed', summary: 'No test tasks were supplied', implementedCases: [], failedCases: [],
          testResults: { commands: ['bun test'], passed: 1, failed: 0, output: '1 pass' },
        })),
      }),
      worktreeDirectory,
      getWorkingDirectory: async () => directory,
      onError: (error: Error) => { throw error; },
    });
    cleanup.push(() => workflow.close());

    const run = workflow.start('No test cases');
    await waitFor(() => run.testWriter.status === 'done' || run.testCase.status === 'failed');

    expect(run.testCase.specification).toEqual({ testCases: [] });
    expect(run.testWriter.status).toBe('done');
    expect(run.testWriter.implementedCases).toEqual([]);
  });

  test('C1 adds an authored test case as an identifiable Test-writer task', async () => {
    const { directory, worktreeDirectory } = await setupRepository();
    const testCase = { id: 'C1', behavior: 'Save a draft', inputs: 'Save a draft', expectedOutcome: 'The draft is saved' };
    const workflow = createTestWorkflow({
      createClient: () => fakeClient(Promise.resolve('feature/writer-case-task'), undefined, {
        testCases: Promise.resolve(JSON.stringify({ testCases: [testCase] })),
        testWriter: Promise.resolve(JSON.stringify({
          status: 'completed', summary: 'Implemented C1', implementedCases: ['C1'], failedCases: [],
          testResults: { commands: ['bun test'], passed: 1, failed: 0, output: '1 pass' },
        })),
      }),
      worktreeDirectory,
      getWorkingDirectory: async () => directory,
      onError: (error: Error) => { throw error; },
    });
    cleanup.push(() => workflow.close());

    const run = workflow.start('Create draft tests');
    await waitFor(() => run.integration[5].status === 'done' || run.testWriter.status === 'failed');

    expect(run.testWriter.tasks).toHaveLength(1);
    expect(run.testWriter.tasks[0]).toMatchObject({
      caseId: testCase.id,
      label: 'Implement test for C1: Save a draft',
      output: JSON.stringify(testCase, null, 2),
    });
  });

  test('C2 adds a separate identifiable Test-writer task for each authored case', async () => {
    const { directory, worktreeDirectory } = await setupRepository();
    const testCases = [
      { id: 'C1', behavior: 'Save a draft', inputs: 'Save a draft', expectedOutcome: 'The draft is saved' },
      { id: 'C2', behavior: 'Submit a form', inputs: 'Submit a form', expectedOutcome: 'The form is submitted' },
    ];
    const workflow = createTestWorkflow({
      createClient: () => fakeClient(Promise.resolve('feature/writer-case-tasks'), undefined, {
        testCases: Promise.resolve(JSON.stringify({ testCases })),
        testWriter: Promise.resolve(JSON.stringify({
          status: 'completed', summary: 'Implemented C1 and C2', implementedCases: ['C1', 'C2'], failedCases: [],
          testResults: { commands: ['bun test'], passed: 2, failed: 0, output: '2 pass' },
        })),
      }),
      worktreeDirectory,
      getWorkingDirectory: async () => directory,
      onError: (error: Error) => { throw error; },
    });
    cleanup.push(() => workflow.close());

    const run = workflow.start('Create form tests');
    await waitFor(() => run.integration[5].status === 'done' || run.testWriter.status === 'failed');

    expect(run.testWriter.tasks).toHaveLength(2);
    expect(run.testWriter.tasks.map((task: { caseId: string; label: string }) => ({ caseId: task.caseId, label: task.label })))
      .toEqual([
        { caseId: 'C1', label: 'Implement test for C1: Save a draft' },
        { caseId: 'C2', label: 'Implement test for C2: Submit a form' },
      ]);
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
        testWriter: Promise.resolve(JSON.stringify({
          status: 'completed', summary: 'Implemented the Test-case Author case', implementedCases: ['C1'], failedCases: [],
          testResults: { commands: ['bun test'], passed: 1, failed: 0, output: '1 pass' },
        })),
      }),
      worktreeDirectory,
      getWorkingDirectory: async () => directory,
      onError: (error: Error) => { throw error; },
    });
    cleanup.push(() => workflow.close());

    const run = workflow.start('Create draft tests from the Test-case Author');
    await waitFor(() => run.testCase.status === 'failed' || run.integration[5].status === 'done');

    expect(run.testWriter.tasks.map((task: { caseId: string }) => task.caseId)).toEqual(['C1']);
  });

  test('delegates failing-test production fixes to Implementation and reruns tests with Test-writer', async () => {
    const { directory, worktreeDirectory } = await setupRepository();
    const failureOutput = 'FAIL C1: expected value X, received value Y';
    const failing = JSON.stringify({
      status: 'blocked', summary: 'C1 failed', implementedCases: ['C1'], failedCases: ['C1'],
      testResults: { commands: ['bun test'], passed: 0, failed: 1, output: failureOutput },
    });
    const passing = JSON.stringify({
      status: 'completed', summary: 'C1 passes after production fix', implementedCases: ['C1'], failedCases: [],
      testResults: { commands: ['bun test'], passed: 1, failed: 0, output: '1 pass' },
    });
    const prompts: string[] = [];
    const workflow = createTestWorkflow({
      createClient: () => fakeClient(Promise.resolve('feature/test-fix'), undefined, {
        onPrompt: (prompt) => prompts.push(prompt),
        testWriterResponses: [failing, passing],
      }),
      worktreeDirectory,
      getWorkingDirectory: async () => directory,
      onError: (error: Error) => { throw error; },
    });
    cleanup.push(() => workflow.close());

    const run = workflow.start('Add greeting support');
    await waitFor(() => run.integration[5].status === 'done' || run.testWriter.status === 'failed');

    const fixPrompt = prompts.find((prompt) => prompt.includes('Failing test output (preserve this evidence):'));
    expect(fixPrompt).toContain('C1');
    expect(fixPrompt).toContain('Submit a valid request with value X');
    expect(fixPrompt).toContain(failureOutput);
    expect(fixPrompt).toContain('do not run tests');
    const rerunPrompt = prompts.find((prompt) => prompt.includes('Rerun the same relevant tests'));
    expect(rerunPrompt).toContain(failureOutput);
    expect(run.testWriter.fixHandoffAttempted).toBe(true);
    expect(run.testWriter.productionFixCompleted).toBe(true);
    expect(run.testWriter.status).toBe('done');
    expect(run.testWriter.testResults).toMatchObject({ passed: 1, failed: 0, output: '1 pass' });
    expect(run.testWriter.output).toContain(failureOutput);
    expect(run.implementation.status).toBe('done');
  });

  test('reports unresolved Test-writer failures without completing the workflow', async () => {
    const { directory, worktreeDirectory } = await setupRepository();
    const failing = (output: string) => JSON.stringify({
      status: 'blocked', summary: 'C1 remains failing', implementedCases: ['C1'], failedCases: ['C1'],
      testResults: { commands: ['bun test'], passed: 0, failed: 1, output },
    });
    const workflow = createTestWorkflow({
      createClient: () => fakeClient(Promise.resolve('feature/unresolved-test-fix'), undefined, {
        testWriterResponses: [failing('initial C1 failure'), failing('C1 still fails after the fix')],
      }),
      worktreeDirectory,
      getWorkingDirectory: async () => directory,
      onError: (error: Error) => { throw error; },
    });
    cleanup.push(() => workflow.close());

    const run = workflow.start('Add greeting support');
    await waitFor(() => run.testWriter.status === 'failed');
    expect(run.recovery.status).toBe('failed');
    expect(run.testWriter.testResults).toMatchObject({ failed: 1, output: 'C1 still fails after the fix' });
    expect(run.testWriter.output).toContain('C1 still fails after the fix');
    expect(run.integration.every((task: { status: string }) => task.status === 'pending')).toBe(true);
  });

  test('rejects invalid names and shows git failures without completing the task', async () => {
    const { directory, worktreeDirectory } = await setupRepository();
    const workflow = createTestWorkflow({
      createClient: () => fakeClient(Promise.resolve('not a valid name')),
      worktreeDirectory,
      getWorkingDirectory: async () => directory,
      onError: (error: Error) => { throw error; },
      now: () => 6000,
    });
    cleanup.push(() => workflow.close());
    const invalid = workflow.start('A request');
    await waitFor(() => invalid.tasks[0].status === 'failed');
    expect(invalid.tasks[0].output).toContain('invalid branch name');
    expect(invalid.tasks[0].finishedAt).toBe(6000);
    expect(invalid.tasks[1].status).toBe('pending');
    expect(invalid.tasks[2].status).toBe('pending');
    expect(invalid.implementation.status).toBe('pending');
    const duplicateWorkflow = createTestWorkflow({
      createClient: () => fakeClient(Promise.resolve('main')),
      worktreeDirectory,
      getWorkingDirectory: async () => directory,
      onError: (error: Error) => { throw error; },
    });
    cleanup.push(() => duplicateWorkflow.close());
    const duplicate = duplicateWorkflow.start('A request');
    await waitFor(() => duplicate.tasks[2].status === 'failed');
    expect(duplicate.tasks[0].status).toBe('done');
    expect(duplicate.tasks[2].output).toContain('already exists');
    expect(duplicate.implementation.status).toBe('pending');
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
    await waitFor(() => run.planning.status === 'failed');
    expect(run.planning.output).toContain('invalid task list');
    expect(run.implementation.status).toBe('pending');
    expect(run.integration.every((task: { status: string }) => task.status === 'pending')).toBe(true);
  });

  test('persists failed recovery state and completed setup steps across workflow restart', async () => {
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

    const restarted = createTestWorkflow(options);
    cleanup.push(() => restarted.close());
    await restarted.ready;
    const restored = restarted.list().find((entry) => entry.id === run.id)!;
    expect(restored.recovery).toMatchObject({ status: 'failed', currentStepId: 'planning', lastCompletedStepId: 'branch' });
    expect(restored.tasks.map((task: { status: string }) => task.status)).toEqual(['done', 'done', 'done']);
    expect(restored.planning.status).toBe('failed');
    expect(restored.implementation.status).toBe('pending');
    await expect(restarted.resume(run.id)).rejects.toMatchObject({ statusCode: 409 });
    await expect(restarted.retry('missing-run')).rejects.toMatchObject({ statusCode: 404 });
  });

  test('persists an intentional stop at the last completed setup step', async () => {
    const { directory, root, worktreeDirectory } = await setupRepository();
    let resolveName!: (value: string) => void;
    let markPromptStarted!: () => void;
    const name = new Promise<string>((resolve) => { resolveName = resolve; });
    const promptStarted = new Promise<void>((resolve) => { markPromptStarted = resolve; });
    const workflow = createTestWorkflow({
      createClient: () => fakeClient(name, undefined, { onPrompt: () => markPromptStarted() }),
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
    expect(run.tasks[0].status).toBe('stopped');

    resolveName('feature/stopped');
    await waitFor(() => run.recovery.status === 'stopped' && run.tasks[0].status === 'done');
    await workflow.flush();
    const persisted = (await (await createRecoveryStore(join(root, 'recovery'))).load())[0];
    expect(persisted.recovery).toMatchObject({ status: 'stopped', currentStepId: null, lastCompletedStepId: 'name' });
    expect(persisted.tasks.map((task: { status: string }) => task.status)).toEqual(['done', 'pending', 'pending']);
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

  test('retries a failed step once and rejects repeated recovery requests', async () => {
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
    await expect(workflow.retry(run.id)).rejects.toMatchObject({ statusCode: 409 });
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
    expect(prompts.filter((prompt) => prompt.includes('Generate one short git branch name')).length).toBe(1);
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

  test('runs implementation only after setup and reports a blocked implementation', async () => {
    const { directory, worktreeDirectory } = await setupRepository();
    let finish!: (value: string) => void;
    const implementation = new Promise<string>((resolve) => { finish = resolve; });
    const workflow = createTestWorkflow({
      createClient: () => fakeClient(Promise.resolve('feature/blocked'), implementation),
      worktreeDirectory,
      getWorkingDirectory: async () => directory,
      onError: (error: Error) => { throw error; },
    });
    cleanup.push(() => workflow.close());
    const run = workflow.start('Implement the request');
    expect(run.implementation.status).toBe('pending');
    await waitFor(() => run.implementation.status === 'running');
    expect(run.tasks.map((task: { status: string }) => task.status)).toEqual(['done', 'done', 'done']);
    expect(() => workflow.start('Another request')).toThrow('already running');
    finish('{"status":"blocked","summary":"Missing requirement","commitMessage":""}');
    await waitFor(() => run.implementation.status === 'failed');
    expect(run.implementation.output).toContain('Missing requirement');
    expect(run.implementation.tasks[0].status).toBe('failed');
    expect(run.integration.every((task: { status: string }) => task.status === 'pending')).toBe(true);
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
    await waitFor(() => run.tasks[0].status === 'failed');
    expect(run.tasks[0].output).toContain('checkout must be clean');
    expect(clients).toBe(1);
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
    await waitFor(() => run.integration[4].status === 'failed');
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

  test('asks the implementation agent to resolve conflicts before pushing', async () => {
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
        onImplement: (worktree) => writeFile(join(worktree, 'shared.txt'), 'ours\n'),
        onConflict: async (worktree) => {
          conflictsRequested++;
          await conflictGate;
          await writeFile(join(worktree, 'shared.txt'), 'resolved\n');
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
    await waitFor(() => run.integration[5].status === 'done' || run.integration.some((task: { status: string }) => task.status === 'failed'));
    expect(run.integration.map((task: { status: string }) => task.status)).toEqual(['done', 'done', 'done', 'done', 'done', 'done']);
    expect((await git('git', ['--git-dir', remote, 'show', 'refs/heads/feature/conflict:shared.txt'])).stdout).toBe('resolved\n');
    expect((await git('git', ['log', '-1', '--format=%B'], { cwd: run.cwd })).stdout)
      .toContain('Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>');
  });

  test('retries a failed integration step without repeating completed integration work', async () => {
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
    await waitFor(() => run.integration[2].status === 'failed');
    expect(run.integration.map((task: { status: string }) => task.status)).toEqual(['done', 'done', 'failed', 'pending', 'pending', 'pending']);
    expect(run.integration[2].output).toContain('push denied');
    await expect(git('git', ['--git-dir', remote, 'rev-parse', '--verify', 'refs/heads/feature/push-fails'])).rejects.toThrow();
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
      listPersisted: async () => [],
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
