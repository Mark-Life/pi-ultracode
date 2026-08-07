export const meta = {
  name: 'bug-sweep',
  description: 'Parallel bug sweep with independent verification',
  phases: [
    { title: 'Map', detail: 'parallel reviewers scan different areas' },
    { title: 'Verify', detail: 'independent confirmation of each finding' },
  ],
}

const FINDINGS = {
  type: 'object',
  additionalProperties: false,
  required: ['findings'],
  properties: {
    findings: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['file', 'issue', 'severity'],
        properties: {
          file: { type: 'string' },
          issue: { type: 'string' },
          severity: { type: 'string', enum: ['bug', 'risk', 'nit'] },
        },
      },
    },
  },
}

const VERDICT = {
  type: 'object',
  additionalProperties: false,
  required: ['real', 'reason'],
  properties: {
    real: { type: 'boolean' },
    reason: { type: 'string' },
  },
}

phase('Map')
const areas = args?.areas ?? ['api', 'ui', 'database', 'tests']
const mapped = await parallel(
  areas.map((area) => () =>
    agent(`Review the ${area} area of this codebase for concrete bugs. Read the relevant files first.`, {
      label: `map:${area}`,
      phase: 'Map',
      schema: FINDINGS,
      effort: 'medium',
    }),
  ),
)

const findings = mapped.filter(Boolean).flatMap((r) => r.findings ?? [])
log(`Mapped ${findings.length} candidate findings across ${areas.length} areas`)

phase('Verify')
const verified = await parallel(
  findings.map((f, i) => () =>
    agent(`Independently verify this finding by reading the code. Finding: ${JSON.stringify(f)}`, {
      label: `verify:${i}`,
      phase: 'Verify',
      schema: VERDICT,
    }).then((v) => ({ ...f, verdict: v })),
  ),
)

const confirmed = verified.filter(Boolean).filter((f) => f.verdict?.real)
return { total: findings.length, confirmed }
