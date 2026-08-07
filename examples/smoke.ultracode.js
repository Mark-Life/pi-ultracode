export const meta = {
  name: 'smoke',
  description: 'Cheap end-to-end smoke test: two tiny agents in parallel with structured output',
  phases: [{ title: 'Ask', detail: 'two trivial no-tool agents return one word each' }],
}

const ANSWER = {
  type: 'object',
  additionalProperties: false,
  required: ['word'],
  properties: {
    word: { type: 'string' },
  },
}

phase('Ask')
const words = ['ping', 'pong']
const results = await parallel(
  words.map((w) => () =>
    agent(`Return the single word "${w}".`, {
      label: `ask:${w}`,
      schema: ANSWER,
      tools: [],
      effort: 'minimal',
    }),
  ),
)

const got = results.filter(Boolean)
log(`got ${got.length}/${words.length} answers`)

return { words: got.map((r) => r.word) }
