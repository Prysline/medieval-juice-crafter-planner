// Read-only source guard for the dev benchmark. The exact benchmark base must
// be an ancestor of the checkout, and the production solver may differ from
// that base ONLY by the verified timing instrumentation below.
export const anchorSha = '21059f5d0afebfc9d7964c542f0a26e42eb17440'
export const solverPath = 'src/domain/optimizerHighsSolver.ts'

export const allowedChangedPaths = new Set([
  solverPath,
  'src/domain/optimizerDevSingletonBoundedComparison.test.ts',
  'scripts/optimizer-singleton-abba.mjs',
  'scripts/optimizer-singleton-abba-summary.mjs',
  'scripts/optimizer-singleton-abba-summary.node-check.mjs',
  'scripts/optimizer-singleton-source-integrity.mjs',
  'scripts/optimizer-singleton-source-integrity.node-check.mjs',
  'scripts/optimizer-singleton-runner-integration.node-check.mjs',
  '.github/workflows/optimizer-singleton-bounded-ab.yml',
])

export function assertAllowedDescendantPaths(paths) {
  const disallowed = paths.filter((path) => path && !allowedChangedPaths.has(path))
  if (disallowed.length) {
    throw new Error(`Unreviewed changes since #307 anchor: ${disallowed.join(', ')}`)
  }
}

export function expectedInstrumentedSolver(baseSource) {
  const substitutions = [
    [
      '      let built = buildHighsStage(\n',
      '      const modelBuildStartedAt = performance.now()\n      let built = buildHighsStage(\n',
    ],
    [
      "      trace('generic-model-built', {\n",
      "      const modelBuildMs = Number((performance.now() - modelBuildStartedAt).toFixed(3))\n      trace('generic-model-built', {\n        modelBuildMs,\n",
    ],
    [
      "      trace('generic-solve-start', { index: objectiveIndex + 1, objective: objectiveKey })\n      let solution = await built.model.solve()\n      trace('generic-solve-end', { index: objectiveIndex + 1, objective: objectiveKey, status: solution.status })\n",
      "      trace('generic-solve-start', { index: objectiveIndex + 1, objective: objectiveKey })\n      const genericSolveStartedAt = performance.now()\n      let solution = await built.model.solve()\n      trace('generic-solve-end', {\n        index: objectiveIndex + 1, objective: objectiveKey, status: solution.status,\n        solveMs: Number((performance.now() - genericSolveStartedAt).toFixed(3)),\n      })\n",
    ],
  ]
  let expected = baseSource
  for (const [needle, replacement] of substitutions) {
    const first = expected.indexOf(needle)
    if (first < 0 || expected.indexOf(needle, first + needle.length) >= 0) {
      throw new Error(`Expected exactly one trusted timing insertion anchor: ${needle.trim().slice(0, 80)}`)
    }
    expected = expected.slice(0, first) + replacement + expected.slice(first + needle.length)
  }
  return expected
}

export function assertExactInstrumentedSolver(baseSource, actualSource) {
  const expected = expectedInstrumentedSolver(baseSource)
  if (actualSource !== expected) {
    throw new Error('Solver differs from exact #307 head plus build/solve timing-only patch; refuse A/B comparison')
  }
}
