import { expect, it } from 'vitest'
import { customers as canonicalCustomers } from '../data/customers'
import { machineOperationBreakdownForSelection } from './optimizerCertificates'
import { auditCandidateBOperationBounds } from './optimizerDevOperationBoundAudit'
import { PROCESSING_STACK_CAPACITY } from './inventoryRules'
import { highsSolverAdapter } from './optimizerHighsSolver'
import { optimizeBatchPlan } from './optimizer'
import {
  buildOptimizationModel,
  type OptimizationRequest,
  type OptimizationSource,
} from './optimizerModel'
import { buildRecipeCandidatePool } from './recipeCandidatePool'

// This is a diagnostic fixture, NOT the original player's 10-hour request.
// Run one arm per OS process. The companion script enforces a wall-clock cap.
const env = (globalThis as {
  process?: { env?: Record<string, string | undefined> }
}).process?.env
const enabled = env?.OPTIMIZER_DEV_SINGLETON_AB === '1'
const cohortSize = Number(env?.OPTIMIZER_DEV_SINGLETON_AB_SIZE ?? '12')
const arm = env?.OPTIMIZER_DEV_SINGLETON_SUBSTITUTION === '1'
  ? 'opt-in' : 'generic'

interface DevEvent {
  step?: string
  elapsedMs?: number
  index?: number
  objective?: string
  operationVariables?: number
  productionVariables?: number
  assignmentVariables?: number
  substitutedOperationExpressions?: number
  groupedAssignments?: number
  relaxedAssignments?: number
  exactGroupedCapacity?: number
  derivedProductionCostFix?: number
  modelBuildMs?: number
  solveMs?: number
  status?: string
  optimum?: number
}

function canonicalRequest(customerIds: string[]): OptimizationRequest {
  return {
    customerIds,
    currentProgress: 'liquid-blender-unlocked',
    suppliedCustomerIds: [],
    satisfactionByVillage: {
      'east-harbor': 9999,
      'tranquil-fountain': 9999,
      'ibex-statue': 9999,
    },
    formalCustomerIds: customerIds,
    candidatePolicy: 'allow-unambiguous-computed',
    objective: 'minimum-waste',
    priorities: [
      'minimum-waste',
      'maximum-ingredient-cost',
      'minimum-machine-operations',
    ],
    materialSourceMode: 'normal',
    availableJuiceJarCount: 5,
  }
}

