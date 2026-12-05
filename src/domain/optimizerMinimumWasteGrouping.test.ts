import { describe, expect, it, vi } from 'vitest'
import type { Customer, RecipeCandidate } from '../types'
import { optimizeBatchPlan } from './optimizer'
import { PROCESSING_STACK_CAPACITY } from './inventoryRules'
import {
  highsSolverAdapter,
  minimumWasteEquivalentAssignmentGroupingIsSafe,
  tryDerivePostMachineProductionCostFix,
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

function safetyDomain(
  overrides: Partial<OptimizationRequest> = {},
): BatchOptimizationModel {
  return {
    request: {
      ...request(['a']),
      ...overrides,
    },
    serviceableCustomerIds: ['a'],
    unresolvedCustomerIds: [],
    excludedSuppliedCustomerIds: [],
    recipes: [],
  }
}

describe('minimum-waste equivalent-assignment grouping', () => {
  it('only enables the exact grouping where recipe-specific jar or inventory authority is not required', () => {
    expect(
      minimumWasteEquivalentAssignmentGroupingIsSafe(
        safetyDomain(),
      ),
    ).toBe(true)

    expect(
      minimumWasteEquivalentAssignmentGroupingIsSafe(
        safetyDomain({
          materialSourceMode: 'inventory-only',
          materialInventory: {
            ingredientUnits: {},
            intermediateJuiceUnits: {},
          },
        }),
      ),
    ).toBe(false)

    expect(
      minimumWasteEquivalentAssignmentGroupingIsSafe(
        safetyDomain({
          initialAvailableJuiceJars: [
            { recipeId: 'stocked', servings: 1 },
          ],
        }),
      ),
    ).toBe(false)

    expect(
      minimumWasteEquivalentAssignmentGroupingIsSafe(
        safetyDomain({
          constraints: { maxJarTypeSwitches: 0 },
        }),
      ),
    ).toBe(false)

    expect(
      minimumWasteEquivalentAssignmentGroupingIsSafe(
        safetyDomain({
          constraints: { maxJarFillOperations: 3 },
        }),
      ),
    ).toBe(true)

    expect(
      minimumWasteEquivalentAssignmentGroupingIsSafe({
        ...safetyDomain({
          initialAvailableJuiceJars: [
            { recipeId: 'stock-only', servings: 1 },
            { recipeId: null, servings: 0 },
          ],
        }),
        recipes: [
          {
            candidate: recipe(
              'stock-only',
              ['檸檬', '糖'],
              ['甜味'],
            ),
            juiceUnitIngredientCost: 16,
            initialFinishedServings: 1,
            maxProductionUnits: 0,
            eligibleCustomerIds: ['a'],
            productionPath: {
              ingredientIds: ['lemon', 'sugar'],
              edges: [],
            },
          },
        ],
      }),
    ).toBe(false)
  })

  it('keeps different-cost recipe identities distinct while grouping exact maximum-cost assignments', async () => {
    const result = await optimizeBatchPlan(
      request(
        ['a', 'b'],
        ['minimum-waste', 'maximum-ingredient-cost'],
      ),
      {
        source: {
          customers: [
            customer('a', '甜味'),
            customer('b', '甜味'),
          ],
          candidates: [
            recipe('cheap', ['檸檬'], ['甜味']),
            recipe(
              'expensive',
              ['檸檬', '糖', '薄荷'],
              ['甜味'],
            ),
          ],
        },
      },
    )

    expect(result.assignments).toEqual([
      { customerId: 'a', recipeId: 'expensive' },
      { customerId: 'b', recipeId: 'expensive' },
    ])
    expect(result.recipePlans).toEqual([
      expect.objectContaining({
        recipeId: 'expensive',
        juiceUnits: 1,
        assignedServings: 2,
      }),
    ])
    expect(result.leftoverServings).toBe(0)
  })

  it('keeps initial finished servings in the grouped minimum-waste capacity calculation when an empty jar remains', async () => {
    const result = await optimizeBatchPlan(
      {
        ...request(['a']),
        initialAvailableJuiceJars: [
          { recipeId: 'stocked', servings: 1 },
          { recipeId: null, servings: 0 },
        ],
      },
      {
        source: {
          customers: [customer('a', '甜味')],
          candidates: [
            recipe('stocked', ['檸檬', '糖'], ['甜味']),
            recipe('other', ['檸檬'], ['甜味']),
          ],
        },
      },
    )

    expect(result.assignments).toEqual([
      { customerId: 'a', recipeId: 'stocked' },
    ])
    expect(result.producedServings).toBe(0)
    expect(result.totalIngredientCost).toBe(0)
  })

  it('falls back to the generic exact stage for all-nonempty jars and jar-type hard limits', async () => {
    const customers = [customer('a', '甜味')]
    const candidates = [
      recipe('stocked', ['檸檬', '糖'], ['甜味']),
    ]

    const allNonempty = await optimizeBatchPlan(
      {
        ...request(
          ['a'],
          ['minimum-waste', 'maximum-ingredient-cost'],
        ),
        initialAvailableJuiceJars: [
          { recipeId: 'stocked', servings: 1 },
        ],
      },
      { source: { customers, candidates } },
    )
    expect(allNonempty.producedServings).toBe(0)

    const hardLimit = await optimizeBatchPlan(
      {
        ...request(
          ['a'],
          ['minimum-waste', 'maximum-ingredient-cost'],
        ),
        initialAvailableJuiceJars: [
          { recipeId: null, servings: 0 },
        ],
        constraints: { maxJarTypeSwitches: 0 },
      },
      { source: { customers, candidates } },
    )
    expect(hardLimit.assignments).toEqual([
      { customerId: 'a', recipeId: 'stocked' },
    ])
  })

  it('keeps jar-fill hard constraints recipe-specific during maximum-cost Stage 2', async () => {
    const result = await optimizeBatchPlan(
      {
        ...request(
          ['a', 'b', 'c', 'd'],
          ['minimum-waste', 'maximum-ingredient-cost'],
        ),
        constraints: { maxJarFillOperations: 1 },
      },
      {
        source: {
          customers: [
            customer('a', '甜味'),
            customer('b', '甜味'),
            customer('c', '清新口氣'),
            customer('d', '清新口氣'),
          ],
          candidates: [
            recipe('shared', ['檸檬'], ['甜味', '清新口氣']),
            recipe(
              'sweet-expensive',
              ['檸檬', '糖', '薄荷'],
              ['甜味'],
            ),
            recipe(
              'fresh-expensive',
              ['橙子', '糖', '薄荷'],
              ['清新口氣'],
            ),
          ],
        },
      },
    )

    expect(result.assignments).toEqual([
      { customerId: 'a', recipeId: 'shared' },
      { customerId: 'b', recipeId: 'shared' },
      { customerId: 'c', recipeId: 'shared' },
      { customerId: 'd', recipeId: 'shared' },
    ])
    expect(result.machineOperations.finalizing).toBe(1)
  })

  it('keeps the exact one-serving parity production-cost fallback after grouped maximum-cost assignments', async () => {
    const candidate = (id: string): RecipeCandidate => ({
      id,
      name: id,
      source: 'observed',
      unlockedAt: 'seasoner-unlocked',
      salePrice: 10,
      ingredients: ['檸檬'],
      effects: [{ name: '甜味', value: 5 }],
      equipment: [],
    })
    const eligible = (
      id: string,
      cost: number,
      eligibleCustomerIds: string[],
    ): EligibleOptimizationRecipe => ({
      candidate: candidate(id),
      juiceUnitIngredientCost: cost,
      eligibleCustomerIds,
      productionPath: {
        ingredientIds: [id],
        edges: [{
          key: `finish:${id}`,
          kind: 'finalizing',
          equipment: '果汁成品台',
          fromIngredientIds: [id],
          toIngredientIds: [id],
        }],
      },
    })
    const domain: BatchOptimizationModel = {
      request: request(
        ['a', 'b', 'c'],
        ['minimum-waste', 'maximum-ingredient-cost'],
      ),
      serviceableCustomerIds: ['a', 'b', 'c'],
      unresolvedCustomerIds: [],
      excludedSuppliedCustomerIds: [],
      recipes: [
        eligible('pair-ac-20', 20, ['a', 'c']),
        eligible('b-20', 20, ['b']),
        eligible('pair-ab-10', 10, ['a', 'b']),
        eligible('c-40', 40, ['c']),
      ],
    }

    const result = await highsSolverAdapter.solve(
      domain,
      domain.request.priorities!,
    )

    expect(result.metrics.totalProductionUnits).toBe(2)
    expect(result.assignments.reduce(
      (total, assignment) => {
        const selected = domain.recipes.find(
          (entry) => entry.candidate.id === assignment.recipeId,
        )
        return total + (selected?.juiceUnitIngredientCost ?? 0)
      },
      0,
    )).toBe(60)
    expect(result.metrics.totalIngredientCost).toBe(40)
  })

  it('restores real recipe identity for later machine-operation tie-breaks', async () => {
    const simple = recipe('simple', ['檸檬'], ['甜味'])
    const complex = recipe('complex', ['檸檬'], ['甜味'])
    const recipes: EligibleOptimizationRecipe[] = [
      {
        candidate: simple,
        juiceUnitIngredientCost: 10,
        eligibleCustomerIds: ['a', 'b'],
        productionPath: {
          ingredientIds: ['lemon'],
          edges: [{
            key: 'finish:simple',
            kind: 'finalizing',
            equipment: '果汁成品台',
            fromIngredientIds: ['lemon'],
            toIngredientIds: ['lemon'],
          }],
        },
      },
      {
        candidate: complex,
        juiceUnitIngredientCost: 10,
        eligibleCustomerIds: ['a', 'b'],
        productionPath: {
          ingredientIds: ['lemon'],
          edges: [
            {
              key: 'juice:complex',
              kind: 'juicing',
              equipment: '柑橘榨汁機',
              fromIngredientIds: [],
              toIngredientIds: ['lemon'],
            },
            {
              key: 'finish:complex',
              kind: 'finalizing',
              equipment: '果汁成品台',
              fromIngredientIds: ['lemon'],
              toIngredientIds: ['lemon'],
            },
          ],
        },
      },
    ]
    const domain: BatchOptimizationModel = {
      request: request(
        ['a', 'b'],
        [
          'minimum-waste',
          'maximum-ingredient-cost',
          'minimum-machine-operations',
        ],
      ),
      serviceableCustomerIds: ['a', 'b'],
      unresolvedCustomerIds: [],
      excludedSuppliedCustomerIds: [],
      recipes,
    }

    const result = await highsSolverAdapter.solve(
      domain,
      domain.request.priorities!,
    )

    expect(result.assignments).toEqual([
      { customerId: 'a', recipeId: 'simple' },
      { customerId: 'b', recipeId: 'simple' },
    ])
    expect(result.productionUnitsByRecipeId).toEqual({ simple: 1 })
    expect(result.metrics.machineOperations).toBe(1)
  })

  it('keeps zero-slack maximum-cost machine continuation exact while projecting assignment flow', async () => {
    const simpleRecipe = (
      id: string,
      eligibleCustomerIds: string[],
    ): EligibleOptimizationRecipe => ({
      candidate: recipe(id, ['檸檬'], ['甜味']),
      juiceUnitIngredientCost: 10,
      eligibleCustomerIds,
      productionPath: {
        ingredientIds: [id],
        edges: [{
          key: `finish:${id}`,
          kind: 'finalizing',
          equipment: '果汁成品台',
          fromIngredientIds: [id],
          toIngredientIds: [id],
        }],
      },
    })
    const complexRecipe = (
      id: string,
      eligibleCustomerIds: string[],
    ): EligibleOptimizationRecipe => ({
      candidate: recipe(id, ['檸檬'], ['甜味']),
      juiceUnitIngredientCost: 10,
      eligibleCustomerIds,
      productionPath: {
        ingredientIds: [id],
        edges: [
          {
            key: `juice:${id}`,
            kind: 'juicing',
            equipment: '柑橘榨汁機',
            fromIngredientIds: [],
            toIngredientIds: [id],
          },
          {
            key: `finish:${id}`,
            kind: 'finalizing',
            equipment: '果汁成品台',
            fromIngredientIds: [id],
            toIngredientIds: [id],
          },
        ],
      },
    })
    const domain: BatchOptimizationModel = {
      request: request(
        ['a', 'b', 'c', 'd'],
        [
          'minimum-waste',
          'maximum-ingredient-cost',
          'minimum-machine-operations',
        ],
      ),
      serviceableCustomerIds: ['a', 'b', 'c', 'd'],
      unresolvedCustomerIds: [],
      excludedSuppliedCustomerIds: [],
      recipes: [
        simpleRecipe('ab-simple', ['a', 'b']),
        complexRecipe('ab-complex', ['a', 'b']),
        simpleRecipe('cd-simple', ['c', 'd']),
        complexRecipe('cd-complex', ['c', 'd']),
      ],
    }

    const result = await highsSolverAdapter.solve(
      domain,
      domain.request.priorities!,
    )

    expect(result.metrics.totalProductionUnits).toBe(2)
    expect(result.metrics.machineOperations).toBe(2)
    expect(result.productionUnitsByRecipeId).toEqual({
      'ab-simple': 1,
      'cd-simple': 1,
    })
    expect(result.assignments).toEqual([
      { customerId: 'a', recipeId: 'ab-simple' },
      { customerId: 'b', recipeId: 'ab-simple' },
      { customerId: 'c', recipeId: 'cd-simple' },
      { customerId: 'd', recipeId: 'cd-simple' },
    ])
  })

  it('does not group a later minimum-waste stage after an assignment-sensitive objective', async () => {
    const result = await optimizeBatchPlan(
      {
        ...request(
          ['a', 'b'],
          ['maximum-ingredient-cost', 'minimum-waste'],
        ),
      },
      {
        source: {
          customers: [
            customer('a', '甜味'),
            customer('b', '甜味'),
          ],
          candidates: [
            recipe('cheap', ['檸檬'], ['甜味']),
            recipe(
              'expensive',
              ['檸檬', '糖', '薄荷'],
              ['甜味'],
            ),
          ],
        },
      },
    )

    expect(result.assignments.every(
      (assignment) => assignment.recipeId === 'expensive',
    )).toBe(true)
    expect(result.leftoverServings).toBe(0)
  })

  it('keeps inventory-only maximum-coverage authority ahead of minimum-waste', async () => {
    const result = await optimizeBatchPlan(
      {
        ...request(['a', 'b']),
        materialSourceMode: 'inventory-only',
        materialInventory: {
          ingredientUnits: { lemon: 1 },
          intermediateJuiceUnits: {},
        },
      },
      {
        source: {
          customers: [
            customer('a', '甜味'),
            customer('b', '清新口氣'),
          ],
          candidates: [
            recipe('sweet', ['檸檬'], ['甜味']),
            recipe('fresh', ['橙子'], ['清新口氣']),
          ],
        },
      },
    )

    expect(result.assignments).toEqual([
      { customerId: 'a', recipeId: 'sweet' },
    ])
    expect(result.inventoryUnfulfilledCustomers).toEqual(['b'])
  })
})


// Independent finite-domain oracle for the tiny proof fixtures. At minimum
// waste, each used identity needs exactly ceil(assigned / 2) units because
// there is no initial stock, production cap or jar hard constraint.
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

type ProofFixes = Parameters<typeof tryDerivePostMachineProductionCostFix>[1]

describe('zero-slack post-machine implied production cost', () => {
  it('derives only a finite exact cost from the narrow complete prefix and safety gate', () => {
    const domain = proofDomain()
    const fixes: ProofFixes = [
      { objective: 'productionUnits', value: 2 },
      { objective: 'negativeAssignedIngredientCost', value: -40 },
      { objective: 'machineOperations', value: 2 },
    ]
    expect(tryDerivePostMachineProductionCostFix(domain, fixes)).toBe(20)
    const withFix = (index: number, value: number): ProofFixes =>
      fixes.map((fix, i) => i === index ? { ...fix, value } : fix)
    const withRequest = (overrides: Partial<OptimizationRequest>): BatchOptimizationModel =>
      ({ ...domain, request: { ...domain.request, ...overrides } })
    const withRecipe = (overrides: Partial<EligibleOptimizationRecipe>): BatchOptimizationModel =>
      ({ ...domain, recipes: [{ ...domain.recipes[0], ...overrides }, ...domain.recipes.slice(1)] })
    const rejected: Array<[string, BatchOptimizationModel, ProofFixes]> = [
      ['missing machine fix', domain, fixes.slice(0, 2)],
      ['different order', domain, [fixes[1], fixes[0], fixes[2]]],
      ['different third objective', domain, [...fixes.slice(0, 2), { objective: 'jarFillOperations', value: 2 }]],
      ['extra prefix', domain, [...fixes, { objective: 'cost', value: 20 }]],
      ['one spare serving', { ...domain, serviceableCustomerIds: ['a', 'b', 'c'] }, fixes],
      ['negative slack', domain, withFix(0, 1)],
      ['inventory-only', withRequest({ materialSourceMode: 'inventory-only' }), fixes],
      ['existing servings', withRecipe({ initialFinishedServings: 1 }), fixes],
      ['malformed servings', withRecipe({ initialFinishedServings: -1 }), fixes],
      ['filled jar with empty jar', withRequest({ initialAvailableJuiceJars: [
        { recipeId: 'r-all', servings: 1 }, { recipeId: null, servings: 0 },
      ] }), fixes],
      ['all jars occupied', withRequest({ initialAvailableJuiceJars: [{ recipeId: 'r-all', servings: 1 }] }), fixes],
      ['recipe-specific cap', withRecipe({ maxProductionUnits: 2 }), fixes],
      ['jar type hard limit', withRequest({ constraints: { maxJarTypeSwitches: 0 } }), fixes],
      ['jar fill hard limit', withRequest({ constraints: { maxJarFillOperations: 2 } }), fixes],
      ['odd assigned cost', domain, withFix(1, -39)],
      ['positive negative-cost fix', domain, withFix(1, 40)],
      ['unsafe prefix integer', domain, withFix(1, -Number.MAX_SAFE_INTEGER - 1)],
      ['nonfinite prefix', domain, withFix(1, -Infinity)],
      ['nonintegral machine fix', domain, withFix(2, 1.5)],
      ['negative machine fix', domain, withFix(2, -1)],
      ['assigned cost exceeds bound', domain, withFix(1, -42)],
      ['fractional coefficient', withRecipe({ juiceUnitIngredientCost: 10.5 }), fixes],
      ['negative coefficient', withRecipe({ juiceUnitIngredientCost: -1 }), fixes],
      ['nonfinite coefficient', withRecipe({ juiceUnitIngredientCost: NaN }), fixes],
      ['unsafe sum bound', withRecipe({ juiceUnitIngredientCost: Number.MAX_SAFE_INTEGER }), fixes],
      ['empty recipes', { ...domain, recipes: [] }, fixes],
    ]
    for (const [label, candidateDomain, candidateFixes] of rejected) {
      expect(tryDerivePostMachineProductionCostFix(candidateDomain, candidateFixes), label).toBeNull()
    }
  })

  it('skips the cost MILP but still solves original identities for a strictly better kinds tie-break', async () => {
    const domain = proofDomain()
    const oracle = exhaustiveProofVectors(domain)
    expect(oracle).toHaveLength(16)
    expect(oracle[0]).toEqual([2, -40, 2, 20, 1])
    expect(oracle).toContainEqual([2, -40, 2, 20, 2])
    const info = vi.spyOn(console, 'info').mockImplementation(() => {})
    try {
      const result = await highsSolverAdapter.solve(domain, proofPriorities)
      expect(verifiedProofVector(domain, result)).toEqual(oracle[0])
      expect(result.productionUnitsByRecipeId).toEqual({ 'r-all': 2 })
      const events = proofStageEvents(info.mock.calls)
      expect(events.filter((e) => e.step === 'objective-implied-fix')).toEqual([
        expect.objectContaining({ index: 4, objective: 'cost', optimum: 20, proof: 'zero-slack-post-machine' }),
      ])
      expect(events.filter((e) => e.objective === 'cost' && (
        e.step === 'generic-model-built' || e.step === 'generic-solve-start'
      ))).toEqual([])
      expect(events).toContainEqual(expect.objectContaining({
        step: 'objective-fixed', index: 3, objective: 'machineOperations', optimum: 2,
      }))
      expect(events).toContainEqual(expect.objectContaining({
        step: 'generic-model-built', index: 5, objective: 'kinds',
        fixedObjectives: 4, recipes: 3, groupedAssignments: 0, relaxedAssignments: 0,
      }))
      expect(events).toContainEqual(expect.objectContaining({
        step: 'generic-solve-end', index: 5, objective: 'kinds', status: 'optimal',
      }))
    } finally {
      info.mockRestore()
    }
  })

  it('retains the real post-machine cost solve when one serving is unused', async () => {
    const domain = proofDomain(['a', 'b', 'c'], [
      proofRecipe('pair-ac-20', 20, ['a', 'c']),
      proofRecipe('b-20', 20, ['b']),
      proofRecipe('pair-ab-10', 10, ['a', 'b']),
      proofRecipe('c-40', 40, ['c']),
    ])
    const oracle = exhaustiveProofVectors(domain)
    expect(oracle).toHaveLength(8)
    expect(oracle[0]).toEqual([2, -60, 2, 40, 2])
    expect(oracle).toContainEqual([2, -60, 2, 50, 2])
    const info = vi.spyOn(console, 'info').mockImplementation(() => {})
    try {
      const result = await highsSolverAdapter.solve(domain, proofPriorities)
      expect(verifiedProofVector(domain, result)).toEqual(oracle[0])
      const events = proofStageEvents(info.mock.calls)
      expect(events.filter((e) => e.step === 'objective-implied-fix')).toEqual([])
      expect(events).toContainEqual(expect.objectContaining({
        step: 'generic-model-built', index: 4, objective: 'cost', fixedObjectives: 3,
      }))
      expect(events).toContainEqual(expect.objectContaining({
        step: 'generic-solve-end', index: 4, objective: 'cost', status: 'optimal',
      }))
    } finally {
      info.mockRestore()
    }
  })

  it('returns a real physical production plan rather than a grouped machine witness', async () => {
    const customerIds = ['a', 'b']
    const info = vi.spyOn(console, 'info').mockImplementation(() => {})
    try {
      const result = await optimizeBatchPlan(request(customerIds, proofPriorities), {
        source: {
          customers: [
            customer('a', '甜味'),
            customer('b', '清新口氣'),
          ],
          candidates: [recipe('shared', ['檸檬', '糖', '薄荷'], ['甜味', '清新口氣'])],
        },
      })
      expect(result.assignments).toEqual([
        { customerId: 'a', recipeId: 'shared' },
        { customerId: 'b', recipeId: 'shared' },
      ])
      expect(result.recipePlans).toHaveLength(1)
      expect(result.recipePlans[0].juiceUnits).toBe(1)
      expect(result.assignedServings).toBe(2)
      expect(result.producedServings).toBe(2)
      expect(result.leftoverServings).toBe(0)
      expect(result.totalIngredientCost).toBe(result.shoppingList.reduce(
        (total, item) => total + item.totalCost, 0,
      ))
      expect(result.machineOperations.total).toBe(result.productionSteps.reduce(
        (total, step) => total + step.operationCount, 0,
      ))
      expect(proofStageEvents(info.mock.calls)).toContainEqual(expect.objectContaining({
        step: 'objective-implied-fix', objective: 'cost', optimum: result.totalIngredientCost,
      }))
    } finally {
      info.mockRestore()
    }
  })
})
