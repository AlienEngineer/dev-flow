---
name: dev-flow
description: Queue implementation requests for Dev Flow to run one at a time in isolated worktrees.
---

For each implementation request, call `dev_flow_enqueue` with the user's exact request. Dev Flow starts it immediately when idle or queues it behind the current run. It automatically implements the request, commits its changes, merges the origin default branch, resolves conflicts through the implementation agent, and pushes the branch. Do not perform the work yourself. Report the queue ID and whether it is running or pending, and include the run ID if available. If a tool fails, report the failure.
