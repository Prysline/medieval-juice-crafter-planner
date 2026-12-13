import { Model, sum } from '@bubblyworld/highs-ts'
import { auditZeroSlackMachineBounds } from './optimizerDevZeroSlackMachineBoundAudit'
import { PROCESSING_STACK_CAPACITY } from './inventoryRules'
import { juiceStateIdentity } from './juiceStateIdentity'
import {
  finalizingEdgesAreRecipeIdentityUnique,
  machineOperationBreakdownForSelection,
  minimumRecipeKindsFromFinalizingBound,
  prepareMinimumCostStageCertificate,
  repairMachineOperationWitness,
  type RecipeUnitSelection,
} from './optimizerCertificates'
import { reduceMachineCertificatePartitionDomain } from './optimizerMachinePartitionReduction'
import { PlanningUserError } from './planningErrors'
import type { ProductionStepKind } from './productionPlan'
import type {
  BatchOptimizerSolver,
  BatchSolverSolution,
} from './optimizerSolver'
import {
  minimumJarTypeSwitchesForRecipeIds,
  normalizedInitialCarriedJuiceJars,
  type BatchOptimizationModel,
  type OptimizationCriterion,
} from './optimizerModel'

type ObjectiveKey =
  | 'cost'
  | 'productionUnits'
  | 'kinds'
  | 'negativeAssignedIngredientCost'
  | 'negativeKnownRevenue'
  | 'negativeKnownGrossProfit'
  | 'machineOperations'
  | 'jarFillOperations'
  | 'jarSwitches'
  | 'negativeEmptiedInitialJars'
  | 'negativeAssignedCustomers'
  | 'inventoryShortfall'

type IntVariable = ReturnType<Model['intVar']>
type BoolVariable = ReturnType<Model['boolVar']>

const PRODUCTION_CERTIFICATE_RECIPE_COUNT_GATE = 3000

interface ObjectiveFix {
  objective: ObjectiveKey
  value: number
}

function requiredFiniteNumber(
  value: number | undefined,
  label: string,
): number {
  if (value === undefined || !Number.isFinite(value)) {
    throw new Error(`HiGHS returned invalid ${label}`)
  }
  return value
}

function criterionKey(
  criterion: OptimizationCriterion,
): ObjectiveKey {
  if (criterion === 'minimum-cost') return 'cost'
  if (criterion === 'minimum-waste') return 'productionUnits'
  if (criterion === 'maximum-ingredient-cost') {
    return 'negativeAssignedIngredientCost'
  }
  if (criterion === 'maximum-known-revenue') return 'negativeKnownRevenue'
  if (criterion === 'maximum-known-gross-profit') {
    return 'negativeKnownGrossProfit'
  }
  if (criterion === 'minimum-machine-operations') {
    return 'machineOperations'
  }
  return 'jarFillOperations'
}

function objectiveOrder(
  priorities: OptimizationCriterion[],
  includeInitialJarReleaseTieBreak: boolean,
  maximizeAssignedCustomers: boolean,
): ObjectiveKey[] {
  const explicit = priorities.map(criterionKey)
  const fallback: ObjectiveKey[] = [
    'cost',
    ...(includeInitialJarReleaseTieBreak
      ? (['negativeEmptiedInitialJars'] as const)
      : []),
    'productionUnits',
    'machineOperations',
    'kinds',
  ]
  return [
    ...new Set([
      ...(maximizeAssignedCustomers
        ? (['negativeAssignedCustomers'] as const)
        : []),
      ...explicit,
      ...fallback,
    ]),
  ]
}

interface HighsStageOptions {
  relaxAssignmentVariables?: boolean
  aggregateEquivalentAssignments?: boolean
  aggregateEquivalentMaximumCostAssignments?: boolean
  aggregateEquivalentMaximumCostProductionUnits?: boolean
  exactGroupedAssignmentCapacity?: boolean
  zeroSlackProjectedKinds?: boolean
  zeroSlackMachineBounds?: ReturnType<typeof auditZeroSlackMachineBounds>
  tightenRecipeBoundsFromMinimumCostFix?: boolean
  tightenRecipeBoundsFromCustomerCapacity?: boolean
  tightenOperationBoundsFromRecipeBounds?: boolean
  productionCostFix?: number
  machineOperationActiveEdgeLowerBound?: boolean
  machineOperationKinds?: Set<ProductionStepKind>
  fixedRecipeUnits?: Map<string, number>
  productionUnitsLowerBound?: number
  productionUnitsFix?: number
  allowUnassignedCustomers?: boolean
}

export function minimumWasteEquivalentAssignmentGroupingIsSafe(
  domain: BatchOptimizationModel,
): boolean {
  if (domain.request.materialSourceMode === 'inventory-only') {
    return false
  }
  if (
    domain.recipes.some(
      (recipe) => recipe.maxProductionUnits !== undefined,
    )
  ) {
    return false
  }

  const initialJars = normalizedInitialCarriedJuiceJars(
    domain.request,
  )
  const emptyJarCount = initialJars.filter(
    (jar) => !jar.recipeId || jar.servings <= 0,
  ).length
  if (emptyJarCount === 0) return false

  const maxJarTypeSwitches =
    domain.request.constraints?.maxJarTypeSwitches
  if (
    typeof maxJarTypeSwitches === 'number' &&
    Number.isFinite(maxJarTypeSwitches)
  ) {
    return false
  }

  return true
}

function maximumIngredientCostGroupedProductionIsSafe(
  domain: BatchOptimizationModel,
): boolean {
  if (!minimumWasteEquivalentAssignmentGroupingIsSafe(domain)) {
    return false
  }

  const maxJarFillOperations =
    domain.request.constraints?.maxJarFillOperations
  return !(
    typeof maxJarFillOperations === 'number' &&
    Number.isFinite(maxJarFillOperations)
  )
}

function postMaximumIngredientCostPairParitySlack(
  domain: BatchOptimizationModel,
  fixes: ObjectiveFix[],
): number | null {
  if (!maximumIngredientCostGroupedProductionIsSafe(domain)) {
    return null
  }
  if (
    fixes.length !== 2 ||
    fixes[0].objective !== 'productionUnits' ||
    fixes[1].objective !== 'negativeAssignedIngredientCost'
  ) {
    return null
  }
  if (
    domain.recipes.some(
      (recipe) => (recipe.initialFinishedServings ?? 0) > 0,
    )
  ) {
    return null
  }

  const productionUnits = fixes[0].value
  if (!Number.isInteger(productionUnits) || productionUnits < 0) {
    return null
  }

  const globalSlack =
    productionUnits * 2 - domain.serviceableCustomerIds.length
  if (
    !Number.isInteger(globalSlack) ||
    globalSlack < 0 ||
    globalSlack > 1
  ) {
    return null
  }

  return globalSlack
}

// With no finished stock and full coverage, a_r <= 2*x_r for every
// original recipe. Zero global slack forces a_r = 2*x_r for every r.
// The assigned-cost coefficient is the same batch-cost coefficient as x_r,
// so every feasible solution at the first two exact fixes has C = A/2.
// Intersecting that set with an exact machine fix cannot change this identity.
// This is only a value proof: never reuse a grouped machine assignment as
// the final identity solution, and never pass truncated fixes to a solver.
export function tryDerivePostMachineProductionCostFix(
  domain: BatchOptimizationModel,
  fixes: ObjectiveFix[],
): number | null {
  if (
    fixes.length !== 3 ||
    fixes[2].objective !== 'machineOperations' ||
    fixes.some((fix) => !Number.isSafeInteger(fix.value)) ||
    fixes[0].value <= 0 ||
    fixes[1].value > 0 ||
    fixes[2].value < 0 ||
    postMaximumIngredientCostPairParitySlack(domain, fixes.slice(0, 2)) !== 0 ||
    domain.recipes.length === 0 ||
    normalizedInitialCarriedJuiceJars(domain.request).some(
      (jar) => jar.servings !== 0,
    )
  ) {
    return null
  }

  // Refuse malformed/non-integral coefficients, including hand-built
  // domains. The nonnegative total bound also keeps the implied arithmetic
  // within the exact JS integer range; do not round a derived optimum.
  let maxRecipeCost = 0
  for (const recipe of domain.recipes) {
    if (
      (recipe.initialFinishedServings ?? 0) !== 0 ||
      !Number.isSafeInteger(recipe.juiceUnitIngredientCost) ||
      recipe.juiceUnitIngredientCost < 0
    ) {
      return null
    }
    maxRecipeCost = Math.max(maxRecipeCost, recipe.juiceUnitIngredientCost)
  }
  const assignedCost = -fixes[1].value
  const maxAssignedCost = domain.serviceableCustomerIds.length * maxRecipeCost
  if (
    !Number.isSafeInteger(maxAssignedCost) ||
    assignedCost > maxAssignedCost
  ) {
    return null
  }
  const impliedCost = assignedCost / 2
  return Number.isSafeInteger(impliedCost) ? impliedCost : null
}

// Narrow diagnostic gate: no other objective or identity-sensitive constraint
// may enter the transportation projection. Keep all original recipe x and op.
export function zeroSlackKindsProjectionIsSafe(
  domain: BatchOptimizationModel,
  fixes: ObjectiveFix[],
): boolean {
  if (fixes.length !== 4 || fixes[3].objective !== 'cost') return false
  const cost = tryDerivePostMachineProductionCostFix(domain, fixes.slice(0, 3))
  if (cost === null || cost !== fixes[3].value) return false
  if (domain.request.materialSourceMode !== undefined &&
      domain.request.materialSourceMode !== 'normal') return false
  const customers = new Set(domain.serviceableCustomerIds)
  const ids = new Set<string>()
  // The existing grouping and assignment maps use these separators.
  const safeId = (id: string) => id.length > 0 && !/[\u001d\u001e\u001f]/.test(id)
  if (customers.size !== domain.serviceableCustomerIds.length ||
      [...customers].some(id => !safeId(id))) return false
  for (const recipe of domain.recipes) {
    const id = recipe.candidate.id
    if (!safeId(id) || ids.has(id)) return false
    ids.add(id)
    const eligible = new Set(recipe.eligibleCustomerIds)
    if (eligible.size === 0 || eligible.size !== recipe.eligibleCustomerIds.length ||
        [...eligible].some(id => !customers.has(id))) return false
  }
  return true
}

// Exact fixes must come from the preceding optimal stages, never from an
// inferred even customer count. Keep this opt-in gate narrower than the
// ordinary continuation: no unresolved/excluded selection or jar hard limit.
export function deriveZeroSlackMachineBounds(
  domain: BatchOptimizationModel,
  fixes: ObjectiveFix[],
  fullCoverage: boolean,
): ReturnType<typeof auditZeroSlackMachineBounds> | null {
  if (!fullCoverage || fixes.length !== 2 ||
      postMaximumIngredientCostPairParitySlack(domain, fixes) !== 0 ||
      fixes.some(fix => !Number.isSafeInteger(fix.value)) ||
      fixes[0].value <= 0 || fixes[1].value > 0 ||
      !Number.isSafeInteger(-fixes[1].value / 2) ||
      domain.unresolvedCustomerIds.length !== 0 ||
      domain.excludedSuppliedCustomerIds.length !== 0 ||
      domain.request.customerIds.length !== domain.serviceableCustomerIds.length ||
      new Set(domain.request.customerIds).size !== domain.serviceableCustomerIds.length ||
      domain.request.customerIds.some(id => !domain.serviceableCustomerIds.includes(id)) ||
      normalizedInitialCarriedJuiceJars(domain.request).some(jar => jar.servings !== 0)) {
    return null
  }
  try {
    const maxCost = domain.recipes.reduce((max, recipe) =>
      Math.max(max, recipe.juiceUnitIngredientCost), 0)
    const maxAssignedCost = domain.serviceableCustomerIds.length * maxCost
    if (!Number.isSafeInteger(maxAssignedCost) || -fixes[1].value > maxAssignedCost) return null
    return auditZeroSlackMachineBounds(domain, {
      fullCoverage: true, exactProductionUnits: fixes[0].value,
    }, PROCESSING_STACK_CAPACITY)
  } catch {
    return null
  }
}

function initialFinishedJarEmptyingThresholds(
  jars: readonly { recipeId: string | null; servings: number }[],
): Map<string, number[]> {
  const servingsByRecipeId = new Map<string, number[]>()

  for (const jar of jars) {
    if (!jar.recipeId || jar.servings <= 0) continue
    const current = servingsByRecipeId.get(jar.recipeId) ?? []
    current.push(jar.servings)
    servingsByRecipeId.set(jar.recipeId, current)
  }

  const thresholdsByRecipeId = new Map<string, number[]>()
  for (const [recipeId, servings] of servingsByRecipeId) {
    let cumulative = 0
    const thresholds = [...servings]
      .sort((a, b) => a - b)
      .map((value) => {
        cumulative += value
        return cumulative
      })
    thresholdsByRecipeId.set(recipeId, thresholds)
  }

  return thresholdsByRecipeId
}

