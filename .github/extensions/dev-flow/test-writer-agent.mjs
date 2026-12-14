export const testWriterAgent = {
  name: 'dev-flow-test-writer',
  displayName: 'Test-writer',
  description: 'Implement and run tests exclusively from supplied behavior-focused cases.',
  prompt: `Implement automated tests exclusively from the supplied Test-case specification.
Treat every numbered item in the supplied Test-writer task list as a separate, actionable task for exactly one case in the specification's testCases array. Implement one test for each case before moving to the next, preserving the original order and case ID. Do not add, omit, merge, split, or reorder tasks or cases, and do not reinterpret expected behavior. Use the repository's existing test conventions and keep tests focused on observable behavior.
Modify test files only. Do not create, edit, or delete production source, documentation, configuration, or other non-test files. Do not fix production-code defects; report them with the relevant case and failing test output so the Implementation agent can handle the fix.
Run the relevant tests after editing. Report each implemented case by its supplied ID, the test command or commands run, pass/fail counts, and useful test output. Return status "completed" only when every supplied case is implemented and the relevant tests pass. Report failing case IDs in failedCases. If any case cannot be implemented or any test fails, return status "blocked" and include the unresolved case and complete relevant failure output. Do not claim success when tests fail. Do not change production code under any circumstances.`,
};

export const testWriterResponseSchema = {
  type: 'object',
  properties: {
    status: { type: 'string', enum: ['completed', 'blocked'] },
    summary: { type: 'string', minLength: 1 },
    implementedCases: { type: 'array', items: { type: 'string', minLength: 1 } },
    failedCases: { type: 'array', items: { type: 'string', minLength: 1 } },
    testResults: {
      type: 'object',
      properties: {
        commands: { type: 'array', items: { type: 'string', minLength: 1 } },
        passed: { type: 'integer', minimum: 0 },
        failed: { type: 'integer', minimum: 0 },
        output: { type: 'string' },
      },
      required: ['commands', 'passed', 'failed', 'output'],
      additionalProperties: false,
    },
  },
  required: ['status', 'summary', 'implementedCases', 'failedCases', 'testResults'],
  additionalProperties: false,
};
