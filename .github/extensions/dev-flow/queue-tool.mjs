export function createQueueTool(getWorkflow) {
  return {
    name: 'dev_flow_enqueue',
    description: 'Queue an explicitly requested Dev Flow. It starts when the session is idle and automatically implements, commits, merges the origin default branch, and pushes.',
    parameters: {
      type: 'object',
      properties: { prompt: { type: 'string', minLength: 1, maxLength: 10000, description: 'The exact user request to implement.' } },
      required: ['prompt'],
      additionalProperties: false,
    },
    handler: async ({ prompt }) => {
      const item = getWorkflow().enqueue(prompt);
      return JSON.stringify({ queueId: item.id, status: item.status, runId: item.runId });
    },
  };
}
