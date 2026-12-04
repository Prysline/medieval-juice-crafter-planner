// Diagnostic-only, pure summary logic. No solver or repository mutation.
const expectedOrder = ['generic', 'opt-in', 'opt-in', 'generic']
const average = (values) => values.reduce((sum, value) => sum + value, 0) / values.length
const finiteNonnegative = (value) => typeof value === 'number' && Number.isFinite(value) && value >= 0

export function summarizeCohort(size, runs) {
  const failures = []
  const chronological = [...runs].sort((a, b) => a.sequence - b.sequence)
  if (chronological.length !== 4 || chronological.some((run, index) =>
    run.sequence !== index + 1 || run.arm !== expectedOrder[index] || run.size !== size
  )) failures.push('missing-or-invalid-ABBA-order')
  const allFourCompleted = chronological.length === 4 && chronological.every((run) =>
    run.outcome === 'completed' && run.measured?.completed === true
  )
  if (!allFourCompleted) failures.push('one-or-more-arms-unresolved')
  const completeRuns = chronological.filter((run) => run.outcome === 'completed' && run.measured?.completed === true)
  for (const run of completeRuns) {
    const m = run.measured
    const stage = m.machineStage
    const witness = m.physicalWitness
    if (!stage || !witness || !m.lexVector || !m.modelFingerprint || !m.cohortFingerprint) {
      failures.push(`missing-validation-fields-arm-${run.sequence}`)
      continue
    }
    if (m.arm !== run.arm || m.size !== size) failures.push(`arm-or-size-mismatch-${run.sequence}`)
    if (stage.firstSolveStatus !== 'optimal') failures.push(`nonoptimal-machine-stage-${run.sequence}`)
    if (!finiteNonnegative(stage.solveMs) || !finiteNonnegative(stage.modelBuildMs)) {
      failures.push(`invalid-timing-${run.sequence}`)
    }
    if (witness.independentlyRecomputedMachineOperations !== witness.physicalProductionMachineOperations ||
        witness.physicalProductionMachineOperations !== m.lexVector.machineOperations ||
        witness.assignedServings !== size) failures.push(`physical-witness-mismatch-${run.sequence}`)
    if (!Number.isInteger(stage.sourceDerivedIntegerVariables) ||
        !Number.isInteger(stage.sourceDerivedConstraintRows) ||
        !Number.isInteger(stage.sourceDerivedColumns) ||
        !Number.isInteger(stage.substitutedExpressions) ||
        stage.substitutedExpressions < 0) failures.push(`invalid-constructed-model-count-${run.sequence}`)
    if (stage.sourceDerivedIntegerVariables !== stage.xVariables + stage.opVariables ||
        stage.sourceDerivedColumns !== stage.xVariables + stage.yVariables + stage.opVariables ||
        stage.sourceDerivedContinuousVariables !== stage.yVariables ||
        stage.sourceDerivedConstraintRows !== size + stage.groupedAssignmentGroups + 2 * stage.opVariables + 3) {
      failures.push(`model-count-inconsistency-${run.sequence}`)
    }
  }
  if (completeRuns.length === 4) {
    const [baseline] = completeRuns.map((run) => run.measured)
    for (const run of completeRuns) {
      const value = run.measured
      if (value.cohortFingerprint !== baseline.cohortFingerprint ||
          value.modelFingerprint !== baseline.modelFingerprint ||
          JSON.stringify(value.lexVector) !== JSON.stringify(baseline.lexVector)) {
        failures.push('different-input-or-lexicographic-objectives')
        break
      }
    }
    const stages = completeRuns.map((run) => run.measured.machineStage)
    if (stages.every(Boolean)) {
      const generic = [stages[0], stages[3]]
      const optIn = [stages[1], stages[2]]
      const substituted = optIn[0].substitutedExpressions
      if (!(substituted > 0) || optIn.some((stage) => stage.substitutedExpressions !== substituted) ||
          generic.some((stage) => stage.substitutedExpressions !== 0) ||
          !stages.every((stage) => stage.xVariables === stages[0].xVariables &&
            stage.yVariables === stages[0].yVariables &&
            stage.groupedAssignmentGroups === stages[0].groupedAssignmentGroups)) {
        failures.push('substitution-not-exercised-or-model-not-comparable')
      }
      if (generic.some((stage) => stage.opVariables !== generic[0].opVariables) ||
          optIn.some((stage) => stage.opVariables !== optIn[0].opVariables) ||
          generic[0].opVariables - optIn[0].opVariables !== substituted ||
          generic[0].sourceDerivedConstraintRows - optIn[0].sourceDerivedConstraintRows !== 2 * substituted) {
        failures.push('unexpected-substitution-reduction')
      }
    }
  }
  const accepted = allFourCompleted && failures.length === 0
  const selected = (arm, key) => completeRuns.filter((run) => run.arm === arm)
    .map((run) => run.measured.machineStage?.[key])
  const samples = (arm, key) => {
    if (!accepted) return []
    const values = selected(arm, key)
    return values.length === 2 && values.every(finiteNonnegative) ? values : []
  }
  const genericSolveSamplesMs = samples('generic', 'solveMs')
  const optInSolveSamplesMs = samples('opt-in', 'solveMs')
  const genericBuildSamplesMs = samples('generic', 'modelBuildMs')
  const optInBuildSamplesMs = samples('opt-in', 'modelBuildMs')
  const combinedSamples = (build, solve) =>
    build.length === 2 && solve.length === 2 ? build.map((value, i) => value + solve[i]) : []
  const genericBuildPlusSolveSamplesMs = combinedSamples(genericBuildSamplesMs, genericSolveSamplesMs)
  const optInBuildPlusSolveSamplesMs = combinedSamples(optInBuildSamplesMs, optInSolveSamplesMs)
  const genericMean = genericSolveSamplesMs.length ? average(genericSolveSamplesMs) : null
  const optInMean = optInSolveSamplesMs.length ? average(optInSolveSamplesMs) : null
  // Two samples per arm can only support a directional signal. Tiny solves
  // are classified as too fast even if their arithmetic ratio looks dramatic.
  const timingInterpretation = !accepted ? 'invalid-or-unresolved'
    : Math.min(...genericSolveSamplesMs) < 100 ? 'too-fast-to-interpret'
    : Math.max(...optInSolveSamplesMs) <= 0.8 * Math.min(...genericSolveSamplesMs)
      ? 'directional-benefit-needs-larger-fixture'
      : Math.min(...optInSolveSamplesMs) >= 1.2 * Math.max(...genericSolveSamplesMs)
        ? 'directional-regression-needs-confirmation'
        : 'no-clear-machine-stage-benefit'
  const genericModel = accepted ? chronological[0].measured.machineStage : null
  const optInModel = accepted ? chronological[1].measured.machineStage : null
  return {
    size,
    allFourCompleted,
    parityVerifiedForReturnedSolutions: accepted,
    eligibilityGateExercised: accepted && optInModel.substitutedExpressions > 0,
    comparisonIssues: [...new Set(failures)],
    sourceDerivedIntegerVariableReduction: accepted
      ? genericModel.sourceDerivedIntegerVariables - optInModel.sourceDerivedIntegerVariables : null,
    sourceDerivedConstraintRowReduction: accepted
      ? genericModel.sourceDerivedConstraintRows - optInModel.sourceDerivedConstraintRows : null,
    genericMachineSolveSamplesMs: genericSolveSamplesMs,
    optInMachineSolveSamplesMs: optInSolveSamplesMs,
    genericModelBuildSamplesMs: genericBuildSamplesMs,
    optInModelBuildSamplesMs: optInBuildSamplesMs,
    genericBuildPlusSolveSamplesMs,
    optInBuildPlusSolveSamplesMs,
    timingInterpretation,
    genericMeanMachineSolveMs: genericMean,
    optInMeanMachineSolveMs: optInMean,
    genericMeanModelBuildMs: genericBuildSamplesMs.length ? average(genericBuildSamplesMs) : null,
    optInMeanModelBuildMs: optInBuildSamplesMs.length ? average(optInBuildSamplesMs) : null,
    // At only 2 repeats / arm this is a directional measurement, NOT stable proof of speedup.
    optInOverGenericRuntimeRatio:
      genericMean !== null && genericMean > 0 && optInMean !== null ? optInMean / genericMean : null,
    optInOverGenericBuildPlusSolveRatio:
      genericBuildPlusSolveSamplesMs.length && optInBuildPlusSolveSamplesMs.length &&
      average(genericBuildPlusSolveSamplesMs) > 0
        ? average(optInBuildPlusSolveSamplesMs) / average(genericBuildPlusSolveSamplesMs) : null,
    timeoutOrFailurePhases: chronological.filter((run) => run.outcome !== 'completed')
      .map((run) => ({ arm: run.arm, sequence: run.sequence, outcome: run.outcome, lastPhase: run.lastPhase })),
  }
}
