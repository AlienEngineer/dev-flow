# Dev Flow

Copilot CLI Dev Flow extension and agent, installable globally for your user so they are available in every repository.

## Install

Paste this into a terminal from any directory:

```sh
curl -fsSL https://raw.githubusercontent.com/AlienEngineer/dev-flow/main/install.sh | sh
```

The extension provides the Dev Flow tools and dashboard. It installs the `dev-flow`, `dev-flow-task-planning`, `dev-flow-implementation`, and `dev-flow-test-case-author` agents. Use `/agent dev-flow` to queue a complete Dev Flow run, or select one of the other agents to work directly in the current repository. Restart Copilot CLI after installation so the agents are loaded.

The workflow runs Repository Setup and Task Planning, then uses the Test-case Author to produce structured, user-perspective cases with concrete inputs and observable outcomes. These are unit-test requirements, not UI-only scenarios or implementation details. Implementation then completes the ordered tasks, creates tests for the supplied cases, and runs relevant tests and checks. It investigates and fixes failures, including local tool or dependency mismatches, and reruns the checks. Verification gets up to three attempts to repair reported failures. If a requirement is ambiguous, the agents infer a conservative behavior from the request and repository conventions; they do not ask the user what Dev Flow should do. An unresolved obstacle is reported as a failed step, which can be retried from the dashboard. The dashboard shows Test-case Author followed by Implementation and Integration, and includes each agent's status, output, elapsed time, and token usage. To choose the planner model, set `DEV_FLOW_TASK_PLANNER_MODEL` to a model ID supported by Copilot CLI before starting it; if unset, the planner uses the CLI's default model.

To update the extension and agent, click the version button in the dashboard sidebar. Restart Copilot CLI after the update completes.

Repository Setup derives a branch name locally from the request and a unique run ID; it does not start a Copilot session to name the branch. It uses your `cw` and `sw` worktree functions, loaded through an interactive `zsh`. It reuses an existing bare repository, including when launched from one of its linked worktrees; otherwise, `cw` creates an isolated bare clone under `~/.copilot/dev-flow/worktrees`. Setup pins the task branch to the fetched origin default commit, then calls `sw` to switch or create its worktree. Missing functions and command failures are reported without falling back to direct Git worktree creation. Define the functions and their dependencies (including `aw` and `z`) in your interactive shell configuration.

## Recovering a run

The dashboard reports each run's stage and task status and keeps task output available for inspection. Failed runs offer Retry, and stopped runs offer Resume. Pending prompts can be reordered or removed.

Run snapshots and their recovery metadata are persisted under `~/.copilot/dev-flow/runs`; queued prompts remain in workflow memory. The session registry shares snapshots with other active sessions, removes stale entries after 30 seconds, and is removed on clean shutdown. The dashboard can hide live sessions without closing their CLI; their flow records remain visible. A new registration for the session appears again. Inactive flow records can be removed from the dashboard; running flows cannot. Test verification output and case details remain available for inspection. Intentional shutdown and interrupted runs are marked `stopped`, preserving the last completed step and leaving unfinished and later tasks distinct. An interrupted recovery is recorded as stopped, so it can be resumed again without repeating completed steps.
