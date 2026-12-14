const model = process.env.DEV_FLOW_TASK_PLANNER_MODEL?.trim();

export const taskPlanningAgent = {
  name: 'df-task-planner',
  displayName: 'Task Planning',
  description: 'Turn a Dev Flow request into an ordered implementation task list.',
  ...(model ? { model } : {}),
  prompt: `Define a concise, ordered list of implementation tasks for the user's request.
Only analyze the request and produce the task list. Do not edit files, run commands, or implement anything.
Include only actionable tasks needed by the Implementation agent. Return the tasks as structured output.`,
};
