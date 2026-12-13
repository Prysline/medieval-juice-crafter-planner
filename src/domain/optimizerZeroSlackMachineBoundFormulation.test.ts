import { describe, expect, it, vi } from 'vitest'
import { Model } from '@bubblyworld/highs-ts'
import type { Customer, RecipeCandidate } from '../types'
import { optimizeBatchPlan } from './optimizer'
import { PROCESSING_STACK_CAPACITY } from './inventoryRules'
import {
  highsSolverAdapter,
  zeroSlackKindsProjectionSolverAdapter,
  zeroSlackMachineBoundSolverAdapter,
  deriveZeroSlackMachineBounds,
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


type Fixes = Parameters<typeof deriveZeroSlackMachineBounds>[1]
const fixes: Fixes = [
  { objective: 'productionUnits', value: 2 },
  { objective: 'negativeAssignedIngredientCost', value: -40 },
]


function boundFixture(variant: number): BatchOptimizationModel {
  const ids = ['a','b','c','d','e','f']
  const first = proofRecipe('first', 10, ids.slice(0,4))
  const second = proofRecipe('second', 10, ids.slice(0,4))
  const third = proofRecipe('third', 20, ids.slice(4))
  const odd = proofRecipe('odd', variant % 2 ? 10 : 15, ids.slice(0,3))
  const singleton = proofRecipe('singleton', 99, ['a'])
  const shared = {...first.productionPath.edges[0], key:'shared', kind:'juicing' as const,
    equipment:'柑橘榨汁機' as const}
  for (const [entry,multiplicity] of [[first,2+variant],[second,1],[third,3],[odd,1]] as const) {
    entry.productionPath = {...entry.productionPath,
      edges:[...Array.from({length:multiplicity},()=>shared),...entry.productionPath.edges]}
  }
  return proofDomain(ids,[first,second,third,odd,singleton])
}

describe('opt-in zero-slack machine bound exact formulation', () => {
  it.each([0,1,2,3])('matches all original assignment vectors and both control adapters (layout %i)', async variant => {
    const domain = boundFixture(variant)
    const oracle = exhaustiveProofVectors(domain)
    expect(oracle.length).toBeGreaterThan(16)
    expect(oracle[0][0]).toBe(3)
    const info = vi.spyOn(console,'info').mockImplementation(()=>{})
    try {
      const control = await zeroSlackKindsProjectionSolverAdapter.solve(domain,proofPriorities)
      expect(proofStageEvents(info.mock.calls).some(e=>e.step==='zero-slack-machine-bounds-model-built')).toBe(false)
      info.mockClear()
      const generic = await highsSolverAdapter.solve(domain,proofPriorities)
      expect(proofStageEvents(info.mock.calls).some(e=>e.step==='zero-slack-machine-bounds-model-built')).toBe(false)
      info.mockClear()
      const candidate = await zeroSlackMachineBoundSolverAdapter.solve(domain,proofPriorities)
      expect(verifiedProofVector(domain,control)).toEqual(oracle[0])
      expect(verifiedProofVector(domain,generic)).toEqual(oracle[0])
      expect(verifiedProofVector(domain,candidate)).toEqual(oracle[0])
      const events = proofStageEvents(info.mock.calls)
      expect(events).toContainEqual(expect.objectContaining({
        step:'zero-slack-machine-bounds-model-built', fixedObjectives:2,
        productionVariables:5, operationVariables:6, groupConstraints:4,
        zeroRecipeBounds:1,zeroEdges:1,
      }))
      expect(events).toContainEqual(expect.objectContaining({step:'zero-slack-machine-bounds-verified',optimum:oracle[0][2]}))
      expect(events).toContainEqual(expect.objectContaining({step:'projected-kinds-fixed-x-model-built',fixedObjectives:5,productionVariables:5}))
      expect(events).toContainEqual(expect.objectContaining({step:'projected-kinds-verified',assignments:6}))
      expect(events.filter(e=>e.step==='objective-fixed').map(e=>e.optimum)).toEqual(oracle[0])
      expect(events.some(e=>e.step==='zero-slack-machine-bounds-fallback')).toBe(false)
    } finally {info.mockRestore()}
  })

  it('rejects malformed exact prefix, incomplete coverage, stock, caps and unsupported constraints',()=>{
    const domain=proofDomain()
    expect(deriveZeroSlackMachineBounds(domain,fixes,true)).not.toBeNull()
    expect(deriveZeroSlackMachineBounds(domain,fixes,false)).toBeNull()
    const requestOverride=(overrides:Partial<OptimizationRequest>)=>({...domain,request:{...domain.request,...overrides}})
    const recipeOverride=(overrides:Partial<EligibleOptimizationRecipe>)=>({...domain,recipes:[{...domain.recipes[0],...overrides},...domain.recipes.slice(1)]})
    for(const rejected of [
      {...domain,serviceableCustomerIds:['a','b','c']},
      {...domain,unresolvedCustomerIds:['missing']},
      {...domain,excludedSuppliedCustomerIds:['already']},
      {...domain,recipes:[domain.recipes[0],...domain.recipes]},
      requestOverride({customerIds:['a','a','c','d']}),
      requestOverride({materialSourceMode:'inventory-only'}),
      requestOverride({constraints:{maxJarFillOperations:0}}),
      requestOverride({constraints:{maxJarTypeSwitches:0}}),
      requestOverride({initialAvailableJuiceJars:[{recipeId:'r-all',servings:1}]}),
      recipeOverride({eligibleCustomerIds:['a','a']}),
      recipeOverride({eligibleCustomerIds:['outside']}),
      recipeOverride({initialFinishedServings:1}),
      recipeOverride({maxProductionUnits:1}),
      recipeOverride({juiceUnitIngredientCost:10.5}),
      recipeOverride({juiceUnitIngredientCost:Number.MAX_SAFE_INTEGER}),
    ]) expect(deriveZeroSlackMachineBounds(rejected,fixes,true)).toBeNull()
    for(const rejected of [
      [],[fixes[1],fixes[0]], [...fixes,{objective:'machineOperations' as const,value:1}],
      [{...fixes[0],value:3},fixes[1]], [fixes[0],{...fixes[1],value:-39}],
      [fixes[0],{...fixes[1],value:-100}], [fixes[0],{...fixes[1],value:1}],
    ]) expect(deriveZeroSlackMachineBounds(domain,rejected,true)).toBeNull()
  })

  it.each(['limit','infeasible','throw'] as const)('discards a failed candidate (%s) before fixing M',async status=>{
    const domain=proofDomain()
    const solve=vi.spyOn(Model.prototype,'solve')
    const info=vi.spyOn(console,'info').mockImplementation((label,event)=>{
      if(label==='[optimizer-dev-stage]'&&event?.step==='zero-slack-machine-bounds-solve-start'){
        if(status==='throw')solve.mockRejectedValueOnce(new Error('injected diagnostic failure'))
        else solve.mockResolvedValueOnce({status} as Awaited<ReturnType<Model['solve']>>)
      }
    })
    try{
      const result=await zeroSlackMachineBoundSolverAdapter.solve(domain,proofPriorities)
      expect(verifiedProofVector(domain,result)).toEqual(exhaustiveProofVectors(domain)[0])
      const events=proofStageEvents(info.mock.calls)
      expect(events).toContainEqual(expect.objectContaining({step:'zero-slack-machine-bounds-fallback'}))
      expect(events).toContainEqual(expect.objectContaining({step:'generic-model-built',objective:'machineOperations',fixedObjectives:2}))
      expect(events.filter(e=>e.step==='objective-fixed'&&e.objective==='machineOperations')).toHaveLength(1)
      expect(events.some(e=>e.step==='zero-slack-machine-bounds-verified')).toBe(false)
    } finally {info.mockRestore();solve.mockRestore()}
  })

  it('does not enable the formulation at slack one',async()=>{
    const domain=proofDomain(['a','b','c'],[
      proofRecipe('pair-ac-20',20,['a','c']),proofRecipe('b-20',20,['b']),
      proofRecipe('pair-ab-10',10,['a','b']),proofRecipe('c-40',40,['c']),
    ])
    const info=vi.spyOn(console,'info').mockImplementation(()=>{})
    try{
      const result=await zeroSlackMachineBoundSolverAdapter.solve(domain,proofPriorities)
      expect(verifiedProofVector(domain,result)).toEqual(exhaustiveProofVectors(domain)[0])
      expect(proofStageEvents(info.mock.calls).some(e=>e.step==='zero-slack-machine-bounds-model-built')).toBe(false)
    } finally {info.mockRestore()}
  })

  it('preserves the real optimizer physical witness and original assignment identities',async()=>{
    const ids=['a','b']
    const info=vi.spyOn(console,'info').mockImplementation(()=>{})
    try {
      const result=await optimizeBatchPlan(request(ids,proofPriorities),{
        solver:zeroSlackMachineBoundSolverAdapter,
        source:{customers:[customer('a','甜味'),customer('b','清新口氣')],
          candidates:[recipe('shared',['檸檬','糖','薄荷'],['甜味','清新口氣'])]},
      })
      expect(result.assignments).toEqual([{customerId:'a',recipeId:'shared'},{customerId:'b',recipeId:'shared'}])
      expect(result.producedServings).toBe(2)
      expect(result.leftoverServings).toBe(0)
      expect(result.totalIngredientCost).toBe(result.shoppingList.reduce((sum,row)=>sum+row.totalCost,0))
      expect(result.machineOperations.total).toBe(result.productionSteps.reduce((sum,row)=>sum+row.operationCount,0))
      const events=proofStageEvents(info.mock.calls)
      expect(events.some(e=>e.step==='zero-slack-machine-bounds-verified')).toBe(true)
      expect(events.some(e=>e.step==='projected-kinds-verified')).toBe(true)
    } finally {info.mockRestore()}
  })
})