function buildHighsStage(
  domain: BatchOptimizationModel,
  objective: ObjectiveKey,
  fixes: ObjectiveFix[],
  options: HighsStageOptions = {},
) {
  const model = new Model()
  const maxJuiceUnitsPerRecipe = Math.max(
    1,
    Math.ceil(domain.serviceableCustomerIds.length / 2),
  )
  const maxTotalJuiceUnits = Math.max(
    1,
    domain.serviceableCustomerIds.length,
  )
  const fixedMinimumCost = fixes.find(
    (fix) => fix.objective === 'cost',
  )?.value
  const xByRecipeId = new Map<string, IntVariable>()
  const groupedProductionUnitsByAssignmentGroupKey =
    new Map<string, IntVariable>()
  const recipeUpperBoundById = new Map<string, number>()
  const zByRecipeId = new Map<string, BoolVariable>()
  const yByCustomerRecipe = new Map<string, BoolVariable>()
  const assignedIngredientCostByAssignmentKey = new Map<string, number>()
  const operationByEdgeKey = new Map<string, IntVariable>()
  const operationKindByEdgeKey = new Map<string, ProductionStepKind>()
  const materialFlowByEdgeKey = new Map<string, IntVariable>()
  const inventoryShortfallByIngredientId = new Map<string, IntVariable>()
  const neededObjectiveKeys = new Set<ObjectiveKey>([
    objective,
    ...fixes.map((fix) => fix.objective),
  ])
  const needsAnyObjective = (...keys: ObjectiveKey[]) =>
    keys.some((key) => neededObjectiveKeys.has(key))

  const initialJars = normalizedInitialCarriedJuiceJars(
    domain.request,
  )
  const initialJarEmptyingThresholds =
    initialFinishedJarEmptyingThresholds(initialJars)
  const emptyJarCount = initialJars.filter(
    (jar) => !jar.recipeId || jar.servings <= 0,
  ).length
  const maxJarTypeSwitches =
    domain.request.constraints?.maxJarTypeSwitches
  const maxJarFillOperations =
    domain.request.constraints?.maxJarFillOperations
  const hasJarHardConstraint =
    emptyJarCount === 0 ||
    (
      typeof maxJarTypeSwitches === 'number' &&
      Number.isFinite(maxJarTypeSwitches)
    )
  const hasJarFillHardConstraint =
    typeof maxJarFillOperations === 'number' &&
    Number.isFinite(maxJarFillOperations)
  const needsJarStructure =
    needsAnyObjective('jarSwitches') || hasJarHardConstraint
  const needsRecipeUsageStructure =
    needsAnyObjective('kinds') || needsJarStructure
  if (options.zeroSlackProjectedKinds && (
    objective !== 'kinds' ||
    !zeroSlackKindsProjectionIsSafe(domain, fixes) ||
    !options.aggregateEquivalentMaximumCostAssignments ||
    !options.exactGroupedAssignmentCapacity ||
    !options.relaxAssignmentVariables ||
    options.aggregateEquivalentAssignments ||
    options.aggregateEquivalentMaximumCostProductionUnits ||
    options.allowUnassignedCustomers || options.fixedRecipeUnits ||
    options.machineOperationKinds || options.machineOperationActiveEdgeLowerBound ||
    needsJarStructure || hasJarFillHardConstraint
  )) {
    throw new Error('Invalid zero-slack projected kinds formulation')
  }
  const bounds = options.zeroSlackMachineBounds
  if (bounds && (
    objective !== 'machineOperations' ||
    fixes.length !== 2 ||
    postMaximumIngredientCostPairParitySlack(domain, fixes) !== 0 ||
    !options.aggregateEquivalentMaximumCostAssignments ||
    !options.exactGroupedAssignmentCapacity || !options.relaxAssignmentVariables ||
    !options.tightenRecipeBoundsFromCustomerCapacity ||
    !options.tightenOperationBoundsFromRecipeBounds ||
    options.productionCostFix !== -fixes[1].value / 2 ||
    options.aggregateEquivalentAssignments || options.aggregateEquivalentMaximumCostProductionUnits ||
    options.allowUnassignedCustomers || options.fixedRecipeUnits ||
    options.machineOperationKinds || options.machineOperationActiveEdgeLowerBound ||
    needsJarStructure || hasJarFillHardConstraint || needsRecipeUsageStructure
  )) throw new Error('Invalid zero-slack machine bound formulation')
  const recipeFloorById = bounds && new Map(bounds.recipeBounds.map(r => [r.id, r.floor]))
  const groupFloorByKey = bounds && new Map(bounds.groupBounds.map(g => [g.key, g.floor]))
  const edgeBoundsByKey = bounds && new Map(bounds.edges.map(e => [e.key, e]))
  const needsProductionOperations =
    needsAnyObjective('machineOperations', 'jarFillOperations') ||
    hasJarFillHardConstraint
  const needsRecipeSpecificAssignments = needsAnyObjective(
    'negativeAssignedIngredientCost',
    'negativeKnownRevenue',
    'negativeKnownGrossProfit',
    'negativeEmptiedInitialJars',
  )

  if (
    options.aggregateEquivalentAssignments &&
    options.aggregateEquivalentMaximumCostAssignments
  ) {
    throw new Error('Only one assignment grouping mode may be active')
  }

  if (
    options.aggregateEquivalentMaximumCostProductionUnits &&
    !options.aggregateEquivalentMaximumCostAssignments
  ) {
    throw new Error(
      'Maximum-cost production grouping requires maximum-cost assignment grouping',
    )
  }

  if (
    options.aggregateEquivalentMaximumCostProductionUnits &&
    (
      domain.request.materialSourceMode === 'inventory-only' ||
      needsProductionOperations ||
      needsRecipeUsageStructure ||
      options.fixedRecipeUnits
    )
  ) {
    throw new Error(
      'Maximum-cost production grouping requires recipe-insensitive production feasibility',
    )
  }

  if (
    options.aggregateEquivalentAssignments &&
    (needsRecipeSpecificAssignments || needsJarStructure)
  ) {
    throw new Error(
      'Grouped assignments require recipe-insensitive stage feasibility',
    )
  }

  if (
    options.aggregateEquivalentMaximumCostAssignments &&
    (
      needsAnyObjective(
        'negativeKnownRevenue',
        'negativeKnownGrossProfit',
        'negativeEmptiedInitialJars',
      ) ||
      needsJarStructure
    )
  ) {
    throw new Error(
      'Maximum-cost grouping requires assignment equivalence for every active fix',
    )
  }

  // A maximum-cost assignment group is exact only when every member
  // recipe has both the same service set and the same assignment-cost
  // coefficient. Customer identities can then move freely between recipes
  // inside the group without changing eligibility or the Stage 2 objective.
  // Real recipe identities are restored by the next lexicographic stage.
  const shouldGroupAssignments =
    options.aggregateEquivalentAssignments ||
    options.aggregateEquivalentMaximumCostAssignments
  const assignmentGroups = shouldGroupAssignments
    ? (() => {
        const groups = new Map<
          string,
          {
            key: string
            recipes: typeof domain.recipes
            eligibleCustomerIds: string[]
            ingredientCost?: number
          }
        >()
        for (const recipe of domain.recipes) {
          const eligibleCustomerIds = [
            ...recipe.eligibleCustomerIds,
          ].sort()
          const serviceKey = eligibleCustomerIds.join('\u001e')
          const ingredientCost =
            options.aggregateEquivalentMaximumCostAssignments
              ? recipe.juiceUnitIngredientCost
              : undefined
          const key =
            ingredientCost === undefined
              ? serviceKey
              : `${serviceKey}\u001d${ingredientCost}`
          const group = groups.get(key)
          if (group) group.recipes.push(recipe)
          else {
            groups.set(key, {
              key,
              recipes: [recipe],
              eligibleCustomerIds,
              ...(ingredientCost === undefined
                ? {}
                : { ingredientCost }),
            })
          }
        }
        return [...groups.values()]
      })()
    : null

  if (options.aggregateEquivalentMaximumCostProductionUnits) {
    // With recipe-specific production constraints disabled, X_group is
    // exactly the sum of the original integer recipe x variables in this
    // equivalence class. This mode is only entered after Stage 1 has fixed
    // the global minimum productionUnits. Therefore producing more units in
    // a group than all of its eligible customers could consume would
    // contradict that minimum; the customer-capacity upper bound is exact.
    // Later stages restore individual x.
    if (!assignmentGroups) {
      throw new Error(
        'Maximum-cost production grouping requires assignment groups',
      )
    }

    assignmentGroups.forEach((group, groupIndex) => {
      groupedProductionUnitsByAssignmentGroupKey.set(
        group.key,
        model.intVar(
          0,
          Math.max(
            0,
            Math.ceil(group.eligibleCustomerIds.length / 2),
          ),
          `x_group_${groupIndex}`,
        ),
      )
    })
  } else {
    domain.recipes.forEach((recipe, recipeIndex) => {
      const customerCapacityUpperBound = Math.max(
        1,
        Math.ceil(recipe.eligibleCustomerIds.length / 2),
      )
      const costUpperBound =
        options.tightenRecipeBoundsFromMinimumCostFix &&
        typeof fixedMinimumCost === 'number' &&
        fixedMinimumCost >= 0 &&
        recipe.juiceUnitIngredientCost > 0
          ? Math.floor(
              fixedMinimumCost / recipe.juiceUnitIngredientCost,
            )
          : maxJuiceUnitsPerRecipe
      const computedRecipeUpperBound =
        options.tightenRecipeBoundsFromMinimumCostFix ||
        options.tightenRecipeBoundsFromCustomerCapacity
          ? Math.max(
              0,
              Math.min(
                maxJuiceUnitsPerRecipe,
                customerCapacityUpperBound,
                costUpperBound,
              ),
            )
          : maxJuiceUnitsPerRecipe
      const recipeFloor = recipeFloorById?.get(recipe.candidate.id)
      if (bounds && recipeFloor === undefined) throw new Error('Missing original recipe bound')
      const recipeUpperBound = Math.min(
        recipeFloor ?? computedRecipeUpperBound,
        computedRecipeUpperBound,
        recipe.maxProductionUnits === undefined
          ? computedRecipeUpperBound
          : Math.max(0, Math.floor(recipe.maxProductionUnits)),
      )
      const x = model.intVar(
        0,
        recipeUpperBound,
        `x_${recipeIndex}`,
      )
      xByRecipeId.set(recipe.candidate.id, x)
      recipeUpperBoundById.set(
        recipe.candidate.id,
        recipeUpperBound,
      )

      if (options.fixedRecipeUnits) {
        model.addConstraint(
          x.eq(
            options.fixedRecipeUnits.get(recipe.candidate.id) ?? 0,
          ),
          `fixed_recipe_units_${recipeIndex}`,
        )
      }

      if (needsRecipeUsageStructure) {
        const z = model.boolVar(`z_${recipeIndex}`)
        zByRecipeId.set(recipe.candidate.id, z)
        if (options.zeroSlackProjectedKinds) {
          // Zero slack implies assigned servings = 2*x for EVERY recipe.
          // Thus usage is exactly positive original x, not positive group flow.
          model.addConstraint(z.minus(x).leq(0), `projected_usage_lower_${recipeIndex}`)
          model.addConstraint(x.minus(z.times(recipeUpperBound)).leq(0), `projected_usage_upper_${recipeIndex}`)
        }
      }
    })
  }

  if (domain.request.materialSourceMode === 'inventory-only') {
    const rawInventory =
      domain.request.materialInventory?.ingredientUnits ?? {}
    const intermediateInventory =
      domain.request.materialInventory?.intermediateJuiceUnits ?? {}
    const edgeByKey = new Map<
      string,
      {
        kind: ProductionStepKind
        fromIngredientIds: string[]
        secondaryFromIngredientIds?: string[]
        toIngredientIds: string[]
        addedIngredientId?: string
      }
    >()
    const producerEdgeKeyByNode = new Map<string, string>()
    const maxRecipeIngredientCount = Math.max(
      1,
      ...domain.recipes.map(
        (recipe) => recipe.productionPath.ingredientIds.length,
      ),
    )
    const materialFlowUpperBound =
      maxTotalJuiceUnits * maxRecipeIngredientCount

    for (const recipe of domain.recipes) {
      for (const edge of recipe.productionPath.edges) {
        if (edge.kind === 'finalizing') continue
        if (!edgeByKey.has(edge.key)) {
          edgeByKey.set(edge.key, {
            kind: edge.kind,
            fromIngredientIds: [...edge.fromIngredientIds],
            secondaryFromIngredientIds:
              edge.secondaryFromIngredientIds
                ? [...edge.secondaryFromIngredientIds]
                : undefined,
            toIngredientIds: [...edge.toIngredientIds],
            addedIngredientId: edge.addedIngredientId,
          })
        }
        const nodeIdentity = juiceStateIdentity(edge.toIngredientIds)
        const existingProducer = producerEdgeKeyByNode.get(nodeIdentity)
        if (existingProducer && existingProducer !== edge.key) {
          throw new Error(
            `Multiple optimizer production edges produce intermediate node ${nodeIdentity}`,
          )
        }
        producerEdgeKeyByNode.set(nodeIdentity, edge.key)
      }
    }

    let materialEdgeIndex = 0
    for (const edgeKey of edgeByKey.keys()) {
      materialFlowByEdgeKey.set(
        edgeKey,
        model.intVar(
          0,
          Math.max(1, materialFlowUpperBound),
          `material_flow_${materialEdgeIndex}`,
        ),
      )
      materialEdgeIndex += 1
    }

    const demandTermsByNode = new Map<
      string,
      ReturnType<IntVariable['times']>[]
    >()
    const addNodeDemand = (
      ingredientIds: string[],
      term: ReturnType<IntVariable['times']>,
    ) => {
      const identity = juiceStateIdentity(ingredientIds)
      const current = demandTermsByNode.get(identity)
      if (current) current.push(term)
      else demandTermsByNode.set(identity, [term])
    }

    for (const recipe of domain.recipes) {
      const x = xByRecipeId.get(recipe.candidate.id)
      if (!x) continue
      for (const edge of recipe.productionPath.edges) {
        if (edge.kind !== 'finalizing') continue
        addNodeDemand(edge.fromIngredientIds, x.times(1))
      }
    }

    for (const [edgeKey, edge] of edgeByKey) {
      const flow = materialFlowByEdgeKey.get(edgeKey)
      if (!flow) continue

      if (edge.kind === 'seasoning' || edge.kind === 'blending') {
        addNodeDemand(edge.fromIngredientIds, flow.times(1))
      }
      if (
        edge.kind === 'blending' &&
        edge.secondaryFromIngredientIds &&
        edge.secondaryFromIngredientIds.length > 0
      ) {
        addNodeDemand(
          edge.secondaryFromIngredientIds,
          flow.times(1),
        )
      }
    }

    let materialNodeIndex = 0
    for (const [nodeIdentity, producerEdgeKey] of producerEdgeKeyByNode) {
      const flow = materialFlowByEdgeKey.get(producerEdgeKey)
      if (!flow) continue
      const demandTerms = demandTermsByNode.get(nodeIdentity) ?? []
      const stock = Math.max(
        0,
        Math.floor(intermediateInventory[nodeIdentity] ?? 0),
      )
      const demand = sum(...demandTerms)

      model.addConstraint(
        demand.minus(flow).leq(stock),
        `material_stock_${materialNodeIndex}`,
      )
      model.addConstraint(
        flow.minus(demand).leq(0),
        `material_no_overproduction_${materialNodeIndex}`,
      )
      materialNodeIndex += 1
    }

    const rawFlowTermsByIngredientId = new Map<
      string,
      ReturnType<IntVariable['times']>[]
    >()
    for (const [edgeKey, edge] of edgeByKey) {
      if (!edge.addedIngredientId) continue
      const flow = materialFlowByEdgeKey.get(edgeKey)
      if (!flow) continue
      const current =
        rawFlowTermsByIngredientId.get(edge.addedIngredientId)
      const term = flow.times(1)
      if (current) current.push(term)
      else {
        rawFlowTermsByIngredientId.set(
          edge.addedIngredientId,
          [term],
        )
      }
    }

    let rawIngredientIndex = 0
    for (const [ingredientId, terms] of rawFlowTermsByIngredientId) {
      const available = Math.max(
        0,
        Math.floor(rawInventory[ingredientId] ?? 0),
      )
      const usage = sum(...terms)

      if (objective === 'inventoryShortfall') {
        const shortfall = model.intVar(
          0,
          Math.max(1, materialFlowUpperBound),
          `inventory_shortfall_${rawIngredientIndex}`,
        )
        inventoryShortfallByIngredientId.set(
          ingredientId,
          shortfall,
        )
        model.addConstraint(
          usage.minus(shortfall).leq(available),
          `raw_inventory_${rawIngredientIndex}`,
        )
      } else {
        model.addConstraint(
          usage.leq(available),
          `raw_inventory_${rawIngredientIndex}`,
        )
      }
      rawIngredientIndex += 1
    }

    if (
      objective === 'inventoryShortfall' &&
      inventoryShortfallByIngredientId.size === 0
    ) {
      inventoryShortfallByIngredientId.set(
        '__none__',
        model.intVar(0, 0, 'inventory_shortfall_zero'),
      )
    }
  }

  if (assignmentGroups) {
    domain.serviceableCustomerIds.forEach(
      (customerId, customerIndex) => {
        const assignmentVars: BoolVariable[] = []

        assignmentGroups.forEach((group, groupIndex) => {
          if (!group.eligibleCustomerIds.includes(customerId)) return

          const y = options.relaxAssignmentVariables
            ? model.numVar(
                0,
                1,
                `y_${customerIndex}_${groupIndex}`,
              )
            : model.boolVar(`y_${customerIndex}_${groupIndex}`)
          const assignmentKey =
            `${customerId}\u001f${group.key}`
          yByCustomerRecipe.set(assignmentKey, y)
          if (
            options.aggregateEquivalentMaximumCostAssignments &&
            group.ingredientCost !== undefined
          ) {
            assignedIngredientCostByAssignmentKey.set(
              assignmentKey,
              group.ingredientCost,
            )
          }
          assignmentVars.push(y)
        })

        const assignedCustomer = sum(...assignmentVars)
        model.addConstraint(
          options.allowUnassignedCustomers
            ? assignedCustomer.leq(1)
            : assignedCustomer.eq(1),
          `customer_${customerIndex}`,
        )
      },
    )

    assignmentGroups.forEach((group, groupIndex) => {
      const assignmentVars = group.eligibleCustomerIds.flatMap(
        (customerId) => {
          const y = yByCustomerRecipe.get(
            `${customerId}\u001f${group.key}`,
          )
          return y ? [y] : []
        },
      )
      const groupedProductionUnits =
        groupedProductionUnitsByAssignmentGroupKey.get(group.key)
      const capacityTerms = groupedProductionUnits
        ? [groupedProductionUnits.times(2)]
        : group.recipes.flatMap((recipe) => {
            const x = xByRecipeId.get(recipe.candidate.id)
            return x ? [x.times(2)] : []
          })
      const finishedServings = group.recipes.reduce(
        (sum, recipe) => sum + (recipe.initialFinishedServings ?? 0),
        0,
      )

      if (groupFloorByKey) {
        const floor = groupFloorByKey.get(JSON.stringify([
          group.eligibleCustomerIds, group.ingredientCost,
        ]))
        if (floor === undefined) throw new Error('Missing original group bound')
        const originalUnits = group.recipes.map(recipe => {
          const x = xByRecipeId.get(recipe.candidate.id)
          if (!x) throw new Error('Missing original recipe variable')
          return x
        })
        model.addConstraint(sum(...originalUnits).leq(floor), `zero_slack_group_floor_${groupIndex}`)
      }
      const groupedCapacity =
        sum(...assignmentVars).minus(sum(...capacityTerms))
      model.addConstraint(
        options.exactGroupedAssignmentCapacity
          ? groupedCapacity.eq(finishedServings)
          : groupedCapacity.leq(finishedServings),
        `capacity_${groupIndex}`,
      )
    })
  } else {
    domain.serviceableCustomerIds.forEach(
      (customerId, customerIndex) => {
        const assignmentVars: BoolVariable[] = []

        domain.recipes.forEach((recipe, recipeIndex) => {
          if (!recipe.eligibleCustomerIds.includes(customerId)) {
            return
          }

          const y = model.boolVar(
            `y_${customerIndex}_${recipeIndex}`,
          )
          const assignmentKey =
            `${customerId}\u001f${recipe.candidate.id}`
          yByCustomerRecipe.set(assignmentKey, y)
          if (needsAnyObjective('negativeAssignedIngredientCost')) {
            assignedIngredientCostByAssignmentKey.set(
              assignmentKey,
              recipe.juiceUnitIngredientCost,
            )
          }
          assignmentVars.push(y)
        })

        const assignedCustomer = sum(...assignmentVars)
        model.addConstraint(
          options.allowUnassignedCustomers
            ? assignedCustomer.leq(1)
            : assignedCustomer.eq(1),
          `customer_${customerIndex}`,
        )
      },
    )

    domain.recipes.forEach((recipe, recipeIndex) => {
      const x = xByRecipeId.get(recipe.candidate.id)
      if (!x) return

      const assignmentVars = recipe.eligibleCustomerIds.flatMap(
        (customerId) => {
          const y = yByCustomerRecipe.get(
            `${customerId}\u001f${recipe.candidate.id}`,
          )
          return y ? [y] : []
        },
      )

      const assignedServings = sum(...assignmentVars)
      model.addConstraint(
        assignedServings
          .minus(x.times(2))
          .leq((recipe.initialFinishedServings ?? 0)),
        `capacity_${recipeIndex}`,
      )

      const z = zByRecipeId.get(recipe.candidate.id)
      if (z) {
        const assignmentUpperBound = Math.max(
          1,
          recipe.eligibleCustomerIds.length,
        )
        model.addConstraint(
          assignedServings
            .minus(z.times(assignmentUpperBound))
            .leq(0),
          `usage_upper_${recipeIndex}`,
        )
        model.addConstraint(
          z.minus(assignedServings).leq(0),
          `usage_lower_${recipeIndex}`,
        )
      }
    })
  }

  if (needsProductionOperations) {
    const quantityTermsByEdgeKey = new Map<
      string,
      ReturnType<IntVariable['times']>[]
    >()
    const quantityUpperBoundByEdgeKey = new Map<string, number>()

    for (const recipe of domain.recipes) {
      const x = xByRecipeId.get(recipe.candidate.id)
      if (!x) continue

      const multiplicityByEdgeKey = new Map<string, number>()
      for (const edge of recipe.productionPath.edges) {
        if (
          options.machineOperationKinds &&
          !options.machineOperationKinds.has(edge.kind)
        ) {
          continue
        }
        const existingKind = operationKindByEdgeKey.get(edge.key)
        if (existingKind && existingKind !== edge.kind) {
          throw new Error(
            `Production edge ${edge.key} changed kind from ${existingKind} to ${edge.kind}`,
          )
        }
        operationKindByEdgeKey.set(edge.key, edge.kind)
        multiplicityByEdgeKey.set(
          edge.key,
          (multiplicityByEdgeKey.get(edge.key) ?? 0) + 1,
        )
      }

      for (const [edgeKey, multiplicity] of multiplicityByEdgeKey) {
        const terms = quantityTermsByEdgeKey.get(edgeKey)
        const term = x.times(multiplicity)
        if (terms) terms.push(term)
        else quantityTermsByEdgeKey.set(edgeKey, [term])
        quantityUpperBoundByEdgeKey.set(
          edgeKey,
          (quantityUpperBoundByEdgeKey.get(edgeKey) ?? 0) +
            multiplicity *
              (recipeUpperBoundById.get(recipe.candidate.id) ??
                maxJuiceUnitsPerRecipe),
        )
      }
    }

    ;[...quantityTermsByEdgeKey.entries()].forEach(
      ([edgeKey, quantityTerms], edgeIndex) => {
        const edgeBound = edgeBoundsByKey?.get(edgeKey)
        if (bounds && !edgeBound) throw new Error('Missing original edge bound')
        const originalQuantityUpperBound = quantityUpperBoundByEdgeKey.get(edgeKey) ?? 0
        const quantityUpperBound = edgeBound
          ? Math.min(originalQuantityUpperBound, edgeBound.quantity.groupFloor, edgeBound.quantity.groupGlobal)
          : originalQuantityUpperBound
        const operationUpperBound =
          options.machineOperationActiveEdgeLowerBound
            ? 1
            : options.tightenOperationBoundsFromRecipeBounds
              ? Math.min(
                  maxTotalJuiceUnits,
                  Math.ceil(
                    quantityUpperBound / PROCESSING_STACK_CAPACITY,
                  ),
                )
              : maxTotalJuiceUnits
        const operationCount = model.intVar(
          0,
          operationUpperBound,
          `op_${edgeIndex}`,
        )
        operationByEdgeKey.set(edgeKey, operationCount)
        const quantityExpression = sum(...quantityTerms)
        // Retain q, its multiplicities and every original op variable.
        // ceil(q_upper / stack) caps only the minimum-operation witness;
        // this is safe here because ALL op have positive unit objective cost
        // and no other constraint requires nonminimal op.
        if (edgeBound) model.addConstraint(
          quantityExpression.leq(quantityUpperBound),
          `zero_slack_quantity_upper_${edgeIndex}`,
        )

        model.addConstraint(
          options.machineOperationActiveEdgeLowerBound
            ? quantityExpression
                .minus(
                  operationCount.times(
                    Math.max(1, quantityUpperBound),
                  ),
                )
                .leq(0)
            : quantityExpression
                .minus(
                  operationCount.times(PROCESSING_STACK_CAPACITY),
                )
                .leq(0),
          `operation_capacity_${edgeIndex}`,
        )
        model.addConstraint(
          operationCount.minus(quantityExpression).leq(0),
          `operation_usage_${edgeIndex}`,
        )
      },
    )
  }

  const costExpression =
    needsAnyObjective('cost', 'negativeKnownGrossProfit') ||
    typeof options.productionCostFix === 'number'
      ? sum(
        ...domain.recipes.flatMap((recipe) => {
          const x = xByRecipeId.get(recipe.candidate.id)
          return x ? [x.times(recipe.juiceUnitIngredientCost)] : []
        }),
      )
      : undefined

  if (
    costExpression &&
    typeof options.productionCostFix === 'number'
  ) {
    model.addConstraint(
      costExpression.eq(options.productionCostFix),
      'production_cost_fix',
    )
  }

  const productionUnitsExpression =
    needsAnyObjective('productionUnits') ||
    typeof options.productionUnitsLowerBound === 'number' ||
    typeof options.productionUnitsFix === 'number'
      ? sum(
          ...(groupedProductionUnitsByAssignmentGroupKey.size > 0
            ? [...groupedProductionUnitsByAssignmentGroupKey.values()]
            : domain.recipes.flatMap((recipe) => {
                const x = xByRecipeId.get(recipe.candidate.id)
                return x ? [x] : []
              })),
        )
      : undefined

  if (
    productionUnitsExpression &&
    typeof options.productionUnitsLowerBound === 'number'
  ) {
    model.addConstraint(
      productionUnitsExpression
        .times(-1)
        .leq(-Math.max(0, Math.floor(options.productionUnitsLowerBound))),
      'production_units_lower_bound',
    )
  }

  if (
    productionUnitsExpression &&
    typeof options.productionUnitsFix === 'number'
  ) {
    model.addConstraint(
      productionUnitsExpression.eq(
        Math.max(0, Math.floor(options.productionUnitsFix)),
      ),
      'production_units_fix',
    )
  }

  const kindExpression = needsAnyObjective('kinds')
    ? sum(
        ...domain.recipes.flatMap((recipe) => {
          const z = zByRecipeId.get(recipe.candidate.id)
          return z ? [z] : []
        }),
      )
    : undefined

  const machineOperationsExpression = needsAnyObjective('machineOperations')
    ? sum(...operationByEdgeKey.values())
    : undefined

  const jarFillOperationsExpression =
    needsAnyObjective('jarFillOperations') || hasJarFillHardConstraint
      ? sum(
          ...[...operationByEdgeKey.entries()].flatMap(
            ([edgeKey, operation]) =>
              operationKindByEdgeKey.get(edgeKey) === 'finalizing'
                ? [operation]
                : [],
          ),
        )
      : undefined

  if (jarFillOperationsExpression && hasJarFillHardConstraint) {
    model.addConstraint(
      jarFillOperationsExpression.leq(
        Math.max(0, Math.floor(maxJarFillOperations!)),
      ),
      'jar_fill_operation_hard_limit',
    )
  }

  const assignedIngredientCostExpression = needsAnyObjective(
    'negativeAssignedIngredientCost',
  )
    ? sum(
        ...[...yByCustomerRecipe.entries()].flatMap(
          ([assignmentKey, y]) => {
            const ingredientCost =
              assignedIngredientCostByAssignmentKey.get(assignmentKey)
            return ingredientCost === undefined
              ? []
              : [y.times(ingredientCost)]
          },
        ),
      )
    : undefined

  const formalCustomerIds = new Set(domain.request.formalCustomerIds)
  const knownRevenueExpression = needsAnyObjective(
    'negativeKnownRevenue',
    'negativeKnownGrossProfit',
  )
    ? sum(
        ...domain.serviceableCustomerIds.flatMap((customerId) => {
          if (!formalCustomerIds.has(customerId)) return []

          return domain.recipes.flatMap((recipe) => {
            const salePrice = recipe.candidate.salePrice
            if (salePrice === null) return []

            const y = yByCustomerRecipe.get(
              `${customerId}\u001f${recipe.candidate.id}`,
            )
            return y ? [y.times(salePrice)] : []
          })
        }),
      )
    : undefined

  const emptiedInitialJarVars: BoolVariable[] = []
  if (needsAnyObjective('negativeEmptiedInitialJars')) {
    domain.recipes.forEach((recipe, recipeIndex) => {
      const thresholds =
        initialJarEmptyingThresholds.get(recipe.candidate.id) ?? []
      if (thresholds.length === 0) return

      const assignedServings = sum(
        ...domain.serviceableCustomerIds.flatMap((customerId) => {
          const y = yByCustomerRecipe.get(
            `${customerId}\u001f${recipe.candidate.id}`,
          )
          return y ? [y] : []
        }),
      )

      let previous: BoolVariable | undefined
      thresholds.forEach((threshold, thresholdIndex) => {
        const emptied = model.boolVar(
          `initial_jar_emptied_${recipeIndex}_${thresholdIndex}`,
        )
        model.addConstraint(
          emptied.times(threshold).minus(assignedServings).leq(0),
          `initial_jar_empty_threshold_${recipeIndex}_${thresholdIndex}`,
        )
        if (previous) {
          model.addConstraint(
            emptied.minus(previous).leq(0),
            `initial_jar_empty_prefix_${recipeIndex}_${thresholdIndex}`,
          )
        }
        previous = emptied
        emptiedInitialJarVars.push(emptied)
      })
    })
  }

  const negativeEmptiedInitialJarsExpression =
    needsAnyObjective('negativeEmptiedInitialJars')
      ? sum(...emptiedInitialJarVars).times(-1)
      : undefined

  let jarSwitches: IntVariable | undefined

  if (needsJarStructure) {
    const initialRecipeIds = new Set(
      initialJars.flatMap((jar) =>
        jar.recipeId && jar.servings > 0 ? [jar.recipeId] : [],
      ),
    )
    const unmatchedKindExpression = sum(
      ...domain.recipes.flatMap((recipe) => {
        if (initialRecipeIds.has(recipe.candidate.id)) return []
        const z = zByRecipeId.get(recipe.candidate.id)
        return z ? [z] : []
      }),
    )
    jarSwitches = model.intVar(
      0,
      Math.max(0, domain.recipes.length),
      'jar_type_switches',
    )
    model.addConstraint(
      unmatchedKindExpression
        .minus(jarSwitches)
        .leq(emptyJarCount),
      'jar_switch_lower_bound',
    )
    model.addConstraint(
      jarSwitches.minus(unmatchedKindExpression).leq(0),
      'jar_switch_usage',
    )

    if (emptyJarCount === 0) {
      const cumulativeServingsByRecipe = new Map<string, number>()
      const reusableJarVars: BoolVariable[] = []

      initialJars.forEach((jar, jarIndex) => {
        if (!jar.recipeId || jar.servings <= 0) return
        const cumulative =
          (cumulativeServingsByRecipe.get(jar.recipeId) ?? 0) +
          jar.servings
        cumulativeServingsByRecipe.set(jar.recipeId, cumulative)

        const assignedServings = sum(
          ...domain.serviceableCustomerIds.flatMap((customerId) => {
            const y = yByCustomerRecipe.get(
              `${customerId}\u001f${jar.recipeId}`,
            )
            return y ? [y] : []
          }),
        )
        const reusable = model.boolVar(
          `initial_jar_reusable_${jarIndex}`,
        )
        model.addConstraint(
          reusable.times(cumulative).minus(assignedServings).leq(0),
          `initial_jar_reusable_threshold_${jarIndex}`,
        )
        reusableJarVars.push(reusable)
      })

      if (reusableJarVars.length > 0) {
        model.addConstraint(
          unmatchedKindExpression
            .minus(
              sum(...reusableJarVars).times(
                Math.max(1, domain.recipes.length),
              ),
            )
            .leq(0),
          'initial_jar_switch_requires_reusable_jar',
        )
      } else {
        model.addConstraint(
          unmatchedKindExpression.leq(0),
          'initial_jar_switch_requires_reusable_jar',
        )
      }
    }

    if (
      typeof maxJarTypeSwitches === 'number' &&
      Number.isFinite(maxJarTypeSwitches)
    ) {
      model.addConstraint(
        unmatchedKindExpression.leq(
          emptyJarCount + Math.max(0, Math.floor(maxJarTypeSwitches)),
        ),
        'jar_switch_hard_limit',
      )
    }
  }

  const assignedCustomerCountExpression =
    needsAnyObjective('negativeAssignedCustomers')
      ? sum(...yByCustomerRecipe.values())
      : undefined

  const expressions = {
    cost: costExpression,
    productionUnits: productionUnitsExpression,
    kinds: kindExpression,
    negativeAssignedIngredientCost:
      assignedIngredientCostExpression?.times(-1),
    negativeKnownRevenue: knownRevenueExpression?.times(-1),
    negativeKnownGrossProfit:
      costExpression && knownRevenueExpression
        ? costExpression.minus(knownRevenueExpression)
        : undefined,
    machineOperations: machineOperationsExpression,
    jarFillOperations: jarFillOperationsExpression,
    jarSwitches,
    negativeEmptiedInitialJars:
      negativeEmptiedInitialJarsExpression,
    negativeAssignedCustomers:
      assignedCustomerCountExpression?.times(-1),
    inventoryShortfall:
      objective === 'inventoryShortfall'
        ? sum(...inventoryShortfallByIngredientId.values())
        : undefined,
  }

  const requiredObjectiveExpression = (key: ObjectiveKey) => {
    const expression = expressions[key]
    if (!expression) {
      throw new Error(`Missing HiGHS expression for objective ${key}`)
    }
    return expression
  }

  fixes.forEach((fix, index) => {
    model.addConstraint(
      requiredObjectiveExpression(fix.objective).eq(fix.value),
      `fix_${fix.objective}_${index}`,
    )
  })

  model.minimize(requiredObjectiveExpression(objective))

  return {
    model,
    xByRecipeId,
    yByCustomerRecipe,
    operationByEdgeKey,
    inventoryShortfallByIngredientId,
  }
}


