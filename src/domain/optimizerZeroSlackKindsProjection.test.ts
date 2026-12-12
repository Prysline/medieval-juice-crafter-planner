import { describe, expect, it, vi } from 'vitest'
import { Model } from '@bubblyworld/highs-ts'
import type { Customer, RecipeCandidate } from '../types'
import { optimizeBatchPlan } from './optimizer'
import { PROCESSING_STACK_CAPACITY } from './inventoryRules'
import {
  highsSolverAdapter,
  zeroSlackKindsProjectionSolverAdapter,
  zeroSlackKindsProjectionIsSafe,
  verifyZeroSlackKindsWitness,
} from './optimizerHighsSolver'
import type {
  BatchOptimizationModel,
  EligibleOptimizationRecipe,
  OptimizationRequest,
} from './optimizerModel'

function customer(id: string, preference: string): Customer {
  return {
    id,
    name: id.toUpperCase(),
    occupation: '測試',
    villageId: 'east-harbor',
    satisfactionRequired: 0,
    preferences: [{ kind: 'effect', value: preference }],
  }
}

function recipe(
  id: string,
  ingredients: string[],
  effects: string[],
): RecipeCandidate {
  return {
    id,
    name: id,
    source: 'observed',
    unlockedAt: 'seasoner-unlocked',
    salePrice: 10,
    ingredients,
    effects: effects.map((name, index) => ({
      name,
      value: 5 - index,
    })),
    equipment: [],
  }
}

function request(
  customerIds: string[],
  priorities: OptimizationRequest['priorities'] = ['minimum-waste'],
): OptimizationRequest {
  return {
    customerIds,
    currentProgress: 'seasoner-unlocked',
    suppliedCustomerIds: [],
    satisfactionByVillage: {
      'east-harbor': 999,
      'tranquil-fountain': 999,
      'ibex-statue': 0,
    },
    formalCustomerIds: customerIds,
    candidatePolicy: 'observed-only',
    objective: 'minimum-waste',
    priorities,
    availableJuiceJarCount: 2,
  }
}

const proofPriorities: NonNullable<OptimizationRequest['priorities']> = [
  'minimum-waste',
  'maximum-ingredient-cost',
  'minimum-machine-operations',
]

function proofRecipe(
  id: string,
  cost: number,
  eligibleCustomerIds: string[],
  extraJuicing = false,
): EligibleOptimizationRecipe {
  return {
    candidate: recipe(id, ['檸檬'], ['甜味']),
    juiceUnitIngredientCost: cost,
    eligibleCustomerIds,
    productionPath: {
      ingredientIds: [id],
      edges: [
        ...(extraJuicing ? [{
          key: 'juice:' + id,
          kind: 'juicing' as const,
          equipment: '柑橘榨汁機' as const,
          fromIngredientIds: [],
          toIngredientIds: [id],
        }] : []),
        {
          key: 'finish:' + id,
          kind: 'finalizing',
          equipment: '果汁成品台' as const,
          fromIngredientIds: [id],
          toIngredientIds: [id],
        },
      ],
    },
  }
}

function proofDomain(
  customerIds = ['a', 'b', 'c', 'd'],
  recipes = [
    proofRecipe('r-all', 10, ['a', 'b', 'c', 'd'], true),
    proofRecipe('s-ab', 10, ['a', 'b']),
    proofRecipe('t-cd', 10, ['c', 'd']),
  ],
): BatchOptimizationModel {
  return {
    request: request(customerIds, proofPriorities),
    serviceableCustomerIds: customerIds,
    unresolvedCustomerIds: [],
    excludedSuppliedCustomerIds: [],
    recipes,
  }
}

