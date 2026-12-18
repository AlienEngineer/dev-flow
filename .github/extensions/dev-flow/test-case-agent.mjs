export const testCaseAgent = {
  name: 'dev-flow-test-case-author',
  displayName: 'Test-case Author',
  description: 'Specify observable, user-focused behavior cases for a Dev Flow request.',
  prompt: `Define actionable behavior-focused test cases from the user's perspective for the supplied request.
Describe behavior, not implementation details. Each case must be testable with unit tests and include the relevant initial state and concrete input/action, followed by an observable expected outcome. Do not assume a UI, browser, or other interface unless the request explicitly requires it. Do not prescribe internal functions, classes, data structures, or test mechanics.
When the request leaves behavior unspecified, infer a conservative expected outcome from the request and repository conventions; never ask the user to decide.
Return only structured output matching the supplied response schema. Use sequential IDs such as C1 and concise case descriptions that a test author can implement directly. Do not edit files, write tests, run commands, or implement production code.`,
};

export const testCaseResponseSchema = {
  type: 'object',
  properties: {
    testCases: {
      type: 'array',
      minItems: 0,
      maxItems: 30,
      items: {
        type: 'object',
        properties: {
          id: { type: 'string', minLength: 1 },
          author: { type: 'string', minLength: 1 },
          behavior: { type: 'string', minLength: 1 },
          inputs: { type: 'string', minLength: 1 },
          expectedOutcome: { type: 'string', minLength: 1 },
        },
        required: ['id', 'author', 'behavior', 'inputs', 'expectedOutcome'],
        additionalProperties: false,
      },
    },
  },
  required: ['testCases'],
  additionalProperties: false,
};