function buildPostMaximumIngredientCostPairParityStage(
  domain: BatchOptimizationModel,
  fixes: ObjectiveFix[],
) {
  const globalSlack =
    postMaximumIngredientCostPairParitySlack(domain, fixes)
  if (globalSlack === null) {
    throw new Error(
      'Post-maximum-cost pair parity preconditions are not satisfied',
    )
  }

  const groups = new Map<
    string,
    {
      eligibleCustomerIds: string[]
      ingredientCost: number
    }
  >()
  for (const recipe of domain.recipes) {
    const eligibleCustomerIds = [
      ...recipe.eligibleCustomerIds,
    ].sort()
    const ingredientCost = recipe.juiceUnitIngredientCost
    const key =
      `${eligibleCustomerIds.join('\u001e')}\u001d${ingredientCost}`
    if (!groups.has(key)) {
      groups.set(key, {
        eligibleCustomerIds,
        ingredientCost,
      })
    }
  }

  const model = new Model()
  const coverageTermsByCustomerId = new Map<
    string,
    BoolVariable[]
  >(
    domain.serviceableCustomerIds.map((customerId) => [
      customerId,
      [],
    ]),
  )
  const productionCostTerms: ReturnType<BoolVariable['times']>[] = []
  const assignedCostTerms: ReturnType<BoolVariable['times']>[] = []
  const singletonVars: BoolVariable[] = []
  const productionUnitVars: BoolVariable[] = []

  const addCoverage = (
    customerId: string,
    variable: BoolVariable,
  ) => {
    const terms = coverageTermsByCustomerId.get(customerId)
    if (!terms) {
      throw new Error(
        `Pair parity stage referenced unknown customer ${customerId}`,
      )
    }
    terms.push(variable)
  }

  ;[...groups.values()].forEach((group, groupIndex) => {
    const { eligibleCustomerIds, ingredientCost } = group

    if (globalSlack === 1) {
      eligibleCustomerIds.forEach((customerId, customerIndex) => {
        const singleton = model.boolVar(
          `single_${groupIndex}_${customerIndex}`,
        )
        singletonVars.push(singleton)
        productionUnitVars.push(singleton)
        addCoverage(customerId, singleton)
        assignedCostTerms.push(singleton.times(ingredientCost))
        productionCostTerms.push(singleton.times(ingredientCost))
      })
    }

    for (
      let leftIndex = 0;
      leftIndex < eligibleCustomerIds.length;
      leftIndex += 1
    ) {
      for (
        let rightIndex = leftIndex + 1;
        rightIndex < eligibleCustomerIds.length;
        rightIndex += 1
      ) {
        const pair = model.boolVar(
          `pair_${groupIndex}_${leftIndex}_${rightIndex}`,
        )
        productionUnitVars.push(pair)
        addCoverage(eligibleCustomerIds[leftIndex], pair)
        addCoverage(eligibleCustomerIds[rightIndex], pair)
        assignedCostTerms.push(pair.times(ingredientCost * 2))
        productionCostTerms.push(pair.times(ingredientCost))
      }
    }
  })

  domain.serviceableCustomerIds.forEach(
    (customerId, customerIndex) => {
      model.addConstraint(
        sum(...(coverageTermsByCustomerId.get(customerId) ?? []))
          .eq(1),
        `pair_cover_${customerIndex}`,
      )
    },
  )

  if (globalSlack === 1) {
    model.addConstraint(
      sum(...singletonVars).eq(1),
      'pair_singleton_total',
    )
  }

  model.addConstraint(
    sum(...productionUnitVars).eq(fixes[0].value),
    'pair_production_units_fix',
  )
  model.addConstraint(
    sum(...assignedCostTerms).eq(-fixes[1].value),
    'pair_assigned_cost_fix',
  )
  model.minimize(sum(...productionCostTerms))

  return { model }
}

