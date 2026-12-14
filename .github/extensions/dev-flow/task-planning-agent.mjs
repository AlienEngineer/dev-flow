const model = process.env.DEV_FLOW_TASK_PLANNER_MODEL?.trim();

export const taskPlanningAgent = {
  name: 'df-task-planner',
  displayName: 'Task Planning',
  description: 'Turn a Dev Flow request into an ordered implementation task list.',
  ...(model ? { model } : {}),
  prompt: `Create an ordered, request-specific list of actionable implementation tasks.
Break the request into clear units of work the Implementation agent can complete one at a time. Order tasks by dependencies and implementation sequence; include necessary investigation, changes, and verification without adding unrelated work.
Only analyze the request and produce the task list. Do not edit files, run commands, or implement anything. Return the tasks as structured output.`,
};
