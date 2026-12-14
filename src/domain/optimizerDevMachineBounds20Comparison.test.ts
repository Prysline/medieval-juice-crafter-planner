import { expect, it } from 'vitest'
import { customers as canonicalCustomers } from '../data/customers'
import { machineOperationBreakdownForSelection } from './optimizerCertificates'
import { auditCandidateBOperationBounds } from './optimizerDevOperationBoundAudit'
import { PROCESSING_STACK_CAPACITY } from './inventoryRules'
import { zeroSlackKindsProjectionSolverAdapter, zeroSlackMachineBoundSolverAdapter } from './optimizerHighsSolver'
import { auditZeroSlackMachineBounds } from './optimizerDevZeroSlackMachineBoundAudit'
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
const enabled = env?.OPTIMIZER_DEV_MACHINE_BOUNDS20_AB === '1'
const cohortSize = 20
const arm = env?.OPTIMIZER_DEV_MACHINE_BOUNDS20_ARM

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
  fixedObjectives?: number
  proof?: string
  recipes?: number
  usageVariables?: number
  assignments?: number
  reason?: string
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
  'compares machine bounds only on the pinned historical 20-customer proxy',
  async () => {
    expect(['structure','control','candidate']).toContain(arm)
    const preparationStartedAt = performance.now()
    const phase = (name: string, fields: Record<string, unknown> = {}) => {
      console.info('[optimizer-machine-bounds20-ab-phase]', JSON.stringify({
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
    const fingerprintModel = (domain: typeof model) => sha256({
      request: domain.request,
      customers: domain.serviceableCustomerIds,
      unresolvedCustomers: domain.unresolvedCustomerIds,
      recipes: domain.recipes.map(recipe => ({
        candidate: recipe.candidate,
        unitCost: recipe.juiceUnitIngredientCost,
        cap: recipe.maxProductionUnits ?? null,
        finishedServings: recipe.initialFinishedServings ?? 0,
        eligibleCustomerIds: recipe.eligibleCustomerIds,
        productionPath: recipe.productionPath,
      })),
    })
    const modelFingerprint = await fingerprintModel(model)
    expect(cohortFingerprint).toBe('4c0c35d6a26d412b21036533917df6c1371abc0c5cada3063cb01969a0b0885a')
    expect(modelFingerprint).toBe('1ba210cfa2eb12f7b3049174f61370387d2b107cf5445991588f45a763d84066')
    const historicalIds = customerIds.slice(0,12)
    const historicalModel = buildOptimizationModel(canonicalRequest(historicalIds),source)
    const nested12CohortFingerprint = await sha256(historicalIds)
    const nested12ModelFingerprint = await fingerprintModel(historicalModel)
    expect(nested12CohortFingerprint).toBe('7d0a32ae869c94a703f4e6e6d9c23928595c6d5d0c3b4ec35407afa6c6557403')
    expect(nested12ModelFingerprint).toBe('0944a3adfee452d086ab1c6d8e067bc844aec118357238c4aeb5d3cbcd896129')
    expect(historicalModel.recipes).toHaveLength(6068)
    expect(auditCandidateBOperationBounds(historicalModel,PROCESSING_STACK_CAPACITY).operationEdges).toBe(12402)
    const nested16Ids = customerIds.slice(0,16)
    const nested16Model = buildOptimizationModel(canonicalRequest(nested16Ids),source)
    const nested16CohortFingerprint = await sha256(nested16Ids)
    const nested16ModelFingerprint = await fingerprintModel(nested16Model)
    expect(nested16CohortFingerprint).toBe('7d50f808291453c2bc40a2375f22a071349a36e647c9c5c028d93bd6fbd07699')
    expect(nested16ModelFingerprint).toBe('c7ee6cbef77abdb55d82a272c5b52b19163f803950d3a39c772a670e2c2b481b')
    expect(nested16Model.recipes).toHaveLength(6068)
    expect(auditCandidateBOperationBounds(nested16Model,PROCESSING_STACK_CAPACITY).operationEdges).toBe(12402)
    expect(nested16Model.recipes.reduce((s,r)=>s+r.eligibleCustomerIds.length,0)).toBe(21875)
    const nested16Groups = new Map<string,number>()
    for (const recipe of nested16Model.recipes) {
      const eligible = [...recipe.eligibleCustomerIds].sort()
      nested16Groups.set(JSON.stringify([eligible,recipe.juiceUnitIngredientCost]),eligible.length)
    }
    expect(nested16Groups.size).toBe(476)
    expect([...nested16Groups.values()].reduce((s,n)=>s+n,0)).toBe(2185)
    expect(cohortFingerprint).not.toBe(nested16CohortFingerprint)
    expect(modelFingerprint).not.toBe(nested16ModelFingerprint)
    expect(cohortFingerprint).not.toBe(nested12CohortFingerprint)
    expect(modelFingerprint).not.toBe(nested12ModelFingerprint)
    expect(new Set(customerIds).size).toBe(cohortSize)
    expect([...model.serviceableCustomerIds].sort()).toEqual([...customerIds].sort())
    const groups = new Map<string,number>()
    const recipeIds = new Set<string>()
    let originalAssignmentVariables = 0
    // Index = eligible customer count; value = recipe/group count.
    // Customer degrees are sorted, so no identities appear in the artifact.
    const recipeEligibilityHistogram = Array<number>(cohortSize+1).fill(0)
    const groupEligibilityHistogram = Array<number>(cohortSize+1).fill(0)
    const customerDegrees = new Map(customerIds.map(id=>[id,0]))
    const customerGroupDegrees = new Map(customerIds.map(id=>[id,0]))
    const groupEligibleCustomers = new Map<string,string[]>()
    for (const recipe of model.recipes) {
      expect(recipeIds.has(recipe.candidate.id)).toBe(false)
      recipeIds.add(recipe.candidate.id)
      expect(recipe.maxProductionUnits).toBeUndefined()
      expect(recipe.initialFinishedServings ?? 0).toBe(0)
      expect(Number.isSafeInteger(recipe.juiceUnitIngredientCost) && recipe.juiceUnitIngredientCost >= 0).toBe(true)
      const eligible = [...recipe.eligibleCustomerIds].sort()
      expect(new Set(eligible).size).toBe(eligible.length)
      expect(eligible.every(id=>used.has(id))).toBe(true)
      expect([recipe.candidate.id,...eligible].every(id=>id.length>0&&!/[\u001d\u001e\u001f]/.test(id))).toBe(true)
      expect(eligible.length).toBeGreaterThan(0)
      const groupKey = JSON.stringify([eligible,recipe.juiceUnitIngredientCost])
      groups.set(groupKey,eligible.length)
      groupEligibleCustomers.set(groupKey,eligible)
      recipeEligibilityHistogram[eligible.length]++
      for (const id of eligible) customerDegrees.set(id,customerDegrees.get(id)!+1)
      originalAssignmentVariables += eligible.length
    }
    const groupedAssignmentVariables = [...groups.values()].reduce((s,n)=>s+n,0)
    for (const eligible of groupEligibleCustomers.values()) {
      groupEligibilityHistogram[eligible.length]++
      for (const id of eligible) customerGroupDegrees.set(id,customerGroupDegrees.get(id)!+1)
    }
    const customerEligibilityDegrees = [...customerDegrees.values()].sort((a,b)=>a-b)
    const customerGroupedEligibilityDegrees = [...customerGroupDegrees.values()].sort((a,b)=>a-b)
    const sum = (xs:number[])=>xs.reduce((s,n)=>s+n,0)
    const weighted = (xs:number[])=>xs.reduce((s,n,i)=>s+n*i,0)
    expect(sum(recipeEligibilityHistogram)).toBe(model.recipes.length)
    expect(weighted(recipeEligibilityHistogram)).toBe(originalAssignmentVariables)
    expect(sum(groupEligibilityHistogram)).toBe(groups.size)
    expect(weighted(groupEligibilityHistogram)).toBe(groupedAssignmentVariables)
    expect(customerEligibilityDegrees).toHaveLength(cohortSize)
    expect(customerGroupedEligibilityDegrees).toHaveLength(cohortSize)
    expect(customerEligibilityDegrees[0]).toBeGreaterThan(0)
    expect(customerGroupedEligibilityDegrees[0]).toBeGreaterThan(0)
    expect(sum(customerEligibilityDegrees)).toBe(originalAssignmentVariables)
    expect(sum(customerGroupedEligibilityDegrees)).toBe(groupedAssignmentVariables)
    const operationVariables = auditCandidateBOperationBounds(model,PROCESSING_STACK_CAPACITY).operationEdges
    // Each disjoint pair has a full-domain eligible recipe. This proves
    // U=10 is feasible and the full coverage capacity lower bound proves U>=10.
    // Pair-witness cost is NOT an optimum; never use it as an objective fix.
    const pairWitness = new Map<string,number>()
    for (const pair of pairs) {
      const recipe = model.recipes.find(r=>pair.every(id=>r.eligibleCustomerIds.includes(id)))
      expect(recipe).toBeDefined()
      const id = recipe!.candidate.id
      pairWitness.set(id,(pairWitness.get(id)??0)+1)
    }
    expect([...pairWitness.values()].reduce((s,n)=>s+n,0)).toBe(10)
    expect([model.recipes.length,originalAssignmentVariables,groupedAssignmentVariables,operationVariables,groups.size]).toEqual([7003,27130,2917,14223,615])
    // Structural audit is performed equally in both arms, with no solver.
    // Historical A is never used as a fix: the actual solver must establish it.
    const audit = auditZeroSlackMachineBounds(model,{fullCoverage:true,exactProductionUnits:10},PROCESSING_STACK_CAPACITY)
    const boundSummary = {zeroRecipeBounds:audit.summary.recipes.zero,zeroEdges:audit.summary.profiles.groupGlobal.zeroQuantityEdges,
      quantityUpperSum:audit.summary.profiles.groupGlobal.quantityUpperBoundSum,operationUpperSum:audit.summary.profiles.groupGlobal.operationUpperBoundSum,
      groupQuantityUpperSum:audit.summary.profiles.groupFloor.quantityUpperBoundSum,recipeQuantityUpperSum:audit.summary.profiles.recipeFloor.quantityUpperBoundSum,
      originalQuantityUpperSum:audit.summary.profiles.current.quantityUpperBoundSum}
    expect(boundSummary).toEqual({zeroRecipeBounds:2321,zeroEdges:4466,quantityUpperSum:26929,operationUpperSum:10480,
      groupQuantityUpperSum:38170,recipeQuantityUpperSum:73118,originalQuantityUpperSum:101897})
    const structure = {
      size:cohortSize, pairs:pairs.length, recipes:model.recipes.length, cohortFingerprint, modelFingerprint,
      nested12CohortFingerprint, nested12ModelFingerprint, nested16CohortFingerprint, nested16ModelFingerprint,
      originalAssignmentVariables, groupedAssignmentVariables, assignmentGroups:groups.size, operationVariables,
      recipeEligibilityHistogram, groupEligibilityHistogram, customerEligibilityDegrees, customerGroupedEligibilityDegrees,
      minimumProductionUnits:10, zeroSlackWitness:1, unresolved: model.unresolvedCustomerIds.length, boundSummary,
    }
    phase('cohort-model-built', structure)
    // Independent structure-only process, then every timed arm checks the
    // exact manifest before solving. No 72-selected solver invocation.
    if (arm === 'structure') return
    expect(env?.OPTIMIZER_DEV_MACHINE_BOUNDS20_EXPECTED).toBeDefined()
    expect(structure).toEqual(JSON.parse(env!.OPTIMIZER_DEV_MACHINE_BOUNDS20_EXPECTED!))

    const events: DevEvent[] = []
    const originalInfo = console.info
    console.info = (...args: unknown[]) => {
      if (args[0] === '[optimizer-dev-stage]' && args[1] && typeof args[1] === 'object') {
        const event = args[1] as DevEvent
        events.push(event)
        // One JSON line per event, preserved even on process timeout.
        originalInfo('[optimizer-machine-bounds20-ab-stage]', JSON.stringify(event))
      } else {
        originalInfo(...args)
      }
    }
    let solution: Awaited<ReturnType<typeof zeroSlackKindsProjectionSolverAdapter.solve>>
    const adapter = arm === 'candidate' ? zeroSlackMachineBoundSolverAdapter : zeroSlackKindsProjectionSolverAdapter
    phase('solver-start', { adapter: arm === 'candidate' ? 'zeroSlackMachineBoundSolverAdapter' : 'zeroSlackKindsProjectionSolverAdapter' })
    const start = performance.now()
    try {
      solution = await adapter.solve(model, request.priorities!)
    } finally {
      console.info = originalInfo
    }
    const solverWallMs = Math.round(performance.now() - start)
    phase('solver-finished', { solverWallMs })

    const exactPrefix = events.filter(e => e.step === 'objective-fixed').slice(0,4)
    expect(exactPrefix.map(e=>e.objective)).toEqual(['productionUnits','negativeAssignedIngredientCost','machineOperations','cost'])
    expect(exactPrefix.every(e=>Number.isSafeInteger(e.optimum))).toBe(true)
    expect(exactPrefix.slice(0,2).map(e=>e.optimum)).toEqual([10,-1138])
    const impliedCost = -exactPrefix[1].optimum! / 2
    expect(Number.isSafeInteger(impliedCost) && impliedCost >= 0).toBe(true)
    expect(exactPrefix[3].optimum).toBe(impliedCost)
    expect(exactPrefix[2].optimum!).toBeGreaterThanOrEqual(0)
    const machine = events.filter(e=>e.step==='generic-model-built'&&e.objective==='machineOperations')
    const bound = events.filter(e=>e.step==='zero-slack-machine-bounds-model-built')
    const boundVerified = events.filter(e=>e.step==='zero-slack-machine-bounds-verified')
    const machineFallback = events.filter(e=>e.step==='zero-slack-machine-bounds-fallback')
    expect(events.filter(e=>e.step==='zero-slack-machine-bounds-gate-rejected')).toHaveLength(0)
    if(arm==='control'){
      expect(events.filter(e=>e.step?.startsWith('zero-slack-machine-bounds-'))).toHaveLength(0)
    }else{
      if(boundVerified.length || bound.length) expect(bound).toEqual([expect.objectContaining({fixedObjectives:2,productionVariables:structure.recipes,
        operationVariables:structure.operationVariables,assignmentVariables:structure.groupedAssignmentVariables,groupConstraints:structure.assignmentGroups,
        zeroRecipeBounds:boundSummary.zeroRecipeBounds,zeroEdges:boundSummary.zeroEdges,quantityUpperSum:boundSummary.quantityUpperSum})])
      expect(boundVerified.length+machineFallback.length).toBe(1)
      if(boundVerified.length){
        expect(boundVerified[0].optimum).toBe(exactPrefix[2].optimum)
        expect(events.filter(e=>e.step==='zero-slack-machine-bounds-solve-end')).toEqual([expect.objectContaining({status:'optimal'})])
      }
    }
    const machineRoute = boundVerified.length===1?'bounds-verified':arm==='control'?'original-grouped':'bounds-fallback'
    if(machineRoute==='bounds-verified')expect(machine).toHaveLength(0)
    else{
      expect(machine).toEqual([expect.objectContaining({fixedObjectives:2,productionVariables:structure.recipes,
        operationVariables:structure.operationVariables,assignmentVariables:structure.groupedAssignmentVariables,
        groupedAssignments:1,relaxedAssignments:1,exactGroupedCapacity:1,derivedProductionCostFix:impliedCost})])
      expect(machine[0].substitutedOperationExpressions??0).toBe(0)
      expect(events.filter(e=>e.step==='generic-solve-end'&&e.objective==='machineOperations')).toEqual([expect.objectContaining({status:'optimal'})])
    }
    // Both arms retain cost proof and projected kinds.
    expect(events.filter(e => e.step === 'objective-implied-fix')).toEqual([
      expect.objectContaining({ index: 4, objective: 'cost', optimum: impliedCost, proof: 'zero-slack-post-machine' }),
    ])
    expect(events.filter(e => e.objective === 'cost' && ['generic-model-built','generic-solve-start','generic-solve-end'].includes(e.step ?? ''))).toHaveLength(0)
    const projected = events.filter(e => e.step === 'projected-kinds-model-built')
    const verified = events.filter(e => e.step === 'projected-kinds-verified')
    const fallback = events.filter(e => e.step === 'projected-kinds-fallback')
    const genericKinds = events.filter(e => e.step === 'generic-model-built' && e.objective === 'kinds')
    const route = verified.length === 1 ? 'projected-verified' : 'generic-fallback'
    expect(projected).toEqual([expect.objectContaining({
      fixedObjectives:4,recipes:structure.recipes,productionVariables:structure.recipes,assignmentVariables:structure.groupedAssignmentVariables,
      operationVariables:structure.operationVariables,usageVariables:structure.recipes,
    })])
    if (route === 'projected-verified') {
      expect(fallback).toHaveLength(0)
      expect(genericKinds).toHaveLength(0)
      expect(events.filter(e => e.step === 'projected-kinds-solve-end')).toEqual([expect.objectContaining({status:'optimal'})])
      expect(events.filter(e => e.step === 'projected-kinds-fixed-x-model-built')).toEqual([
        expect.objectContaining({fixedObjectives:5,recipes:structure.recipes,productionVariables:structure.recipes,assignmentVariables:structure.originalAssignmentVariables,operationVariables:structure.operationVariables}),
      ])
      expect(events.filter(e => e.step === 'projected-kinds-fixed-x-solve-end')).toEqual([expect.objectContaining({status:'optimal'})])
      expect(verified[0].assignments).toBe(cohortSize)
      expect(verified[0].optimum).toBe(solution.metrics.recipeKinds)
    } else {
      expect(verified).toHaveLength(0)
      expect(fallback).toHaveLength(1)
      expect(genericKinds).toEqual([expect.objectContaining({
        index:5,fixedObjectives:4,recipes:structure.recipes,productionVariables:structure.recipes,assignmentVariables:structure.originalAssignmentVariables,
        operationVariables:structure.operationVariables,groupedAssignments:0,relaxedAssignments:0,
      })])
      expect(events.filter(e => e.step === 'generic-solve-end' && e.objective === 'kinds')).toEqual([expect.objectContaining({status:'optimal'})])
    }

    const recipeById = new Map(model.recipes.map(recipe => [recipe.candidate.id, recipe]))
    const counts = new Map<string, number>()
    expect(solution.assignments.map(a => a.customerId).sort()).toEqual([...customerIds].sort())
    let assignedCost = 0
    for (const a of solution.assignments) {
      const recipe = recipeById.get(a.recipeId)
      expect(recipe).toBeDefined()
      expect(recipe!.eligibleCustomerIds).toContain(a.customerId)
      assignedCost += recipe!.juiceUnitIngredientCost
      counts.set(a.recipeId, (counts.get(a.recipeId) ?? 0) + 1)
    }
    let unitsTotal = 0
    let productionCost = 0
    for (const [id, units] of Object.entries(solution.productionUnitsByRecipeId)) {
      const recipe = recipeById.get(id)
      expect(recipe).toBeDefined()
      expect(Number.isSafeInteger(units) && units > 0).toBe(true)
      expect(counts.get(id)).toBe(units * 2)
      unitsTotal += units
      productionCost += units * recipe!.juiceUnitIngredientCost
    }
    for (const [id, count] of counts) {
      expect(solution.productionUnitsByRecipeId[id] * 2).toBe(count)
    }
    const independent = machineOperationBreakdownForSelection(
      model, Object.entries(solution.productionUnitsByRecipeId).map(([recipeId, units]) => ({ recipeId, units })),
    )
    const lexVector = [unitsTotal, -assignedCost, independent.total, productionCost, counts.size]
    expect(lexVector.slice(0, 4)).toEqual(exactPrefix.map(e=>e.optimum))
    expect(solution.metrics).toMatchObject({
      totalProductionUnits: unitsTotal, totalIngredientCost: productionCost,
      machineOperations: independent.total, recipeKinds: counts.size,
    })
    const fixed = events.filter(e => e.step === 'objective-fixed')
    expect(fixed.map(e => e.objective)).toEqual(['productionUnits','negativeAssignedIngredientCost','machineOperations','cost','kinds'])
    expect(fixed.map(e => e.optimum)).toEqual(lexVector)

    const physical = await optimizeBatchPlan(request, { source, solver: { solve: async () => solution } })
    expect(physical.machineOperations).toEqual(independent)
    expect(physical.assignedServings).toBe(cohortSize)
    expect(physical.producedServings).toBe(cohortSize)
    expect(physical.leftoverServings).toBe(0)
    expect(physical.totalIngredientCost).toBe(productionCost)
    expect(physical.shoppingList.reduce((sum, row) => sum + row.totalCost, 0)).toBe(productionCost)
    expect(physical.recipePlans.reduce((sum, row) => sum + row.juiceUnits, 0)).toBe(unitsTotal)
    phase('physical-parity-checked')
    originalInfo('[optimizer-machine-bounds20-ab-result]', JSON.stringify({
      arm, size: cohortSize, cohortFingerprint, modelFingerprint,
      solverWallMs, endToEndMs: Math.round(performance.now() - preparationStartedAt), lexVector, machine, route, machineRoute,
      witnessVerified: true, completed: true,
    }))
  }, 180_000,
)
