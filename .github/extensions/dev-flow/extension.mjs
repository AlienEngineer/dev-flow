import { homedir } from 'node:os';
import { join } from 'node:path';
import { approveAll, CopilotClient, RuntimeConnection } from '@github/copilot-sdk';
import { joinSession } from '@github/copilot-sdk/extension';
import { registerSession } from './sessions.mjs';
import { createServer } from './server.mjs';
import { openDevFlow } from './browser.mjs';
import { createWorkflow } from './workflow.mjs';
import { createProjectInstructions } from './project-instructions.mjs';
import { createQueueTool } from './queue-tool.mjs';

let server;
let resolveRegistry;
const registryReady = new Promise((resolve) => { resolveRegistry = resolve; });
let workflow;
const session = await joinSession({
  tools: [
    createQueueTool(() => workflow),
    {
      name: 'dev_flow_open',
      description: 'Open the Dev Flow browser dashboard.',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      handler: async () => {
        const registry = await registryReady;
        if (!server) server = createServer(
          () => registry.list(),
          session.sessionId,
          workflow,
          () => registry.listRuns(),
          undefined,
          (id) => registry.hide(id),
          () => registry.listActive(),
        );
        const url = await openDevFlow(server);
        return JSON.stringify({ url });
      },
    },
    {
      name: 'dev_flow_start',
      description: 'Start an explicitly requested Dev Flow in an isolated worktree. It automatically implements, commits, merges the origin default branch, and pushes.',
      parameters: {
        type: 'object',
        properties: { prompt: { type: 'string', minLength: 1, maxLength: 10000, description: 'The exact user request to implement.' } },
        required: ['prompt'],
        additionalProperties: false,
      },
      handler: async ({ prompt }) => {
        const run = workflow.start(prompt);
        return JSON.stringify({ sessionId: run.id, message: 'Dev Flow started. Monitor the browser for progress.' });
      },
    },
  ],
});

const agents = await session.rpc.agent.list();
if (!agents.agents.some((agent) => agent.name === 'dev-flow')) {
  const refreshed = await session.rpc.agent.reload();
  if (!refreshed.agents.some((agent) => agent.name === 'dev-flow')) {
    await session.log('Dev Flow agent is not discoverable; check agent settings.', { level: 'warning' });
  }
}

const registry = await registerSession(
  join(homedir(), '.copilot', 'dev-flow', 'sessions'),
  session.sessionId,
  (error) => session.log(`Dev Flow session registry: ${error.message}`, { level: 'error' }),
);
const projectInstructions = createProjectInstructions({
  getWorkingDirectory: async () => (await session.rpc.metadata.snapshot()).workingDirectory,
});
workflow = createWorkflow({
  ownerSessionId: session.sessionId,
  worktreeDirectory: join(homedir(), '.copilot', 'dev-flow', 'worktrees'),
  createClient: () => new CopilotClient({
    mode: 'coding-agent',
    runtime: RuntimeConnection.forSpawnedStdio(),
  }),
  getWorkingDirectory: async () => (await session.rpc.metadata.snapshot()).workingDirectory,
  getProjectInstructions: projectInstructions.read,
  openProjectInstruction: projectInstructions.open,
  approveImplementation: approveAll,
  isSessionActive: (id) => registry.isActive(id),
  onError: (error) => session.log(`Dev Flow: ${error.message}`, { level: 'error' }),
});
await workflow.ready;
registry.setRunProvider(() => workflow.list());
resolveRegistry(registry);

for (const signal of ['SIGTERM', 'SIGINT']) {
  process.once(signal, async () => {
    try {
      await server?.close();
      await workflow.close();
      await registry.close();
      process.exit(0);
    } catch (error) {
      await session.log(`Dev Flow shutdown failed: ${error.message}`, { level: 'error' });
      process.exit(1);
    }
  });
}