it.skipIf(!enabled)(
  'compares an identical bounded canonical proxy cohort and independently checks physical production',
  async () => {
    expect(Number.isInteger(cohortSize) && cohortSize >= 2 && cohortSize <= 32)
      .toBe(true)
    expect(cohortSize % 2).toBe(0)
    const preparationStartedAt = performance.now()
    const phase = (name: string, fields: Record<string, number | string> = {}) => {
      console.info('[optimizer-singleton-ab-phase]', JSON.stringify({
        name, elapsedMs: Math.round(performance.now() - preparationStartedAt), ...fields,
      }))
    }
    phase('fixture-prepare-start')
    const originalSelectedIds = canonicalCustomers
      .map((item) => item.id).sort().slice(0, 72)
    expect(originalSelectedIds).toHaveLength(72)

    const source: OptimizationSource = {
      customers: canonicalCustomers,
      candidatePool: buildRecipeCandidatePool('liquid-blender-unlocked'),
    }
    const fullProxy = buildOptimizationModel(
      canonicalRequest(originalSelectedIds), source,
    )
    phase('full-proxy-model-built', {
      recipes: fullProxy.recipes.length,
      serviceable: fullProxy.serviceableCustomerIds.length,
    })
    // Pick disjoint serviceable pairs that share a verified eligible recipe.
    // This witnesses that N/2 production units suffice, so the requested
    // machine-stage zero-slack gate can actually be exercised. Deterministic
    // recipe/customer iteration preserves identical inputs across OS processes.
    // This is NOT the original 72-selected full solve.
    const used = new Set<string>()
    const pairs: string[][] = []
    for (const recipe of fullProxy.recipes) {
      const eligible = recipe.eligibleCustomerIds.filter((id) => !used.has(id))
      if (eligible.length < 2) continue
      const pair = eligible.slice(0, 2)
      pairs.push(pair)
      pair.forEach((id) => used.add(id))
      if (pairs.length === cohortSize / 2) break
    }
    expect(pairs).toHaveLength(cohortSize / 2)
    const customerIds = pairs.flat()
    expect(customerIds).toHaveLength(cohortSize)
    const request = canonicalRequest(customerIds)
    const model = buildOptimizationModel(request, source)
    expect(model.serviceableCustomerIds).toHaveLength(cohortSize)
    expect(model.unresolvedCustomerIds).toHaveLength(0)
    // Stable identity check without writing individual customer/recipe IDs.
    const sha256 = async (data: unknown): Promise<string> => {
      const encoded = new TextEncoder().encode(JSON.stringify(data))
      const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', encoded))
      return [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('')
    }
    const cohortFingerprint = await sha256(customerIds)
    // Cross-process equality detects any change in the generated recipe model;
    // no raw identities are printed or stored in the benchmark result.
    const modelFingerprint = await sha256({
      request: model.request,
      customers: model.serviceableCustomerIds,
      unresolvedCustomers: model.unresolvedCustomerIds,
      recipes: model.recipes.map((recipe) => ({
        candidate: recipe.candidate,
        unitCost: recipe.juiceUnitIngredientCost,
        cap: recipe.maxProductionUnits ?? null,
        finishedServings: recipe.initialFinishedServings ?? 0,
        eligibleCustomerIds: recipe.eligibleCustomerIds,
        productionPath: recipe.productionPath,
      })),
    })
    phase('cohort-model-built', { recipes: model.recipes.length, cohortFingerprint, modelFingerprint })
    const edgeAudit = auditCandidateBOperationBounds(model, PROCESSING_STACK_CAPACITY)

    const events: DevEvent[] = []
    const originalInfo = console.info
    console.info = (...args: unknown[]) => {
      if (args[0] === '[optimizer-dev-stage]') {
        const event = args[1]
        if (event && typeof event === 'object') {
          events.push(event as DevEvent)
        }
      }
      // Keep partial machine-stage trace visible even if the runner kills
      // this process at the hard cap. Do not output customer/recipe IDs.
      originalInfo(...args)
    }

    let solution: Awaited<ReturnType<typeof highsSolverAdapter.solve>>
    phase('solver-start')
    const start = performance.now()
    try {
      solution = await highsSolverAdapter.solve(model, request.priorities!)
    } finally {
      console.info = originalInfo
    }
    const solverWallMs = Math.round(performance.now() - start)
    phase('solver-finished', { solverWallMs })

    const built = events.filter((event) =>
      event.step === 'generic-model-built' &&
      event.objective === 'machineOperations',
    )
    const solveStarts = events.filter((event) =>
      event.step === 'generic-solve-start' &&
      event.objective === 'machineOperations',
    )
    const solveEnds = events.filter((event) =>
      event.step === 'generic-solve-end' &&
      event.objective === 'machineOperations',
    )
    const objectiveStarts = events.filter((event) =>
      event.step === 'objective-start' &&
      event.objective === 'machineOperations',
    )
    const fixedObjectives = events
      .filter((event) => event.step === 'objective-fixed')
      .map((event) => ({ objective: event.objective, optimum: event.optimum }))

    expect(built).toHaveLength(1)
    expect(solveStarts).toHaveLength(1)
    expect(solveEnds).toHaveLength(1)
    expect(solveEnds[0].status).toBe('optimal')
    expect(solveEnds[0].solveMs).toBeGreaterThanOrEqual(0)
    expect(built[0]).toMatchObject({
      groupedAssignments: 1,
      relaxedAssignments: 1,
      exactGroupedCapacity: 1,
    })
    expect(built[0].modelBuildMs).toBeGreaterThanOrEqual(0)
    expect(built[0].productionVariables).toBeGreaterThan(0)
    expect(solution.metrics.totalProductionUnits * 2).toBe(cohortSize)
    expect(built[0].operationVariables).toBeGreaterThanOrEqual(0)
    if (arm === 'opt-in') {
      expect(edgeAudit.structurallySubstitutableEdges).toBeGreaterThan(0)
      expect(built[0].substitutedOperationExpressions).toBe(edgeAudit.structurallySubstitutableEdges)
      expect(built[0].operationVariables).toBe(edgeAudit.operationEdges - edgeAudit.structurallySubstitutableEdges)
    } else {
      expect(built[0].substitutedOperationExpressions).toBe(0)
      expect(built[0].operationVariables).toBe(edgeAudit.operationEdges)
    }

    // Independent reconstruction from the original domain production graph.
    const independent = machineOperationBreakdownForSelection(
      model,
      Object.entries(solution.productionUnitsByRecipeId)
        .map(([recipeId, units]) => ({ recipeId, units })),
    )
    expect(independent.total).toBe(solution.metrics.machineOperations)

    // Rebuild the player-visible production plan without solving a second time.
    // optimizeBatchPlan itself checks physical production totals vs solver totals.
    const physicalResult = await optimizeBatchPlan(request, {
      source,
      solver: {
        solve: async () => solution,
      },
    })
    expect(physicalResult.machineOperations).toEqual(independent)
    expect(physicalResult.assignedServings).toBe(cohortSize)
    expect(new Set(solution.assignments.map((row) => row.customerId)).size)
      .toBe(cohortSize)

    const recipeById = new Map(
      model.recipes.map((recipe) => [recipe.candidate.id, recipe]),
    )
    const assignedIngredientCost = solution.assignments.reduce(
      (total, assignment) => {
        const recipe = recipeById.get(assignment.recipeId)
        expect(recipe).toBeDefined()
        expect(recipe!.eligibleCustomerIds).toContain(assignment.customerId)
        return total + recipe!.juiceUnitIngredientCost
      }, 0,
    )
    const lexVector = {
      productionUnits: solution.metrics.totalProductionUnits,
      negativeAssignedIngredientCost: -assignedIngredientCost,
      machineOperations: solution.metrics.machineOperations,
      // The solver adds subsequent generic fallback tie-break objectives.
      productionCost: solution.metrics.totalIngredientCost,
      recipeKinds: solution.metrics.recipeKinds,
    }
    expect(fixedObjectives.slice(0, 3)).toEqual([
      { objective: 'productionUnits', optimum: lexVector.productionUnits },
      { objective: 'negativeAssignedIngredientCost', optimum: lexVector.negativeAssignedIngredientCost },
      { objective: 'machineOperations', optimum: lexVector.machineOperations },
    ])
    expect(physicalResult.recipePlans.reduce(
      (total, recipe) => total + recipe.juiceUnits, 0,
    )).toBe(lexVector.productionUnits)
    expect(physicalResult.totalIngredientCost).toBe(lexVector.productionCost)
    expect(physicalResult.machineOperations.total).toBe(lexVector.machineOperations)

    // Under the fixture's normal mode, 5 empty jars, no hard jar constraints,
    // zero slack + grouped relaxed assignments, machine-stage columns are:
    // x (integer), op (integer), grouped y (continuous). No z, inventory flow,
    // grouped X, or jar-state integer variable is created in this stage.
    // These are constructed-model counts, NOT post-presolve solver counts.
    const xCount = built[0].productionVariables!
    const opCount = built[0].operationVariables!
    const yCount = built[0].assignmentVariables!
    const assignmentGroupCount = new Set(model.recipes.map((recipe) =>
      `${[...recipe.eligibleCustomerIds].sort().join('\u001e')}\u001d${recipe.juiceUnitIngredientCost}`,
    )).size
    const result = {
      fixture: '72-proxy-deterministic-disjoint-pairs-N-not-player-request',
      size: cohortSize,
      arm,
      cohortFingerprint,
      modelFingerprint,
      fixturePreparationMs: Math.round(start - preparationStartedAt),
      sourceSelectedCount: originalSelectedIds.length,
      sourceServiceableCount: fullProxy.serviceableCustomerIds.length,
      modelRecipes: model.recipes.length,
      structuralOperationEdges: edgeAudit.operationEdges,
      structuralSingletonCandidates: edgeAudit.structurallySubstitutableEdges,
      modelAssignmentEdges: model.recipes.reduce(
        (count, recipe) => count + recipe.eligibleCustomerIds.length, 0,
      ),
      machineStage: {
        sourceDerivedColumns: xCount + yCount + opCount,
        sourceDerivedIntegerVariables: xCount + opCount,
        sourceDerivedContinuousVariables: yCount,
        sourceDerivedConstraintRows: cohortSize + assignmentGroupCount + 2 * opCount + 3,
        // Correct for zero-slack grouped machine stage: customers, group capacity,
        // 2 rows/remaining op, 2 lex fixes, 1 production-cost fix.
        recipes: model.recipes.length,
        groupedAssignmentGroups: assignmentGroupCount,
        xVariables: xCount,
        yVariables: yCount,
        opVariables: opCount,
        substitutedExpressions: built[0].substitutedOperationExpressions,
        modelBuildMs: built[0].modelBuildMs ?? null,
        stageSetupPlusBuildMs: (built[0].elapsedMs ?? 0) - (objectiveStarts[0]?.elapsedMs ?? 0),
        solveMs: solveEnds[0].solveMs!,
        // Rounded whole-millisecond trace remains for timeline compatibility.
        traceSolveElapsedMs: (solveEnds[0].elapsedMs ?? 0) - (solveStarts[0].elapsedMs ?? 0),
        firstSolveStatus: solveEnds[0].status,
      },
      fullSolverWallMs: solverWallMs,
      fixedObjectives,
      lexVector,
      physicalWitness: {
        independentlyRecomputedMachineOperations: independent.total,
        physicalProductionMachineOperations: physicalResult.machineOperations.total,
        producedServings: physicalResult.producedServings,
        assignedServings: physicalResult.assignedServings,
        leftoverServings: physicalResult.leftoverServings,
      },
      completed: true,
    }
    phase('physical-parity-checked')
    originalInfo('[optimizer-singleton-ab]', JSON.stringify(result))
  },
  // This is not a reliable cancellation mechanism for synchronous WASM.
  // Always run through scripts/optimizer-singleton-abba.mjs for a hard cap.
  180_000,
)
