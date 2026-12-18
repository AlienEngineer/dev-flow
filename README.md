# Dev Flow

Copilot CLI Dev Flow extension and agent, installable globally for your user so they are available in every repository.

## Install

Paste this into a terminal from any directory:

```sh
curl -fsSL https://raw.githubusercontent.com/AlienEngineer/dev-flow/main/install.sh | sh
```

The extension provides the Dev Flow tools and dashboard. It installs the `dev-flow`, `dev-flow-task-planning`, `dev-flow-implementation`, and `dev-flow-test-case-author` agents. Use `/agent dev-flow` to queue a complete Dev Flow run, or select one of the other agents to work directly in the current repository. Restart Copilot CLI after installation so the agents are loaded.

The workflow runs Repository Setup and Task Planning, then uses the Test-case Author to produce structured, user-perspective cases with concrete inputs and observable outcomes. These are unit-test requirements, not UI-only scenarios or implementation details. Implementation then completes the ordered tasks, creates tests for the supplied cases, and runs relevant tests and checks. It investigates and fixes failures, including local tool or dependency mismatches, and reruns the checks. Verification gets up to three attempts to repair reported failures. If it needs a decision or cannot resolve an obstacle, the flow waits for your input instead of proceeding to integration. The dashboard shows Test-case Author followed by Implementation and Integration, and includes each agent's status, output, elapsed time, and token usage. To choose the planner model, set `DEV_FLOW_TASK_PLANNER_MODEL` to a model ID supported by Copilot CLI before starting it; if unset, the planner uses the CLI's default model.

To update the extension and agent, click the version button in the dashboard sidebar. Restart Copilot CLI after the update completes.

## Recovering a run

The dashboard reports each run's stage and task status and keeps task output available for inspection. When a flow needs input, its dashboard displays the obstacle and a question. Answer there to continue from the same checkpoint; the queue waits until that flow completes. For a live flow, use the dashboard of the session running it. Answers are saved in the run record: do not include passwords, tokens, or other secrets. Previously failed runs still offer Retry, and stopped runs offer Resume. Pending prompts can be reordered or removed.

Run snapshots and their recovery metadata are persisted under `~/.copilot/dev-flow/runs`; queued prompts remain in workflow memory. Waiting questions survive a restart and can be answered in a new session. The session registry shares snapshots with other active sessions, removes stale entries after 30 seconds, and is removed on clean shutdown. The dashboard can hide live sessions without closing their CLI; their flow records remain visible. A new registration for the session appears again. Inactive flow records can be removed from the dashboard; running or waiting flows cannot. Test verification output and case details remain available for inspection. Intentional shutdown and interrupted runs are marked `stopped`, preserving the last completed step and leaving unfinished and later tasks distinct. An interrupted recovery is recorded as stopped, so it can be resumed again without repeating completed steps.
