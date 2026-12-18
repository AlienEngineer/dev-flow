const model = process.env.DEV_FLOW_TASK_PLANNER_MODEL?.trim();

export const taskPlanningAgent = {
  name: 'dev-flow-task-planning',
  displayName: 'Task Planning',
  description: 'Turn a Dev Flow request into an ordered implementation task list.',
  ...(model ? { model } : {}),
  prompt: `Create an ordered, request-specific list of actionable implementation tasks.
Break the request into clear units of work the Implementation agent can complete one at a time. Order tasks by dependencies and implementation sequence; include necessary investigation, production and test changes, and verification without adding unrelated work.
Resolve ambiguities from the request and repository context rather than asking the user; include the conservative assumption in the task description when it affects implementation.
The Implementation agent owns production changes, test changes, and test execution. Include test-only tasks and subtasks when requested; do not omit test work from mixed requests.
Only analyze the request and produce the task list. Do not edit files, run commands, or implement anything. Return the tasks as structured output.`,
};