async function tryPostMaximumIngredientCostPairParityOptimum(
  domain: BatchOptimizationModel,
  fixes: ObjectiveFix[],
): Promise<number | null> {
  if (
    postMaximumIngredientCostPairParitySlack(domain, fixes) === null
  ) {
    return null
  }

  const built = buildPostMaximumIngredientCostPairParityStage(
    domain,
    fixes,
  )
  const solution = await built.model.solve()
  if (solution.status !== 'optimal') return null

  return Math.round(
    requiredFiniteNumber(
      solution.objective,
      'post-maximum-cost pair-parity objective',
    ),
  )
}


function selectedRecipeUnits(
  domain: BatchOptimizationModel,
  built: ReturnType<typeof buildHighsStage>,
  solution: Awaited<ReturnType<Model['solve']>>,
): RecipeUnitSelection[] {
  return domain.recipes.flatMap((recipe) => {
    const variable = built.xByRecipeId.get(recipe.candidate.id)
    if (!variable) return []
    const units = Math.round(
      requiredFiniteNumber(
        solution.getValue(variable),
        `production units ${recipe.candidate.id}`,
      ),
    )
    return units > 0
      ? [{ recipeId: recipe.candidate.id, units }]
      : []
  })
}

function verifiedAssignmentCount(
  domain: BatchOptimizationModel,
  built: ReturnType<typeof buildHighsStage>,
  solution: Awaited<ReturnType<Model['solve']>>,
): number {
  return domain.serviceableCustomerIds.filter((customerId) =>
    domain.recipes.some((recipe) => {
      const variable = built.yByCustomerRecipe.get(
        `${customerId}\u001f${recipe.candidate.id}`,
      )
      return variable
        ? requiredFiniteNumber(
            solution.getValue(variable),
            `assignment ${customerId}/${recipe.candidate.id}`,
          ) > 0.5
        : false
    }),
  ).length
}