function proofVector(
  domain: BatchOptimizationModel,
  assignedCounts: number[],
  units: number[],
): number[] {
  const quantities = new Map<string, number>()
  domain.recipes.forEach((entry, i) => {
    for (const edge of entry.productionPath.edges) {
      quantities.set(edge.key, (quantities.get(edge.key) ?? 0) + units[i])
    }
  })
  return [
    units.reduce((total, count) => total + count, 0),
    -assignedCounts.reduce(
      (total, count, i) => total + count * domain.recipes[i].juiceUnitIngredientCost,
      0,
    ),
    [...quantities.values()].reduce(
      (total, quantity) => total + Math.ceil(quantity / PROCESSING_STACK_CAPACITY),
      0,
    ),
    units.reduce(
      (total, count, i) => total + count * domain.recipes[i].juiceUnitIngredientCost,
      0,
    ),
    assignedCounts.filter((count) => count > 0).length,
  ]
}

function exhaustiveProofVectors(domain: BatchOptimizationModel): number[][] {
  const counts = domain.recipes.map(() => 0)
  const vectors: number[][] = []
  function visit(index: number) {
    if (index === domain.serviceableCustomerIds.length) {
      vectors.push(proofVector(domain, counts, counts.map((count) => Math.ceil(count / 2))))
      return
    }
    const customerId = domain.serviceableCustomerIds[index]
    domain.recipes.forEach((entry, recipeIndex) => {
      if (!entry.eligibleCustomerIds.includes(customerId)) return
      counts[recipeIndex] += 1
      visit(index + 1)
      counts[recipeIndex] -= 1
    })
  }
  visit(0)
  return vectors.sort((left, right) => {
    for (let index = 0; index < left.length; index += 1) {
      if (left[index] !== right[index]) return left[index] - right[index]
    }
    return 0
  })
}

function verifiedProofVector(
  domain: BatchOptimizationModel,
  result: Awaited<ReturnType<typeof highsSolverAdapter.solve>>,
): number[] {
  expect(result.assignments.map((entry) => entry.customerId).sort()).toEqual(
    [...domain.serviceableCustomerIds].sort(),
  )
  const counts = domain.recipes.map(() => 0)
  for (const assignment of result.assignments) {
    const index = domain.recipes.findIndex(
      (entry) => entry.candidate.id === assignment.recipeId,
    )
    expect(index).toBeGreaterThanOrEqual(0)
    expect(domain.recipes[index].eligibleCustomerIds).toContain(assignment.customerId)
    counts[index] += 1
  }
  const units = domain.recipes.map((entry, i) => {
    const count = result.productionUnitsByRecipeId[entry.candidate.id] ?? 0
    expect(Number.isInteger(count)).toBe(true)
    expect(count).toBeGreaterThanOrEqual(0)
    expect(count * 2).toBeGreaterThanOrEqual(counts[i])
    return count
  })
  expect(Object.keys(result.productionUnitsByRecipeId).every(
    (id) => domain.recipes.some((entry) => entry.candidate.id === id),
  )).toBe(true)
  const vector = proofVector(domain, counts, units)
  expect(result.metrics.totalProductionUnits).toBe(vector[0])
  expect(result.metrics.machineOperations).toBe(vector[2])
  expect(result.metrics.totalIngredientCost).toBe(vector[3])
  expect(result.metrics.recipeKinds).toBe(vector[4])
  return vector
}

function proofStageEvents(calls: unknown[][]): Record<string, unknown>[] {
  return calls
    .filter(([label]) => label === '[optimizer-dev-stage]')
    .map(([, event]) => event as Record<string, unknown>)
}


type Fixes = Parameters<typeof zeroSlackKindsProjectionIsSafe>[1]
const fixes: Fixes = [
  { objective: 'productionUnits', value: 2 },
  { objective: 'negativeAssignedIngredientCost', value: -40 },
  { objective: 'machineOperations', value: 2 },
  { objective: 'cost', value: 20 },
]

