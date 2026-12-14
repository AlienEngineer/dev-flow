# Dev Flow

Copilot CLI Dev Flow extension and agent, installable globally for your user so they are available in every repository.

## Install

Paste this into a terminal from any directory:

```sh
curl -fsSL https://raw.githubusercontent.com/AlienEngineer/dev-flow/main/install.sh | sh
```

The extension provides the Dev Flow tools and dashboard. It installs the `dev-flow`, `dev-flow-task-planning`, `dev-flow-implementation`, `dev-flow-test-case-author`, and `dev-flow-test-writer` agents. Use `/agent dev-flow` to queue a complete Dev Flow run, or select one of the other agents to work directly in the current repository. Restart Copilot CLI after installation so the agents are loaded.

The workflow runs Repository Setup and Task Planning, then starts the Test-case Author and Implementation agents concurrently. Task Planning creates an ordered, request-specific list, which Implementation completes one task at a time using production-code changes only; it never creates, edits, or runs tests. Test-case Author produces structured, user-perspective cases with concrete inputs and observable outcomes. These are unit-test requirements, not UI-only scenarios or implementation details. After both parallel agents finish, Test-writer receives the complete case specification, changes test files only, and runs the relevant tests. If tests fail, Implementation receives the failing case and test output and owns the production-code fix; Test-writer then reruns the tests. Unresolved failures keep the run failed and prevent integration. The dashboard shows Test-case Author and Implementation as parallel steps, followed by Test-writer and Integration, and includes each agent's status, output, elapsed time, and token usage. To choose the planner model, set `DEV_FLOW_TASK_PLANNER_MODEL` to a model ID supported by Copilot CLI before starting it; if unset, the planner uses the CLI's default model.

Task Planning excludes test work from implementation tasks. If a test-only task is nevertheless assigned, Implementation skips it; for mixed tasks, it handles only the production work. Skipped tasks remain visible in the dashboard.

To update the extension and agent, click the version button in the dashboard sidebar. Restart Copilot CLI after the update completes.

## Recovering a run

The dashboard reports each run's stage and task status and keeps task output available for inspection. Select a failed task to view its error output. A selected run shows Retry only when failed and Resume only when stopped; each continues from its persisted checkpoint while preserving completed work. Pending prompts can be reordered or removed, but a failed queue item cannot currently be retried there.

Run snapshots and their recovery metadata are persisted under `~/.copilot/dev-flow/runs`; queued prompts remain in workflow memory. The session registry separately shares snapshots with other active sessions and is removed on clean shutdown. Execution errors, blocked Implementation responses, and unresolved Test-writer failures are marked `failed`. Test-writer failure output and case details remain available for inspection and retry. Intentional shutdown and interrupted runs are marked `stopped`, preserving the last completed step and leaving unfinished and later tasks distinct. An interrupted recovery is recorded as stopped, so it can be resumed again without repeating completed steps. Calls are rejected if the run is not in the corresponding failed or stopped state or another operation is already active.