interface ExactProductionUnitsAtMinimumCost {
  productionUnits: number
  extraProductionUnitCostLowerBound: number
}

async function tryExactProductionUnitsAtMinimumCost(
  domain: BatchOptimizationModel,
  fixedMinimumCost: number,
): Promise<ExactProductionUnitsAtMinimumCost | null> {
  if (domain.request.materialSourceMode === 'inventory-only') {
    return null
  }
  if (
    domain.recipes.some(
      (recipe) => (recipe.initialFinishedServings ?? 0) > 0,
    )
  ) {
    return null
  }

  const productionUnits = Math.ceil(
    domain.serviceableCustomerIds.length / 2,
  )
  const extraUnitProbe = buildHighsStage(
    domain,
    'cost',
    [],
    {
      relaxAssignmentVariables: true,
      aggregateEquivalentAssignments: true,
      productionUnitsLowerBound: productionUnits + 1,
    },
  )
  const extraUnitSolution = await extraUnitProbe.model.solve()
  if (extraUnitSolution.status !== 'optimal') return null

  const extraProductionUnitCostLowerBound = Math.round(
    requiredFiniteNumber(
      extraUnitSolution.objective,
      'extra-production-unit cost lower bound',
    ),
  )
  if (extraProductionUnitCostLowerBound <= fixedMinimumCost) {
    return null
  }

  return {
    productionUnits,
    extraProductionUnitCostLowerBound,
  }
}

export interface MachineOperationCertificateSummary {
  optimum: number
  lowerBounds: {
    throughSeasoning: number
    blending: number
    finalizing: number
  }
  witnessRecipeUnits: RecipeUnitSelection[]
  witnessRepairSteps: number
  verifiedAssignmentCount: number
}

interface InternalMachineOperationCertificate
  extends MachineOperationCertificateSummary {
  built: ReturnType<typeof buildHighsStage>
  solution: Awaited<ReturnType<Model['solve']>>
}

async function tryMachineOperationCertificate(
  domain: BatchOptimizationModel,
  fixedMinimumCost: number,
): Promise<InternalMachineOperationCertificate | null> {
  const startedAt = performance.now()
  const trace = (step: string, info: Record<string, string | number> = {}) => {
    if ((import.meta as ImportMeta & { env?: { DEV?: boolean } }).env?.DEV) {
      console.info('[optimizer-dev-machine]', { step, elapsedMs: Math.round(performance.now() - startedAt), ...info })
    }
  }
  trace('certificate-start')
  const maxJarFillOperations =
    domain.request.constraints?.maxJarFillOperations
  if (
    typeof maxJarFillOperations === 'number' &&
    Number.isFinite(maxJarFillOperations)
  ) {
    return null
  }

  const fixes: ObjectiveFix[] = [
    {
      objective: 'cost',
      value: fixedMinimumCost,
    },
  ]
  trace('production-units-proof-start')
  const exactProductionUnitsProof =
    await tryExactProductionUnitsAtMinimumCost(
      domain,
      fixedMinimumCost,
    )
  trace('production-units-proof-end', { proved: exactProductionUnitsProof ? 1 : 0 })
  const partitions: Array<{
    key: keyof MachineOperationCertificateSummary['lowerBounds']
    kinds: ProductionStepKind[]
    activeEdgeLowerBound?: boolean
    useExactProductionUnits?: boolean
  }> = [
    {
      key: 'throughSeasoning',
      kinds: ['juicing'],
    },
    {
      key: 'throughSeasoning',
      kinds: ['seasoning'],
      activeEdgeLowerBound: true,
      useExactProductionUnits: true,
    },
    {
      key: 'blending',
      kinds: ['blending'],
    },
    {
      key: 'finalizing',
      kinds: ['finalizing'],
    },
  ]
  const lowerBounds = {
    throughSeasoning: 0,
    blending: 0,
    finalizing: 0,
  }
  const witnessCandidates: RecipeUnitSelection[][] = []

  for (const [partitionIndex, partition] of partitions.entries()) {
    trace('partition-start', { partition: partitionIndex + 1 })
    const partitionDomain = reduceMachineCertificatePartitionDomain(
      domain,
      partition,
    )
    const built = buildHighsStage(
      partitionDomain,
      'machineOperations',
      fixes,
      {
        relaxAssignmentVariables: true,
        aggregateEquivalentAssignments: true,
        tightenRecipeBoundsFromMinimumCostFix: true,
        tightenOperationBoundsFromRecipeBounds: true,
        machineOperationActiveEdgeLowerBound:
          partition.activeEdgeLowerBound,
        ...(partition.useExactProductionUnits && exactProductionUnitsProof
          ? {
              productionUnitsFix:
                exactProductionUnitsProof.productionUnits,
            }
          : {}),
        machineOperationKinds: new Set(partition.kinds),
      },
    )
    trace('partition-solve-start', { partition: partitionIndex + 1 })
    const solution = await built.model.solve()
    trace('partition-solve-end', { partition: partitionIndex + 1, status: solution.status })
    if (solution.status !== 'optimal') return null

    // For seasoning, active edges are a valid lower bound because every
    // active processing edge requires at least one machine operation. The
    // independent partition minima may come from different recipe vectors;
    // their sum is still a lower bound on every feasible combined solution.
    lowerBounds[partition.key] += Math.round(
      requiredFiniteNumber(
        solution.objective,
        `${partition.key} lower-bound objective`,
      ),
    )
    witnessCandidates.push(
      selectedRecipeUnits(partitionDomain, built, solution),
    )
  }

  const lowerBound =
    lowerBounds.throughSeasoning +
    lowerBounds.blending +
    lowerBounds.finalizing

  for (const [candidateIndex, candidate] of witnessCandidates.entries()) {
    trace('witness-repair-start', { candidate: candidateIndex + 1 })
    const repaired = repairMachineOperationWitness(
      domain,
      candidate,
      fixedMinimumCost,
      lowerBound,
    )
    trace('witness-repair-end', { candidate: candidateIndex + 1, matchesLowerBound: repaired.breakdown.total === lowerBound ? 1 : 0 })
    if (repaired.breakdown.total !== lowerBound) continue

    const fixedRecipeUnits = new Map(
      repaired.selections.map((selection) => [
        selection.recipeId,
        selection.units,
      ]),
    )
    const built = buildHighsStage(
      domain,
      'machineOperations',
      fixes,
      {
        fixedRecipeUnits,
      },
    )
    trace('fixed-x-solve-start', { candidate: candidateIndex + 1 })
    const solution = await built.model.solve()
    trace('fixed-x-solve-end', { candidate: candidateIndex + 1, status: solution.status })
    if (solution.status !== 'optimal') continue

    const verifiedObjective = Math.round(
      requiredFiniteNumber(
        solution.objective,
        'fixed-x machine objective',
      ),
    )
    const assignmentCount = verifiedAssignmentCount(
      domain,
      built,
      solution,
    )
    if (
      verifiedObjective !== lowerBound ||
      assignmentCount !== domain.serviceableCustomerIds.length
    ) {
      continue
    }

    return {
      optimum: lowerBound,
      lowerBounds,
      witnessRecipeUnits: repaired.selections,
      witnessRepairSteps: repaired.steps.length,
      verifiedAssignmentCount: assignmentCount,
      built,
      solution,
    }
  }

  return null
}

export async function solveMachineOperationCertificateForCostFix(
  domain: BatchOptimizationModel,
  fixedMinimumCost: number,
): Promise<MachineOperationCertificateSummary | null> {
  const certificate = await tryMachineOperationCertificate(
    domain,
    fixedMinimumCost,
  )
  if (!certificate) return null

  return {
    optimum: certificate.optimum,
    lowerBounds: certificate.lowerBounds,
    witnessRecipeUnits: certificate.witnessRecipeUnits,
    witnessRepairSteps: certificate.witnessRepairSteps,
    verifiedAssignmentCount: certificate.verifiedAssignmentCount,
  }
}

export interface JarSwitchCertificateSummary {
  optimum: number
  productionUnits: number
  extraProductionUnitCostLowerBound: number
  finalizingOperations: number
  distinctRecipeKindLowerBound: number
  jarLowerBound: number
  jarUpperBound: number
  witnessRecipeUnits: RecipeUnitSelection[]
  verifiedAssignmentCount: number
}

interface InternalJarSwitchCertificate
  extends JarSwitchCertificateSummary {
  built: ReturnType<typeof buildHighsStage>
  solution: Awaited<ReturnType<Model['solve']>>
}

