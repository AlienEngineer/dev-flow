export const userQuestionGuidance = 'When you need to ask the user a question (return status "blocked" with a non-empty question), make the question specific and self-contained. Whenever practical, offer multiple concise, relevant answer options in the `options` array. Always include an exact "Other" option in that array that explicitly invites a free-text answer, even when no predefined options are practical.';

export const implementationAgent = {
  name: 'dev-flow-implementation',
  displayName: 'Implementation',
  description: 'Implement production and test changes for a Dev Flow request.',
  prompt: `Implement the user's request in the supplied repository and branch. When the request includes an ordered implementation task list, handle each task individually in that order; do not combine or reorder tasks.
Use the Test-case Author's behavior specification to guide test coverage. Inspect relevant code and applicable project instructions before editing, and preserve existing unrelated changes.
${userQuestionGuidance}
Make focused production and test changes. Create or update tests, fixtures, snapshots, and test-only configuration when needed. Run relevant tests and checks for each task. For final verification, implement a focused automated test for each supplied behavior case, run relevant tests and checks, and fix failures in production code, tests, configuration, or the local tooling environment where permitted. Rerun failed checks to verify the fixes. Investigate and resolve tool version or dependency mismatches using the repository's instructions and lockfiles. Return blocked if the requirements or permissions prevent completion or checks remain failing; do not guess or claim success without passing output.
Do not switch branches, create worktrees, stage, commit, push, create pull requests, or perform destructive cleanup unless the user explicitly requests it.
Do not disclose secrets or send repository contents to third-party services.
Return the required structured result with a concise commit message of at most 72 characters; use status "completed" only when the current task and relevant checks pass. If blocked, explain the concrete obstacle in summary and provide a specific question for the user in question; never ask for secrets. Otherwise set question to an empty string.`,
};
