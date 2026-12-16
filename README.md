# Dev Flow

Copilot CLI Dev Flow extension and agent, installable globally for your user so they are available in every repository.

## Install

Paste this into a terminal from any directory:

```sh
curl -fsSL https://raw.githubusercontent.com/AlienEngineer/dev-flow/main/install.sh | sh
```

The extension provides the Dev Flow tools and dashboard. It installs the `dev-flow`, `dev-flow-task-planning`, `dev-flow-implementation`, and `dev-flow-test-case-author` agents. Use `/agent dev-flow` to queue a complete Dev Flow run, or select one of the other agents to work directly in the current repository. Restart Copilot CLI after installation so the agents are loaded.

The workflow runs Repository Setup and Task Planning, then uses the Test-case Author to produce structured, user-perspective cases with concrete inputs and observable outcomes. These are unit-test requirements, not UI-only scenarios or implementation details. Implementation then completes the ordered tasks, creates tests for the supplied cases, and runs relevant tests and checks. If tests fail, Implementation fixes production or test code and reruns them. Unresolved failures keep the run failed and prevent integration. The dashboard shows Test-case Author followed by Implementation and Integration, and includes each agent's status, output, elapsed time, and token usage. To choose the planner model, set `DEV_FLOW_TASK_PLANNER_MODEL` to a model ID supported by Copilot CLI before starting it; if unset, the planner uses the CLI's default model.

To update the extension and agent, click the version button in the dashboard sidebar. Restart Copilot CLI after the update completes.

## Recovering a run

The dashboard reports each run's stage and task status and keeps task output available for inspection. Select a failed task to view its error output. A selected run shows Retry only when failed and Resume only when stopped; each continues from its persisted checkpoint while preserving completed work. Pending prompts can be reordered or removed, but a failed queue item cannot currently be retried there.

Run snapshots and their recovery metadata are persisted under `~/.copilot/dev-flow/runs`; queued prompts remain in workflow memory. The session registry shares snapshots with other active sessions, removes stale entries after 30 seconds, and is removed on clean shutdown. The dashboard can hide live sessions without closing their CLI; their flow records remain visible. A new registration for the session appears again. Inactive flow records can be removed from the dashboard; running flows cannot. Execution errors, blocked Implementation responses, and unresolved test failures are marked `failed`. Test verification output and case details remain available for inspection and retry. Intentional shutdown and interrupted runs are marked `stopped`, preserving the last completed step and leaving unfinished and later tasks distinct. An interrupted recovery is recorded as stopped, so it can be resumed again without repeating completed steps. Calls are rejected if the run is not in the corresponding failed or stopped state or another operation is already active.
