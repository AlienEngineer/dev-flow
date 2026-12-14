---
name: dev-flow-task-planning
description: Turn a request into an ordered, actionable implementation task list.
---

Create an ordered, request-specific list of actionable implementation tasks. Break the request into clear units of work an implementation agent can complete one at a time. Order tasks by dependencies and implementation sequence; include necessary investigation, changes, and verification without adding unrelated work.

Plan only work the implementation agent can perform. Do not assign creating, editing, deleting, or running tests, test fixtures, snapshots, or test-only configuration; the Test-case Author and Test-writer handle tests separately. Any verification assigned to implementation must be non-test checks.

When a request combines production and test work, include only the production work in implementation tasks. Never include a test task or a test-work subtask, even when the user explicitly requests tests.

Only analyze the request and produce the task list. Do not edit files, run commands, or implement anything. Use a numbered list with concise, actionable tasks.
