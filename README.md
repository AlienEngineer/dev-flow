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

## Recovering a run

The dashboard reports each run's stage and task status and keeps task output available for inspection. Select a failed task to view its error output. A selected run shows Retry only when failed and Resume only when stopped; each continues from its persisted checkpoint while preserving completed work. Pending prompts can be reordered or removed, but a failed queue item cannot currently be retried there.

Run snapshots and their recovery metadata are persisted under `~/.copilot/dev-flow/runs`; queued prompts remain in workflow memory. The session registry separately shares snapshots with other active sessions and is removed on clean shutdown. Execution errors are marked `failed`; an implementation agent response of `blocked` is also raised as an error and recorded as `failed`. Intentional shutdown and interrupted runs are marked `stopped`, preserving the last completed step and leaving unfinished and later tasks distinct. An interrupted recovery is recorded as stopped, so it can be resumed again without repeating completed steps. Calls are rejected if the run is not in the corresponding failed or stopped state or another operation is already active.