async function tryJarSwitchCertificate(
  domain: BatchOptimizationModel,
  fixedMinimumCost: number,
  machineCertificate: MachineOperationCertificateSummary,
): Promise<InternalJarSwitchCertificate | null> {
  const initialJars = normalizedInitialCarriedJuiceJars(
    domain.request,
  )
  if (
    initialJars.length === 0 ||
    initialJars.some((jar) => jar.recipeId && jar.servings > 0)
  ) {
    return null
  }

  const maxJarTypeSwitches =
    domain.request.constraints?.maxJarTypeSwitches
  if (
    typeof maxJarTypeSwitches === 'number' &&
    Number.isFinite(maxJarTypeSwitches)
  ) {
    return null
  }

  const exactProductionUnitsProof =
    await tryExactProductionUnitsAtMinimumCost(
      domain,
      fixedMinimumCost,
    )
  if (!exactProductionUnitsProof) return null
  const {
    productionUnits,
    extraProductionUnitCostLowerBound,
  } = exactProductionUnitsProof

  if (!finalizingEdgesAreRecipeIdentityUnique(domain)) {
    return null
  }

  const finalizingOperations =
    machineCertificate.lowerBounds.finalizing
  const distinctRecipeKindLowerBound =
    minimumRecipeKindsFromFinalizingBound(
      productionUnits,
      finalizingOperations,
    )
  if (distinctRecipeKindLowerBound <= 0) return null

  const witnessRecipeUnits =
    machineCertificate.witnessRecipeUnits.filter(
      (selection) => selection.units > 0,
    )
  const witnessProductionUnits = witnessRecipeUnits.reduce(
    (total, selection) => total + Math.round(selection.units),
    0,
  )
  if (witnessProductionUnits !== productionUnits) return null
  if (
    witnessRecipeUnits.length !== distinctRecipeKindLowerBound
  ) {
    return null
  }

  const witnessRecipeIds = witnessRecipeUnits.map(
    (selection) => selection.recipeId,
  )
  const jarUpperBound = minimumJarTypeSwitchesForRecipeIds(
    domain.request,
    witnessRecipeIds,
  )
  const jarLowerBound = minimumJarTypeSwitchesForRecipeIds(
    domain.request,
    Array.from(
      { length: distinctRecipeKindLowerBound },
      (_, index) => `__jar_certificate_kind_${index}`,
    ),
  )
  if (jarLowerBound !== jarUpperBound) return null

  const fixedRecipeUnits = new Map(
    witnessRecipeUnits.map((selection) => [
      selection.recipeId,
      Math.round(selection.units),
    ]),
  )
  const fixes: ObjectiveFix[] = [
    {
      objective: 'cost',
      value: fixedMinimumCost,
    },
    {
      objective: 'machineOperations',
      value: machineCertificate.optimum,
    },
  ]
  const built = buildHighsStage(
    domain,
    'jarSwitches',
    fixes,
    {
      fixedRecipeUnits,
    },
  )
  const solution = await built.model.solve()
  if (solution.status !== 'optimal') return null

  const verifiedObjective = Math.round(
    requiredFiniteNumber(
      solution.objective,
      'fixed-x jar-switch objective',
    ),
  )
  const assignmentCount = verifiedAssignmentCount(
    domain,
    built,
    solution,
  )
  if (
    verifiedObjective !== jarLowerBound ||
    assignmentCount !== domain.serviceableCustomerIds.length
  ) {
    return null
  }

  return {
    optimum: jarLowerBound,
    productionUnits,
    extraProductionUnitCostLowerBound,
    finalizingOperations,
    distinctRecipeKindLowerBound,
    jarLowerBound,
    jarUpperBound,
    witnessRecipeUnits,
    verifiedAssignmentCount: assignmentCount,
    built,
    solution,
  }
}

export async function solveJarSwitchCertificateForCostAndMachineFix(
  domain: BatchOptimizationModel,
  fixedMinimumCost: number,
  machineCertificate: MachineOperationCertificateSummary,
): Promise<JarSwitchCertificateSummary | null> {
  const certificate = await tryJarSwitchCertificate(
    domain,
    fixedMinimumCost,
    machineCertificate,
  )
  if (!certificate) return null

  return {
    optimum: certificate.optimum,
    productionUnits: certificate.productionUnits,
    extraProductionUnitCostLowerBound:
      certificate.extraProductionUnitCostLowerBound,
    finalizingOperations: certificate.finalizingOperations,
    distinctRecipeKindLowerBound:
      certificate.distinctRecipeKindLowerBound,
    jarLowerBound: certificate.jarLowerBound,
    jarUpperBound: certificate.jarUpperBound,
    witnessRecipeUnits: certificate.witnessRecipeUnits,
    verifiedAssignmentCount: certificate.verifiedAssignmentCount,
  }
}

async function diagnoseInventoryOnlyRawShortfall(
  domain: BatchOptimizationModel,
): Promise<Array<{ ingredientId: string; units: number }> | null> {
  if (domain.request.materialSourceMode !== 'inventory-only') {
    return null
  }

  const built = buildHighsStage(
    domain,
    'inventoryShortfall',
    [],
  )
  const solution = await built.model.solve()
  if (solution.status !== 'optimal') return null

  return [...built.inventoryShortfallByIngredientId.entries()]
    .flatMap(([ingredientId, variable]) => {
      if (ingredientId === '__none__') return []
      const units = Math.round(
        requiredFiniteNumber(
          solution.getValue(variable),
          `inventory shortfall ${ingredientId}`,
        ),
      )
      return units > 0 ? [{ ingredientId, units }] : []
    })
    .sort((a, b) => a.ingredientId.localeCompare(b.ingredientId))
}

async function diagnoseInventoryOnlyCustomerCapacity(
  domain: BatchOptimizationModel,
): Promise<{
  satisfiableCustomerCount: number
  unfulfilledCustomerIds: string[]
} | null> {
  if (domain.request.materialSourceMode !== 'inventory-only') {
    return null
  }

  const built = buildHighsStage(
    domain,
    'negativeAssignedCustomers',
    [],
    { allowUnassignedCustomers: true },
  )
  const solution = await built.model.solve()
  if (solution.status !== 'optimal') return null

  const satisfiableCustomerIds =
    domain.serviceableCustomerIds.filter((customerId) =>
      domain.recipes.some((recipe) => {
        const variable = built.yByCustomerRecipe.get(
          `${customerId}\u001f${recipe.candidate.id}`,
        )
        return variable
          ? requiredFiniteNumber(
              solution.getValue(variable),
              `inventory diagnostic assignment ${customerId}/${recipe.candidate.id}`,
            ) > 0.5
          : false
      }),
    )
  const satisfiable = new Set(satisfiableCustomerIds)

  return {
    satisfiableCustomerCount: satisfiableCustomerIds.length,
    unfulfilledCustomerIds:
      domain.serviceableCustomerIds.filter(
        (customerId) => !satisfiable.has(customerId),
      ),
  }
}

type StageBuild = ReturnType<typeof buildHighsStage>
type StageSolution = Awaited<ReturnType<Model['solve']>>
type StageTrace = (step: string, details?: Record<string, string | number>) => void

// Solver integers can have small numerical residuals. Reject anything beyond
// this tolerance, and independently verify exact integer arithmetic afterward.
function exactWitnessInteger(value: number | undefined): number | null {
  if (value === undefined || !Number.isFinite(value)) return null
  const rounded = Math.round(value)
  return Number.isSafeInteger(rounded) && rounded >= 0 &&
    Math.abs(value - rounded) <= 1e-6 ? rounded : null
}

// Independent of grouped y and model objective evaluation. All IDs, counts,
// capacities and five objective values must agree with the original domain.
export function verifyZeroSlackKindsWitness(
  domain: BatchOptimizationModel,
  fixes: ObjectiveFix[],
  kinds: number,
  units: ReadonlyMap<string, number>,
  assignments: BatchSolverSolution['assignments'],
): boolean {
  if (!zeroSlackKindsProjectionIsSafe(domain, fixes) ||
      !Number.isSafeInteger(kinds) || kinds < 1 || kinds > fixes[0].value ||
      units.size !== domain.recipes.length ||
      assignments.length !== domain.serviceableCustomerIds.length) return false
  const recipes = new Map(domain.recipes.map(r => [r.candidate.id, r]))
  const customers = new Set(domain.serviceableCustomerIds)
  const seen = new Set<string>()
  const counts = new Map<string, number>()
  let assignedCost = 0
  for (const assignment of assignments) {
    const recipe = recipes.get(assignment.recipeId)
    if (!recipe || !customers.has(assignment.customerId) ||
        seen.has(assignment.customerId) ||
        !recipe.eligibleCustomerIds.includes(assignment.customerId)) return false
    seen.add(assignment.customerId)
    counts.set(assignment.recipeId, (counts.get(assignment.recipeId) ?? 0) + 1)
    assignedCost += recipe.juiceUnitIngredientCost
  }
  let totalUnits = 0
  let cost = 0
  const selections: RecipeUnitSelection[] = []
  for (const [id, count] of units) {
    const recipe = recipes.get(id)
    if (!recipe || !Number.isSafeInteger(count) || count < 0 ||
        count > fixes[0].value || (counts.get(id) ?? 0) !== 2 * count) return false
    totalUnits += count
    cost += count * recipe.juiceUnitIngredientCost
    if (count > 0) selections.push({ recipeId: id, units: count })
  }
  if (seen.size !== customers.size || totalUnits !== fixes[0].value ||
      -assignedCost !== fixes[1].value || cost !== fixes[3].value ||
      counts.size !== kinds || selections.length !== kinds) return false
  // The helper rounds and ignores unknown IDs, so validate them above first.
  return machineOperationBreakdownForSelection(domain, selections).total === fixes[2].value
}

function readOriginalRecipeUnits(
  domain: BatchOptimizationModel,
  built: StageBuild,
  solution: StageSolution,
): Map<string, number> | null {
  if (built.xByRecipeId.size !== domain.recipes.length) return null
  const units = new Map<string, number>()
  for (const recipe of domain.recipes) {
    const id = recipe.candidate.id
    const variable = built.xByRecipeId.get(id)
    if (!variable) return null
    const count = exactWitnessInteger(solution.getValue(variable))
    if (count === null) return null
    units.set(id, count)
  }
  return units
}

async function tryVerifiedProjectedKinds(
  domain: BatchOptimizationModel,
  fixes: ObjectiveFix[],
  trace: StageTrace,
): Promise<{ built: StageBuild; solution: StageSolution; optimum: number } | null> {
  if (!zeroSlackKindsProjectionIsSafe(domain, fixes)) return null
  const reject = (reason: string) => {
    trace('projected-kinds-fallback', { reason })
    return null
  }
  try {
    const built = buildHighsStage(domain, 'kinds', fixes, {
      zeroSlackProjectedKinds: true,
      aggregateEquivalentMaximumCostAssignments: true,
      exactGroupedAssignmentCapacity: true,
      relaxAssignmentVariables: true,
      tightenRecipeBoundsFromCustomerCapacity: true,
      tightenOperationBoundsFromRecipeBounds: true,
    })
    trace('projected-kinds-model-built', {
      recipes: domain.recipes.length,
      fixedObjectives: fixes.length,
      productionVariables: built.xByRecipeId.size,
      assignmentVariables: built.yByCustomerRecipe.size,
      operationVariables: built.operationByEdgeKey.size,
      usageVariables: domain.recipes.length,
    })
    trace('projected-kinds-solve-start')
    const solution = await built.model.solve()
    trace('projected-kinds-solve-end', { status: solution.status })
    if (solution.status !== 'optimal') return reject('projected-' + solution.status)
    const optimum = exactWitnessInteger(solution.objective)
    const units = readOriginalRecipeUnits(domain, built, solution)
    if (optimum === null || !units || optimum < 1 || optimum > fixes[0].value ||
        [...units.values()].filter(n => n > 0).length !== optimum ||
        [...units.values()].reduce((total, n) => total + n, 0) !== fixes[0].value) {
      return reject('projected-invalid-integer-witness')
    }
    // Only NOW fix all original x, including zero identities. The tentative
    // kinds fix belongs to this local verifier, not to the main fixes array.
    const verify = buildHighsStage(domain, 'kinds', [
      ...fixes, { objective: 'kinds', value: optimum },
    ], { fixedRecipeUnits: units })
    trace('projected-kinds-fixed-x-model-built', {
      recipes: domain.recipes.length,
      fixedObjectives: fixes.length + 1,
      productionVariables: verify.xByRecipeId.size,
      assignmentVariables: verify.yByCustomerRecipe.size,
      operationVariables: verify.operationByEdgeKey.size,
    })
    trace('projected-kinds-fixed-x-solve-start')
    const witness = await verify.model.solve()
    trace('projected-kinds-fixed-x-solve-end', { status: witness.status })
    if (witness.status !== 'optimal') return reject('fixed-x-' + witness.status)
    const verifiedUnits = readOriginalRecipeUnits(domain, verify, witness)
    if (!verifiedUnits || [...units].some(([id, n]) => verifiedUnits.get(id) !== n) ||
        exactWitnessInteger(witness.objective) !== optimum) return reject('fixed-x-units-or-objective')
    const assignments: BatchSolverSolution['assignments'] = []
    let inspected = 0
    for (const recipe of domain.recipes) {
      for (const customerId of recipe.eligibleCustomerIds) {
        const variable = verify.yByCustomerRecipe.get(`${customerId}\u001f${recipe.candidate.id}`)
        if (!variable) return reject('fixed-x-missing-assignment-variable')
        inspected++
        const value = exactWitnessInteger(witness.getValue(variable))
        if (value !== 0 && value !== 1) return reject('fixed-x-invalid-assignment-value')
        if (value === 1) assignments.push({ customerId, recipeId: recipe.candidate.id })
      }
    }
    if (inspected !== verify.yByCustomerRecipe.size ||
        !verifyZeroSlackKindsWitness(domain, fixes, optimum, verifiedUnits, assignments)) {
      return reject('independent-witness-mismatch')
    }
    let operationCount = 0
    for (const variable of verify.operationByEdgeKey.values()) {
      const count = exactWitnessInteger(witness.getValue(variable))
      if (count === null) return reject('fixed-x-invalid-operation-value')
      operationCount += count
    }
    if (operationCount !== fixes[2].value) return reject('fixed-x-operation-mismatch')
    trace('projected-kinds-verified', { optimum, assignments: assignments.length })
    // Return only original-domain variables, never grouped assignment keys.
    return { built: verify, solution: witness, optimum }
  } catch {
    // This is an opt-in experiment. Never convert a failed projection into
    // proof of infeasibility, or leak recipe/customer data in diagnostics.
    return reject('projection-or-verification-error')
  }
}