describe('opt-in zero-slack recipe-kinds exact projection', () => {
  it('matches generic and exhaustive oracle on machine-optimal kinds ties', async () => {
    const domain = proofDomain()
    const oracle = exhaustiveProofVectors(domain)
    expect(oracle[0]).toEqual([2,-40,2,20,1])
    expect(oracle).toContainEqual([2,-40,2,20,2])
    const info = vi.spyOn(console, 'info').mockImplementation(() => {})
    try {
      const generic = await highsSolverAdapter.solve(domain, proofPriorities)
      expect(proofStageEvents(info.mock.calls).some(e => e.step === 'projected-kinds-model-built')).toBe(false)
      info.mockClear()
      const result = await zeroSlackKindsProjectionSolverAdapter.solve(domain, proofPriorities)
      expect(verifiedProofVector(domain, result)).toEqual(oracle[0])
      expect(verifiedProofVector(domain, generic)).toEqual(oracle[0])
      expect(result.productionUnitsByRecipeId).toEqual({ 'r-all': 2 })
      const events = proofStageEvents(info.mock.calls)
      expect(events).toContainEqual(expect.objectContaining({step:'projected-kinds-model-built',fixedObjectives:4,productionVariables:3}))
      expect(events).toContainEqual(expect.objectContaining({step:'projected-kinds-fixed-x-model-built',fixedObjectives:5,productionVariables:3}))
      expect(events).toContainEqual(expect.objectContaining({step:'projected-kinds-verified',optimum:1,assignments:4}))
      expect(events.filter(e => e.step === 'objective-fixed' && e.objective === 'kinds')).toEqual([
        expect.objectContaining({ optimum: 1 }),
      ])
      expect(events.some(e => e.step === 'generic-model-built' && e.objective === 'kinds')).toBe(false)
    } finally { info.mockRestore() }
  })

  it('merges same-service same-cost assignment groups without merging original recipe identities', async () => {
    // Same-service same-cost groups, distinct paths, and repeated/shared edges.
    const customers = ['a','b','c','d','e','f']
    const first = proofRecipe('first',10,customers)
    const second = proofRecipe('second',10,customers)
    const shared = proofRecipe('third',20,['e','f'])
    const pairA = {...first, eligibleCustomerIds:['a','b','c','d']}
    const pairB = {...second, eligibleCustomerIds:['a','b','c','d']}
    const repeated = {...pairA.productionPath.edges[0],key:'shared',kind:'juicing' as const,equipment:'柑橘榨汁機' as const}
    pairA.productionPath = {...pairA.productionPath, edges:[repeated,repeated,...pairA.productionPath.edges]}
    pairB.productionPath = {...pairB.productionPath, edges:[repeated,...pairB.productionPath.edges]}
    const domain = proofDomain(customers,[pairA,pairB,shared])
    const oracle = exhaustiveProofVectors(domain)
    const info = vi.spyOn(console,'info').mockImplementation(() => {})
    try {
      const result = await zeroSlackKindsProjectionSolverAdapter.solve(domain,proofPriorities)
      expect(verifiedProofVector(domain,result)).toEqual(oracle[0])
      expect(verifiedProofVector(domain,await highsSolverAdapter.solve(domain,proofPriorities))).toEqual(oracle[0])
      expect(proofStageEvents(info.mock.calls)).toContainEqual(expect.objectContaining({
        step:'projected-kinds-model-built',assignmentVariables:6,productionVariables:3,usageVariables:3,
      }))
      expect(proofStageEvents(info.mock.calls)).toContainEqual(expect.objectContaining({
        step:'projected-kinds-fixed-x-model-built',assignmentVariables:10,productionVariables:3,
      }))
    } finally { info.mockRestore() }
  })

  it('counts two used identities in one assignment group when shared edge stacks force a split', async () => {
    const customers = ['a','b','c','d','e','f']
    const first = proofRecipe('first',10,customers.slice(0,4))
    const second = proofRecipe('second',10,customers.slice(0,4))
    const third = proofRecipe('third',20,customers.slice(4))
    const edges = ['e1','e2','e3','e4'].map(key => ({
      ...first.productionPath.edges[0], key, kind:'juicing' as const,
      equipment:'柑橘榨汁機' as const,
    }))
    first.productionPath = {...first.productionPath,edges:[...edges.slice(0,2),...first.productionPath.edges]}
    second.productionPath = {...second.productionPath,edges:[...edges.slice(2),...second.productionPath.edges]}
    third.productionPath = {...third.productionPath,edges:[...edges.flatMap(edge=>Array.from({length:4},()=>edge)),...third.productionPath.edges]}
    const domain = proofDomain(customers,[first,second,third])
    const oracle = exhaustiveProofVectors(domain)
    expect(oracle[0]).toEqual([3,-80,7,40,3])
    const result = await zeroSlackKindsProjectionSolverAdapter.solve(domain,proofPriorities)
    expect(verifiedProofVector(domain,result)).toEqual(oracle[0])
    expect(result.productionUnitsByRecipeId).toEqual({first:1,second:1,third:1})
    expect(verifiedProofVector(domain,await highsSolverAdapter.solve(domain,proofPriorities))).toEqual(oracle[0])
  })

  it('rejects unsupported prefix, stock, partial, caps, hard constraints and malformed identity sets', () => {
    const domain = proofDomain()
    expect(zeroSlackKindsProjectionIsSafe(domain,fixes)).toBe(true)
    const requestOverride = (overrides: Partial<OptimizationRequest>) => ({...domain,request:{...domain.request,...overrides}})
    const recipeOverride = (overrides: Partial<EligibleOptimizationRecipe>) => ({...domain,recipes:[{...domain.recipes[0],...overrides},...domain.recipes.slice(1)]})
    const rejected: BatchOptimizationModel[] = [
      {...domain,serviceableCustomerIds:['a','b','c']},
      {...domain,serviceableCustomerIds:['a','a','c','d']},
      {...domain,recipes:[domain.recipes[0],...domain.recipes]},
      recipeOverride({eligibleCustomerIds:['a','a']}),
      recipeOverride({eligibleCustomerIds:['not-in-domain']}),
      recipeOverride({eligibleCustomerIds:['a\u001eb']}),
      recipeOverride({initialFinishedServings:2}),
      recipeOverride({maxProductionUnits:1}),
      recipeOverride({juiceUnitIngredientCost:10.5}),
      requestOverride({materialSourceMode:'inventory-only'}),
      requestOverride({constraints:{maxJarFillOperations:2}}),
      requestOverride({constraints:{maxJarTypeSwitches:0}}),
      requestOverride({initialAvailableJuiceJars:[{recipeId:'r-all',servings:1}]}),
    ]
    for (const rejectedDomain of rejected) expect(zeroSlackKindsProjectionIsSafe(rejectedDomain,fixes)).toBe(false)
    for (const rejectedFixes of [fixes.slice(0,3),[fixes[1],fixes[0],...fixes.slice(2)],
      [...fixes.slice(0,3),{objective:'cost' as const,value:21}]]) {
      expect(zeroSlackKindsProjectionIsSafe(domain,rejectedFixes)).toBe(false)
    }
  })

  it('rejects malformed full identity witnesses independently of model objective values', () => {
    const domain = proofDomain()
    const units = new Map([['r-all',2],['s-ab',0],['t-cd',0]])
    const assignments = domain.serviceableCustomerIds.map(customerId => ({customerId,recipeId:'r-all'}))
    expect(verifyZeroSlackKindsWitness(domain,fixes,1,units,assignments)).toBe(true)
    expect(verifyZeroSlackKindsWitness(domain,fixes,2,units,assignments)).toBe(false)
    expect(verifyZeroSlackKindsWitness(domain,fixes,1,units,assignments.slice(1))).toBe(false)
    expect(verifyZeroSlackKindsWitness(domain,fixes,1,units,[assignments[0],...assignments.slice(0,3)])).toBe(false)
    expect(verifyZeroSlackKindsWitness(domain,fixes,1,units,[{customerId:'d',recipeId:'s-ab'},...assignments.slice(0,3)])).toBe(false)
    expect(verifyZeroSlackKindsWitness(domain,fixes,1,new Map([['r-all',2],['unknown',0],['t-cd',0]]),assignments)).toBe(false)
    expect(verifyZeroSlackKindsWitness(domain,fixes,1,new Map([['r-all',1.5],['s-ab',0],['t-cd',0]]),assignments)).toBe(false)
    expect(verifyZeroSlackKindsWitness(domain,[...fixes.slice(0,2),{objective:'machineOperations',value:3},fixes[3]],1,units,assignments)).toBe(false)
    // A valid fractional group flow cannot be decoded by thresholding.
    expect([0.5,0.5].filter(value => value > 0.5)).toEqual([])
  })

  it.each([
    ['projected-kinds-solve-start','limit'],
    ['projected-kinds-solve-start','infeasible'],
    ['projected-kinds-fixed-x-solve-start','limit'],
    ['projected-kinds-fixed-x-solve-start','infeasible'],
    ['projected-kinds-fixed-x-solve-start','throw'],
  ] as const)(
    'discards tentative constraints and restores full generic kinds after %s / %s',
    async (phase,status) => {
      const domain = proofDomain()
      const solve = vi.spyOn(Model.prototype,'solve')
      const info = vi.spyOn(console,'info').mockImplementation((label,event) => {
        if (label === '[optimizer-dev-stage]' && event?.step === phase) {
          if (status === 'throw') solve.mockRejectedValueOnce(new Error('injected diagnostic failure'))
          else solve.mockResolvedValueOnce({status} as Awaited<ReturnType<Model['solve']>>)
        }
      })
      try {
        const result = await zeroSlackKindsProjectionSolverAdapter.solve(domain,proofPriorities)
        expect(verifiedProofVector(domain,result)).toEqual(exhaustiveProofVectors(domain)[0])
        const events = proofStageEvents(info.mock.calls)
        expect(events).toContainEqual(expect.objectContaining({step:'projected-kinds-fallback'}))
        expect(events).toContainEqual(expect.objectContaining({step:'generic-model-built',objective:'kinds',fixedObjectives:4,groupedAssignments:0}))
        expect(events.filter(e => e.step === 'objective-fixed' && e.objective === 'kinds')).toHaveLength(1)
        expect(events.some(e => e.step === 'projected-kinds-verified')).toBe(false)
      } finally { info.mockRestore(); solve.mockRestore() }
    },
  )

  it('keeps the slack-one case generic and preserves the cost optimum', async () => {
    const domain = proofDomain(['a','b','c'],[
      proofRecipe('pair-ac-20',20,['a','c']),proofRecipe('b-20',20,['b']),
      proofRecipe('pair-ab-10',10,['a','b']),proofRecipe('c-40',40,['c']),
    ])
    const info = vi.spyOn(console,'info').mockImplementation(() => {})
    try {
      const result = await zeroSlackKindsProjectionSolverAdapter.solve(domain,proofPriorities)
      expect(verifiedProofVector(domain,result)).toEqual([2,-60,2,40,2])
      expect(proofStageEvents(info.mock.calls).some(e => e.step === 'projected-kinds-model-built')).toBe(false)
    } finally { info.mockRestore() }
  })

  it('returns a real physical plan through the opt-in adapter', async () => {
    const customerIds = ['a','b']
    const result = await optimizeBatchPlan(request(customerIds,proofPriorities),{
      solver: zeroSlackKindsProjectionSolverAdapter,
      source:{customers:[customer('a','甜味'),customer('b','清新口氣')],
        candidates:[recipe('shared',['檸檬','糖','薄荷'],['甜味','清新口氣'])]},
    })
    expect(result.assignments).toEqual([{customerId:'a',recipeId:'shared'},{customerId:'b',recipeId:'shared'}])
    expect(result.producedServings).toBe(2)
    expect(result.leftoverServings).toBe(0)
    expect(result.totalIngredientCost).toBe(result.shoppingList.reduce((sum,row)=>sum+row.totalCost,0))
    expect(result.machineOperations.total).toBe(result.productionSteps.reduce((sum,row)=>sum+row.operationCount,0))
  })
})
