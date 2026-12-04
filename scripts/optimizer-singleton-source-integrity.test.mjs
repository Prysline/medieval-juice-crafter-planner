import test from 'node:test'
import assert from 'node:assert/strict'
import {
  expectedInstrumentedSolver,
  assertExactInstrumentedSolver,
  assertAllowedDescendantPaths,
} from './optimizer-singleton-source-integrity.mjs'

const trustedBase = [
  'export const f = async () => {',
  '      let built = buildHighsStage(',
  '        stageDomain,',
  '      )',
  "      trace('generic-model-built', {",
  '        objective: objectiveKey,',
  '      })',
  "      trace('generic-solve-start', { index: objectiveIndex + 1, objective: objectiveKey })",
  '      let solution = await built.model.solve()',
  "      trace('generic-solve-end', { index: objectiveIndex + 1, objective: objectiveKey, status: solution.status })",
  '}',
  '',
].join('\n')

test('accepts only exact timing instrumentation on top of original #307 source', () => {
  const actual = expectedInstrumentedSolver(trustedBase)
  assert.match(actual, /const modelBuildStartedAt = performance.now\(\)/)
  assert.match(actual, /const genericSolveStartedAt = performance.now\(\)/)
  assert.doesNotThrow(() => assertExactInstrumentedSolver(trustedBase, actual))
})

test('refuses uninstrumented or semantically altered optimizer implementation', () => {
  assert.throws(() => assertExactInstrumentedSolver(trustedBase, trustedBase), /Solver differs/)
  const actual = expectedInstrumentedSolver(trustedBase)
  assert.throws(() => assertExactInstrumentedSolver(trustedBase, actual.replace(
    'await built.model.solve()', 'await anotherModel.solve()')),
  /Solver differs/)
})

test('refuses missing or duplicated patch anchors in original head', () => {
  assert.throws(() => expectedInstrumentedSolver('export const placeholder = null'), /exactly one/)
  assert.throws(() => expectedInstrumentedSolver(trustedBase.replace(
    '      let built = buildHighsStage(\n',
    '      let built = buildHighsStage(\n      let built = buildHighsStage(\n')),
  /exactly one/)
})

test('limits descendant changes to experiment artifacts and timing patch', () => {
  assert.doesNotThrow(() => assertAllowedDescendantPaths([
    'src/domain/optimizerHighsSolver.ts',
    'src/domain/optimizerDevSingletonBoundedComparison.test.ts',
    '.github/workflows/optimizer-singleton-bounded-ab.yml',
  ]))
  assert.throws(() => assertAllowedDescendantPaths(['src/domain/optimizer.ts']), /Unreviewed changes/)
})