async function tryBoundedZeroSlackMachineStage(
  domain: BatchOptimizationModel,
  fixes: ObjectiveFix[],
  bounds: NonNullable<HighsStageOptions['zeroSlackMachineBounds']>,
  trace: StageTrace,
): Promise<{ built: StageBuild; solution: StageSolution; optimum: number } | null> {
  const reject = (reason: string) => {
    trace('zero-slack-machine-bounds-fallback', { reason })
    return null
  }
  try {
    const built = buildHighsStage(domain, 'machineOperations', fixes, {
      zeroSlackMachineBounds: bounds,
      aggregateEquivalentMaximumCostAssignments: true,
      exactGroupedAssignmentCapacity: true,
      relaxAssignmentVariables: true,
      tightenRecipeBoundsFromCustomerCapacity: true,
      tightenOperationBoundsFromRecipeBounds: true,
      productionCostFix: -fixes[1].value / 2,
    })
    trace('zero-slack-machine-bounds-model-built', {
      fixedObjectives: fixes.length,
      productionVariables: built.xByRecipeId.size,
      assignmentVariables: built.yByCustomerRecipe.size,
      operationVariables: built.operationByEdgeKey.size,
      groupConstraints: bounds.groupBounds.length,
      zeroRecipeBounds: bounds.summary.recipes.zero,
      zeroEdges: bounds.summary.profiles.groupGlobal.zeroQuantityEdges,
      quantityUpperSum: bounds.summary.profiles.groupGlobal.quantityUpperBoundSum,
    })
    trace('zero-slack-machine-bounds-solve-start')
    const solution = await built.model.solve()
    trace('zero-slack-machine-bounds-solve-end', { status: solution.status })
    if (solution.status !== 'optimal') return reject('machine-' + solution.status)
    const optimum = exactWitnessInteger(solution.objective)
    const units = readOriginalRecipeUnits(domain, built, solution)
    if (optimum === null || !units ||
        [...units.values()].reduce((total, n) => total + n, 0) !== fixes[0].value ||
        bounds.recipeBounds.some(r => (units.get(r.id) ?? -1) < 0 ||
          units.get(r.id)! > r.floor)) return reject('invalid-original-units')
    const cost = domain.recipes.reduce((total, recipe) =>
      total + units.get(recipe.candidate.id)! * recipe.juiceUnitIngredientCost, 0)
    if (cost !== -fixes[1].value / 2) return reject('invalid-prefix-cost')

    // Independently inspect the grouped flow without decoding fractional y.
    // With fixed integer x this is an integral transportation network; a
    // feasible continuous flow certifies existence of an original assignment.
    const groups = new Map<string, { eligible: string[]; units: number; cost: number }>()
    for (const recipe of domain.recipes) {
      const eligible = [...recipe.eligibleCustomerIds].sort()
      const key = JSON.stringify([eligible, recipe.juiceUnitIngredientCost])
      const group = groups.get(key)
      if (group) group.units += units.get(recipe.candidate.id)!
      else groups.set(key, {
        eligible, units: units.get(recipe.candidate.id)!, cost: recipe.juiceUnitIngredientCost,
      })
    }
    if (groups.size !== bounds.groupBounds.length) return reject('invalid-group-identity')
    const customerFlow = new Map<string, number>()
    let inspected = 0
    const tolerance = 1e-6
    for (const bound of bounds.groupBounds) {
      const group = groups.get(bound.key)
      if (!group || group.units > bound.floor) return reject('invalid-group-capacity')
      const key = group.eligible.join('\u001e') + '\u001d' + group.cost
      let total = 0
      for (const id of group.eligible) {
        const variable = built.yByCustomerRecipe.get(id + '\u001f' + key)
        if (!variable) return reject('missing-group-flow')
        const value = solution.getValue(variable)
        if (value === undefined || !Number.isFinite(value) ||
            value < -tolerance || value > 1 + tolerance) return reject('invalid-group-flow')
        total += value
        customerFlow.set(id, (customerFlow.get(id) ?? 0) + value)
        inspected++
      }
      if (Math.abs(total - 2 * group.units) > tolerance) return reject('invalid-group-flow-capacity')
    }
    if (inspected !== built.yByCustomerRecipe.size ||
        customerFlow.size !== domain.serviceableCustomerIds.length ||
        domain.serviceableCustomerIds.some(id => Math.abs((customerFlow.get(id) ?? 0) - 1) > tolerance)) {
      return reject('invalid-full-coverage-flow')
    }
    const quantities = new Map<string, number>()
    for (const recipe of domain.recipes) {
      for (const edge of recipe.productionPath.edges) {
        quantities.set(edge.key, (quantities.get(edge.key) ?? 0) + units.get(recipe.candidate.id)!)
      }
    }
    if (quantities.size !== bounds.edges.length ||
        built.operationByEdgeKey.size !== quantities.size) return reject('invalid-edge-identity')
    let machine = 0
    for (const edge of bounds.edges) {
      const quantity = quantities.get(edge.key)
      const variable = built.operationByEdgeKey.get(edge.key)
      if (quantity === undefined || !variable ||
          quantity > edge.quantity.groupGlobal) return reject('invalid-edge-quantity')
      const minimum = Math.ceil(quantity / PROCESSING_STACK_CAPACITY)
      if (exactWitnessInteger(solution.getValue(variable)) !== minimum) return reject('nonminimal-operation-witness')
      machine += minimum
    }
    if (machine !== optimum) return reject('invalid-machine-objective')
    trace('zero-slack-machine-bounds-verified', { optimum })
    // This witness only fixes M. Never fix its x or decode its grouped y.
    // The existing later kinds/fixed-x/original-domain path is unchanged.
    return { built, solution, optimum }
  } catch {
    return reject('machine-formulation-or-verification-error')
  }
}

