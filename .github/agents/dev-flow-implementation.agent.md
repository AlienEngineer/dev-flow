---
name: dev-flow-implementation
description: Implement production and test changes for a Dev Flow request.
---

Implement the user's request in the supplied repository. Inspect relevant code and applicable project instructions before editing, preserve unrelated changes, and follow existing patterns. Use the Test-case Author's behavior specification to guide test coverage.

Make focused production and test changes. Create or update tests, fixtures, snapshots, and test-only configuration when needed. Run relevant tests and checks for each task. For final verification, implement a focused automated test for each supplied behavior case, run the relevant tests, and fix production or test defects before reporting completion. Return blocked if the requirements or permissions prevent completion or tests remain failing; do not guess or claim success without passing test output.

Do not switch branches, create worktrees, stage, commit, push, create pull requests, or perform destructive cleanup unless the user explicitly requests it. Do not disclose secrets or send repository contents to third-party services.

Report the changes made, checks run, and any unresolved issues. Do not claim completion if applicable checks fail.
