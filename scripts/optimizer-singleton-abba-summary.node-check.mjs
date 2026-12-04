import test from 'node:test'
import assert from 'node:assert/strict'
import { summarizeCohort } from './optimizer-singleton-abba-summary.mjs'

const fake = (sequence, arm, { optInMs = 8, genericMs = 10, fingerprint = 'model-A',
  substituted = arm === 'opt-in' ? 2 : 0, status = 'optimal' } = {}) => {
  const opVariables = 10 - substituted
  const stage = {
    firstSolveStatus: status, sourceDerivedIntegerVariables: 5 + opVariables,
    sourceDerivedColumns: 5 + 7 + opVariables, sourceDerivedContinuousVariables: 7,
    sourceDerivedConstraintRows: 8 + 3 + 2 * opVariables + 3,
    xVariables: 5, yVariables: 7, opVariables,
    groupedAssignmentGroups: 3, substitutedExpressions: substituted,
    modelBuildMs: 3, solveMs: arm === 'generic' ? genericMs : optInMs,
  }
  return {
    sequence, arm, size: 8, outcome: 'completed',
    measured: {
      completed: true, size: 8, arm, cohortFingerprint: 'cohort-A',
      modelFingerprint: fingerprint,
      machineStage: stage,
      lexVector: { productionUnits: 4, negativeAssignedIngredientCost: -20, machineOperations: 9 },
      physicalWitness: { independentlyRecomputedMachineOperations: 9,
        physicalProductionMachineOperations: 9, assignedServings: 8 },
    },
  }
}
const baseline = () => [fake(1, 'generic'), fake(2, 'opt-in'), fake(3, 'opt-in'), fake(4, 'generic')]

test('ABBA completed, identical cohort/model, lex vector and physical parity', () => {
  const out = summarizeCohort(8, baseline())
  assert.equal(out.parityVerifiedForReturnedSolutions, true)
  assert.equal(out.eligibilityGateExercised, true)
  assert.equal(out.sourceDerivedIntegerVariableReduction, 2)
  assert.equal(out.sourceDerivedConstraintRowReduction, 4)
  assert.equal(out.optInOverGenericRuntimeRatio, 0.8)
  assert.deepEqual(out.comparisonIssues, [])
})
test('a killed process is not infeasible or proof of parity', () => {
  const runs = baseline()
  runs[2] = { ...runs[2], outcome: 'hard-wall-timeout-not-infeasible', lastPhase: { name: 'solver-start' } }
  const out = summarizeCohort(8, runs)
  assert.equal(out.parityVerifiedForReturnedSolutions, false)
  assert.equal(out.optInOverGenericRuntimeRatio, null)
  assert.equal(out.timeoutOrFailurePhases[0].lastPhase.name, 'solver-start')
})
test('detects differences in generated recipe model even with same customer ids', () => {
  const runs = baseline()
  runs[1] = fake(2, 'opt-in', { fingerprint: 'model-B' })
  const out = summarizeCohort(8, runs)
  assert.equal(out.parityVerifiedForReturnedSolutions, false)
  assert.ok(out.comparisonIssues.includes('different-input-or-lexicographic-objectives'))
})
test('rejects claimed comparison when opt-in was not exercised', () => {
  const runs = baseline()
  runs[1] = fake(2, 'opt-in', { substituted: 0 })
  runs[2] = fake(3, 'opt-in', { substituted: 0 })
  const out = summarizeCohort(8, runs)
  assert.equal(out.parityVerifiedForReturnedSolutions, false)
  assert.ok(out.comparisonIssues.includes('substitution-not-exercised-or-model-not-comparable'))
})
test('rejects changed physical witness and nonoptimal stage', () => {
  const runs = baseline()
  runs[0].measured.physicalWitness.physicalProductionMachineOperations = 10
  runs[1].measured.machineStage.firstSolveStatus = 'time_limit'
  const out = summarizeCohort(8, runs)
  assert.equal(out.parityVerifiedForReturnedSolutions, false)
  assert.ok(out.comparisonIssues.includes('physical-witness-mismatch-1'))
  assert.ok(out.comparisonIssues.includes('nonoptimal-machine-stage-2'))
})
test('rejects incomplete arm order and unexpected model reduction', () => {
  const runs = baseline()
  runs[0].arm = 'opt-in'
  runs[3].measured.machineStage.opVariables += 1
  const out = summarizeCohort(8, runs)
  assert.equal(out.parityVerifiedForReturnedSolutions, false)
  assert.ok(out.comparisonIssues.includes('missing-or-invalid-ABBA-order'))
  assert.ok(out.comparisonIssues.some((issue) => issue.includes('model-count-inconsistency')))
})

test('fast arms are not automatically interpreted as proven speedup', () => {
  const out = summarizeCohort(8, baseline())
  assert.equal(out.timingInterpretation, 'too-fast-to-interpret')
  assert.deepEqual(out.genericBuildPlusSolveSamplesMs, [13, 13])
  assert.deepEqual(out.optInBuildPlusSolveSamplesMs, [11, 11])
  assert.ok(out.optInOverGenericBuildPlusSolveRatio > 0)
})

test('a substantial win on both individual opt-in samples is only directional', () => {
  const runs = baseline()
  runs[0].measured.machineStage.solveMs = 750
  runs[3].measured.machineStage.solveMs = 700
  runs[1].measured.machineStage.solveMs = 440
  runs[2].measured.machineStage.solveMs = 470
  const out = summarizeCohort(8, runs)
  assert.equal(out.parityVerifiedForReturnedSolutions, true)
  assert.equal(out.timingInterpretation, 'directional-benefit-needs-larger-fixture')
})

test('a slower opt-in cannot be misidentified as a performance win', () => {
  const runs = baseline()
  runs[0].measured.machineStage.solveMs = 700
  runs[3].measured.machineStage.solveMs = 720
  runs[1].measured.machineStage.solveMs = 1100
  runs[2].measured.machineStage.solveMs = 1000
  const out = summarizeCohort(8, runs)
  assert.equal(out.timingInterpretation, 'directional-regression-needs-confirmation')
  assert.equal(out.optInOverGenericRuntimeRatio > 1, true)
})