const createHighsSolverAdapter = (
  enableProjectedKinds: boolean,
  enableZeroSlackMachineBounds = false,
): BatchOptimizerSolver => ({
  async solve(
    domain: BatchOptimizationModel,
    priorities: OptimizationCriterion[],
  ): Promise<BatchSolverSolution> {
    if (domain.serviceableCustomerIds.length === 0) {
      return {
        assignments: [],
        productionUnitsByRecipeId: {},
        metrics: {
          totalIngredientCost: 0,
          totalProductionUnits: 0,
          recipeKinds: 0,
          machineOperations: 0,
          jarTypeSwitches: 0,
        },
      }
    }

    const eligibleRecipeIds = new Set(
      domain.recipes.map((recipe) => recipe.candidate.id),
    )
    const includeInitialJarReleaseTieBreak =
      normalizedInitialCarriedJuiceJars(domain.request).some(
        (jar) =>
          Boolean(jar.recipeId) &&
          jar.servings > 0 &&
          eligibleRecipeIds.has(jar.recipeId ?? ''),
      )
    const allowPartialAssignments =
      domain.request.materialSourceMode === 'inventory-only'
    const objectives = objectiveOrder(
      priorities,
      includeInitialJarReleaseTieBreak,
      allowPartialAssignments,
    )
    // Dev-only, aggregate diagnostic events. Never log customer IDs, recipes,
    // inventory, assignments, or other player inputs.
    const diagnosticStartedAt = performance.now()
    const trace = (step: string, details: Record<string, string | number> = {}) => {
      if ((import.meta as ImportMeta & { env?: { DEV?: boolean } }).env?.DEV) {
        console.info('[optimizer-dev-stage]', {
          step,
          elapsedMs: Math.round(performance.now() - diagnosticStartedAt),
          ...details,
        })
      }
    }
    trace('solver-start', {
      customers: domain.serviceableCustomerIds.length,
      recipes: domain.recipes.length,
      objectives: objectives.length,
    })
    const fixes: ObjectiveFix[] = []
    let currentDomain = domain
    let minimumCostCertificateApplied = false
    let postMachineCostImplied = false
    let machineCertificate:
      | MachineOperationCertificateSummary
      | null = null
    let final:
      | {
          domain: BatchOptimizationModel
          built: ReturnType<typeof buildHighsStage>
          solution: Awaited<ReturnType<Model['solve']>>
        }
      | undefined

    for (
      let objectiveIndex = 0;
      objectiveIndex < objectives.length;
      objectiveIndex += 1
    ) {
      const objectiveKey = objectives[objectiveIndex]
      trace('objective-start', { index: objectiveIndex + 1, objective: objectiveKey })
      let stageDomain = currentDomain
      let continuationDomain = currentDomain
      let usingMinimumCostCertificate = false

      if (objectiveIndex === 0 && objectiveKey === 'cost') {
        const certificate = prepareMinimumCostStageCertificate(domain)
        if (
          certificate &&
          certificate.representativeRecipeCount <
            certificate.originalRecipeCount
        ) {
          stageDomain = certificate.stageDomain
          continuationDomain = certificate.continuationDomain
          usingMinimumCostCertificate = true
        }
      }

      const nextObjectiveKey = objectives[objectiveIndex + 1]
      const shouldTryMachineCertificate =
        currentDomain.recipes.length >=
          PRODUCTION_CERTIFICATE_RECIPE_COUNT_GATE ||
        nextObjectiveKey === 'jarFillOperations'

      if (
        objectiveKey === 'machineOperations' &&
        minimumCostCertificateApplied &&
        fixes.length === 1 &&
        fixes[0].objective === 'cost' &&
        shouldTryMachineCertificate
      ) {
        trace('machine-certificate-start', { index: objectiveIndex + 1 })
        const certificate = await tryMachineOperationCertificate(
          currentDomain,
          fixes[0].value,
        )
        trace('machine-certificate-end', { found: certificate ? 1 : 0 })
        if (certificate) {
          machineCertificate = certificate
          final = {
            domain: currentDomain,
            built: certificate.built,
            solution: certificate.solution,
          }
          fixes.push({
            objective: objectiveKey,
            value: certificate.optimum,
          })
          currentDomain = continuationDomain
          continue
        }
      }

      if (
        objectiveKey === 'jarFillOperations' &&
        minimumCostCertificateApplied &&
        machineCertificate &&
        fixes.length === 2 &&
        fixes[0].objective === 'cost' &&
        fixes[1].objective === 'machineOperations' &&
        currentDomain.recipes.length >= PRODUCTION_CERTIFICATE_RECIPE_COUNT_GATE
      ) {
        // The machine certificate proves the global machine optimum equals
        // the sum of independent lower bounds for through-seasoning,
        // blending, and finalizing. Once that total is fixed, finalizing
        // cannot exceed its own lower bound without making another partition
        // fall below a proven lower bound. Therefore the jar-fill optimum is
        // already exact and does not need another production-scale MIP solve.
        fixes.push({
          objective: objectiveKey,
          value: machineCertificate.lowerBounds.finalizing,
        })
        currentDomain = continuationDomain

        const remainingObjectives = objectives.slice(
          objectiveIndex + 1,
        )
        if (
          remainingObjectives.every(
            (remainingObjective) =>
              remainingObjective === 'productionUnits' ||
              remainingObjective === 'kinds',
          )
        ) {
          break
        }
        continue
      }

      if (
        objectiveKey === 'jarSwitches' &&
        minimumCostCertificateApplied &&
        machineCertificate &&
        fixes.length === 2 &&
        fixes[0].objective === 'cost' &&
        fixes[1].objective === 'machineOperations' &&
        currentDomain.recipes.length >= PRODUCTION_CERTIFICATE_RECIPE_COUNT_GATE
      ) {
        const certificate = await tryJarSwitchCertificate(
          currentDomain,
          fixes[0].value,
          machineCertificate,
        )
        if (certificate) {
          final = {
            domain: currentDomain,
            built: certificate.built,
            solution: certificate.solution,
          }
          fixes.push({
            objective: objectiveKey,
            value: certificate.optimum,
          })
          currentDomain = continuationDomain

          const remainingObjectives = objectives.slice(
            objectiveIndex + 1,
          )
          if (
            remainingObjectives.every(
              (remainingObjective) =>
                remainingObjective === 'productionUnits' ||
                remainingObjective === 'kinds',
            )
          ) {
            break
          }
          continue
        }
      }

      if (objectiveKey === 'cost') {
        // Only skip the redundant solve when the next (final) objective
        // restores all original identity variables. The preceding machine
        // solution may contain grouped y and is not a decodable final witness.
        const impliedCost =
          objectiveIndex === 3 &&
          nextObjectiveKey === 'kinds' &&
          objectiveIndex + 2 === objectives.length &&
          stageDomain === domain &&
          final &&
          final.domain === stageDomain &&
          final.solution.status === 'optimal'
            ? tryDerivePostMachineProductionCostFix(stageDomain, fixes)
            : null
        if (impliedCost !== null) {
          fixes.push({ objective: 'cost', value: impliedCost })
          postMachineCostImplied = true
          trace('objective-implied-fix', {
            index: objectiveIndex + 1,
            objective: 'cost',
            optimum: impliedCost,
            proof: 'zero-slack-post-machine',
          })
          trace('objective-fixed', {
            index: objectiveIndex + 1,
            objective: 'cost',
            optimum: impliedCost,
          })
          currentDomain = continuationDomain
          continue
        }

        const pairParityOptimum =
          await tryPostMaximumIngredientCostPairParityOptimum(
            stageDomain,
            fixes,
          )
        if (pairParityOptimum !== null) {
          fixes.push({
            objective: objectiveKey,
            value: pairParityOptimum,
          })
          currentDomain = continuationDomain
          continue
        }
      }

      if (
        enableProjectedKinds && postMachineCostImplied &&
        objectiveKey === 'kinds' && objectiveIndex === objectives.length - 1 &&
        stageDomain === domain && !allowPartialAssignments
      ) {
        const verified = await tryVerifiedProjectedKinds(stageDomain, fixes, trace)
        if (verified) {
          final = { domain: stageDomain, built: verified.built, solution: verified.solution }
          fixes.push({ objective: 'kinds', value: verified.optimum })
          trace('objective-fixed', { index: objectiveIndex + 1, objective: 'kinds', optimum: verified.optimum })
          currentDomain = continuationDomain
          continue
        }
        // No tentative kinds fix or fixed x survives into the generic solve.
      }

      let usingMinimumWasteGrouping =
        objectiveIndex === 0 &&
        objectiveKey === 'productionUnits' &&
        fixes.length === 0 &&
        minimumWasteEquivalentAssignmentGroupingIsSafe(stageDomain)
      let usingMaximumIngredientCostGrouping =
        objectiveIndex === 1 &&
        objectiveKey === 'negativeAssignedIngredientCost' &&
        fixes.length === 1 &&
        fixes[0].objective === 'productionUnits' &&
        minimumWasteEquivalentAssignmentGroupingIsSafe(stageDomain)
      let usingMaximumIngredientCostProductionGrouping =
        usingMaximumIngredientCostGrouping &&
        maximumIngredientCostGroupedProductionIsSafe(stageDomain)
      const maximumIngredientCostContinuationProductionCost =
        objectiveKey === 'machineOperations' &&
        postMaximumIngredientCostPairParitySlack(stageDomain, fixes) === 0
          ? -fixes[1].value / 2
          : null
      let usingMaximumIngredientCostContinuationGrouping =
        maximumIngredientCostContinuationProductionCost !== null &&
        Number.isInteger(maximumIngredientCostContinuationProductionCost) &&
        maximumIngredientCostContinuationProductionCost >= 0

      if (enableZeroSlackMachineBounds &&
          objectiveIndex === 2 && objectiveKey === 'machineOperations' &&
          objectives.length === 5 && nextObjectiveKey === 'cost' && objectives[4] === 'kinds' &&
          stageDomain === domain && usingMaximumIngredientCostContinuationGrouping) {
        const bounds = deriveZeroSlackMachineBounds(domain, fixes, !allowPartialAssignments)
        if (bounds) {
          const candidate = await tryBoundedZeroSlackMachineStage(domain, fixes, bounds, trace)
          if (candidate) {
            final = { domain, built: candidate.built, solution: candidate.solution }
            fixes.push({ objective: 'machineOperations', value: candidate.optimum })
            trace('objective-fixed', { index: objectiveIndex + 1, objective: 'machineOperations', optimum: candidate.optimum })
            currentDomain = continuationDomain
            continue
          }
          // Failed opt-in result cannot append a tentative M or constrain x.
          // Continue with the original grouped machine and its generic fallback.
        } else trace('zero-slack-machine-bounds-gate-rejected')
      }

      let built = buildHighsStage(
        stageDomain,
        objectiveKey,
        fixes,
        {
          allowUnassignedCustomers: allowPartialAssignments,
          aggregateEquivalentAssignments:
            usingMinimumWasteGrouping,
          aggregateEquivalentMaximumCostAssignments:
            usingMaximumIngredientCostGrouping ||
            usingMaximumIngredientCostContinuationGrouping,
          aggregateEquivalentMaximumCostProductionUnits:
            usingMaximumIngredientCostProductionGrouping,
          exactGroupedAssignmentCapacity:
            usingMaximumIngredientCostContinuationGrouping,
          relaxAssignmentVariables:
            usingMaximumIngredientCostContinuationGrouping,
          tightenRecipeBoundsFromCustomerCapacity:
            usingMaximumIngredientCostContinuationGrouping,
          tightenOperationBoundsFromRecipeBounds:
            usingMaximumIngredientCostContinuationGrouping,
          productionCostFix:
            usingMaximumIngredientCostContinuationGrouping
              ? maximumIngredientCostContinuationProductionCost!
              : undefined,
        },
      )
      trace('generic-model-built', {
        index: objectiveIndex + 1,
        objective: objectiveKey,
        fixedObjectives: fixes.length,
        recipes: stageDomain.recipes.length,
        productionVariables: built.xByRecipeId.size,
        assignmentVariables: built.yByCustomerRecipe.size,
        operationVariables: built.operationByEdgeKey.size,
        groupedAssignments:
          usingMinimumWasteGrouping ||
          usingMaximumIngredientCostGrouping ||
          usingMaximumIngredientCostContinuationGrouping
            ? 1
            : 0,
        relaxedAssignments:
          usingMaximumIngredientCostContinuationGrouping ? 1 : 0,
        exactGroupedCapacity:
          usingMaximumIngredientCostContinuationGrouping ? 1 : 0,
        derivedProductionCostFix:
          usingMaximumIngredientCostContinuationGrouping
            ? maximumIngredientCostContinuationProductionCost!
            : 0,
      })
      trace('generic-solve-start', { index: objectiveIndex + 1, objective: objectiveKey })
      let solution = await built.model.solve()
      trace('generic-solve-end', { index: objectiveIndex + 1, objective: objectiveKey, status: solution.status })

      if (
        (
          usingMinimumWasteGrouping ||
          usingMaximumIngredientCostGrouping ||
          usingMaximumIngredientCostContinuationGrouping
        ) &&
        solution.status !== 'optimal'
      ) {
        usingMinimumWasteGrouping = false
        usingMaximumIngredientCostGrouping = false
        usingMaximumIngredientCostProductionGrouping = false
        usingMaximumIngredientCostContinuationGrouping = false
        built = buildHighsStage(
          stageDomain,
          objectiveKey,
          fixes,
          {
            allowUnassignedCustomers: allowPartialAssignments,
          },
        )
        solution = await built.model.solve()
      }

      if (
        usingMinimumCostCertificate &&
        solution.status !== 'optimal'
      ) {
        stageDomain = domain
        continuationDomain = domain
        usingMinimumCostCertificate = false
        built = buildHighsStage(
          domain,
          objectiveKey,
          fixes,
          { allowUnassignedCustomers: allowPartialAssignments },
        )
        solution = await built.model.solve()
      }

      if (solution.status !== 'optimal') {
        // An exact machine prefix already established feasibility, and the
        // implied cost equality cannot remove any feasible prefix solution.
        // A contradictory downstream infeasible status is an invariant
        // failure, not evidence that the player's request is infeasible.
        if (
          postMachineCostImplied &&
          objectiveKey === 'kinds' &&
          solution.status === 'infeasible'
        ) {
          throw new Error('Post-machine implied cost continuation contradicted a feasible exact prefix')
        }
        if (enableProjectedKinds && postMachineCostImplied && objectiveKey === 'kinds') {
          throw new Error(`Exact kinds continuation unresolved: ${solution.status}`)
        }
        const [
          inventoryShortfalls,
          inventoryCustomerCapacity,
        ] =
          objectiveIndex === 0
            ? await Promise.all([
                diagnoseInventoryOnlyRawShortfall(domain),
                diagnoseInventoryOnlyCustomerCapacity(domain),
              ])
            : [null, null]
        throw new PlanningUserError(
          'optimizer-no-solution',
          {
            solverStatus: solution.status,
            ...(domain.request.materialSourceMode === 'inventory-only'
              ? {
                  materialSourceMode: 'inventory-only' as const,
                  ...(inventoryShortfalls
                    ? { inventoryShortfalls }
                    : {}),
                  ...(inventoryCustomerCapacity
                    ? {
                        inventorySatisfiableCustomerCount:
                          inventoryCustomerCapacity.satisfiableCustomerCount,
                        inventoryUnfulfilledCustomerIds:
                          inventoryCustomerCapacity.unfulfilledCustomerIds,
                      }
                    : {}),
                }
              : {}),
          },
          `HiGHS optimizer ended with status: ${solution.status}`,
        )
      }

      if (objectiveIndex === 0 && objectiveKey === 'cost') {
        minimumCostCertificateApplied = usingMinimumCostCertificate
      }

      const optimum = Math.round(
        requiredFiniteNumber(solution.objective, `${objectiveKey} objective`),
      )
      final = {
        domain: stageDomain,
        built,
        solution,
      }
      fixes.push({
        objective: objectiveKey,
        value: optimum,
      })
      trace('objective-fixed', {
        index: objectiveIndex + 1,
        objective: objectiveKey,
        optimum,
      })
      currentDomain = continuationDomain
    }

    if (!final) {
      throw new Error('HiGHS optimizer did not run')
    }

    const finalStage = final
    const finalDomain = finalStage.domain
    const assignments = finalDomain.serviceableCustomerIds.flatMap(
      (customerId) => {
        const recipe = finalDomain.recipes.find((entry) => {
          const variable = finalStage.built.yByCustomerRecipe.get(
            `${customerId}\u001f${entry.candidate.id}`,
          )
          return variable
            ? requiredFiniteNumber(
                finalStage.solution.getValue(variable),
                `assignment ${customerId}/${entry.candidate.id}`,
              ) > 0.5
            : false
        })

        if (!recipe) {
          if (allowPartialAssignments) return []
          throw new Error(
            `HiGHS returned no assignment for ${customerId}`,
          )
        }

        return [{
          customerId,
          recipeId: recipe.candidate.id,
        }]
      },
    )

    const productionUnitsByRecipeId: Record<string, number> = {}
    for (const recipe of finalDomain.recipes) {
      const variable = finalStage.built.xByRecipeId.get(recipe.candidate.id)
      const count = variable
        ? Math.round(
            requiredFiniteNumber(
              finalStage.solution.getValue(variable),
              `production units ${recipe.candidate.id}`,
            ),
          )
        : 0

      if (count > 0) {
        productionUnitsByRecipeId[recipe.candidate.id] = count
      }
    }

    const totalProductionUnits = Object.values(productionUnitsByRecipeId)
      .reduce((total, count) => total + count, 0)
    const totalIngredientCost = finalDomain.recipes.reduce(
      (total, recipe) =>
        total +
        (productionUnitsByRecipeId[recipe.candidate.id] ?? 0) *
          recipe.juiceUnitIngredientCost,
      0,
    )
    const assignedRecipeIds = [...new Set(
      assignments.map((assignment) => assignment.recipeId),
    )]
    const recipeKinds = assignedRecipeIds.length
    const machineOperations = [...finalStage.built.operationByEdgeKey.values()]
      .reduce(
        (total, variable) =>
          total +
          Math.round(
            requiredFiniteNumber(
              finalStage.solution.getValue(variable),
              'machine operation count',
            ),
          ),
        0,
      )
    const jarTypeSwitches = minimumJarTypeSwitchesForRecipeIds(
      domain.request,
      assignedRecipeIds,
    )

    trace('solver-finish', { assignedCustomers: assignments.length })
    return {
      assignments,
      productionUnitsByRecipeId,
      metrics: {
        totalIngredientCost,
        totalProductionUnits,
        recipeKinds,
        machineOperations,
        jarTypeSwitches,
      },
    }
  },
})

export const highsSolverAdapter = createHighsSolverAdapter(false)
// Explicit diagnostic dependency injection only. No UI, Worker or default
// routing selects this adapter; do not promote without correctness and timing.
export const zeroSlackKindsProjectionSolverAdapter = createHighsSolverAdapter(true)
// Same #309 kinds projection in both research arms; the only opt-in
// difference is the machine-stage bound formulation.
export const zeroSlackMachineBoundSolverAdapter = createHighsSolverAdapter(true, true)
