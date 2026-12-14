# Dev Flow

Copilot CLI Dev Flow extension and agent, installable globally for your user so they are available in every repository.

## Install

Paste this into a terminal from any directory:

```sh
curl -fsSL https://raw.githubusercontent.com/AlienEngineer/dev-flow/main/install.sh | sh
```

The extension provides the Dev Flow tools and dashboard. The `dev-flow` agent routes implementation requests to those tools. After restarting Copilot CLI, select the agent with `/agent dev-flow`.

The workflow runs Repository Setup, Task Planning, Implementation, then Integration. Task Planning creates an ordered, request-specific list, which Implementation completes one task at a time; the dashboard shows the generated implementation tasks. To choose the planner model, set `DEV_FLOW_TASK_PLANNER_MODEL` to a model ID supported by Copilot CLI before starting it; if unset, the planner uses the CLI's default model.

To update the extension and agent, click the version button in the dashboard sidebar. Restart Copilot CLI after the update completes.
