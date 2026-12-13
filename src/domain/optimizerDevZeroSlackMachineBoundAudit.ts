/**
 * C1 diagnosis only. No HiGHS imports, model builds, solves or production callers.
 *
 * Conditional theorem: full original-customer coverage, integer x, batch yield
 * 2, no finished stock and an EXACT fixed U with 2U=N imply a_r=2x_r.
 * Therefore x_r<=floor(|E_r|/2). Same eligibility + same cost groups satisfy
 * sum(x_r in g)<=floor(|E_g|/2) because each customer is assigned at most once.
 * This is a bound on the ORIGINAL identities; never choose a representative.
 *
 * For a production edge e, q_e=sum_r m_er*x_r, where repeated occurrences
 * count in m_er. A group contributes at most cap_g*max_r(m_er). Since groups
 * partition recipes and all x sum to U, sorting groups by max multiplicity
 * and filling up to U gives the exact maximum in the relaxed nonnegative
 * integer group-budget problem (ignore cross-group eligibility and cost).
 * This is an upper bound, not a feasible full-domain allocation, lower bound,
 * machine optimum, variable deletion or performance claim.
 *
 * For each fixed feasible x the minimum physical operation count on e is
 * ceil(q_e/stack). The reported operation upper bounds describe that minimal
 * representation, intersected with the CURRENT builder cap N. Arbitrary
 * nonminimal op satisfying q<=stack*op and op<=q may exceed it. At the
 * unconstrained machine MIN objective a feasible optimum uses minimal op;
 * do not apply these bounds to another objective or nonminimal witness.
 */
type Kind = 'juicing' | 'seasoning' | 'blending' | 'finalizing'
const kinds: readonly Kind[] = ['juicing','seasoning','blending','finalizing']
type Method = 'current' | 'recipeFloor' | 'groupFloor' | 'groupGlobal'
const methods: readonly Method[] = ['current','recipeFloor','groupFloor','groupGlobal']
type BoundRecipe = {
  candidate: { id: string }
  eligibleCustomerIds: readonly string[]
  juiceUnitIngredientCost: number
  initialFinishedServings?: number
  maxProductionUnits?: number
  productionPath: { edges: readonly { key: string; kind: Kind }[] }
}
type Domain = {
  serviceableCustomerIds: readonly string[]
  recipes: readonly BoundRecipe[]
  request: {
    materialSourceMode?: string
    constraints?: { maxJarFillOperations?: number; maxJarTypeSwitches?: number }
    initialAvailableJuiceJars?: readonly { servings: number }[]
    initialCarriedJuiceJars?: readonly { servings: number }[]
  }
}
type Assumptions = { fullCoverage: boolean; exactProductionUnits: number }
type BoundValues = Record<Method,number>
type BucketCounts = { zero:number; one:number; twoToStackCapacity:number; overStackCapacity:number }
type Profile = {
  quantityUpperBoundBuckets: BucketCounts
  operationUpperBoundSum: number
  quantityUpperBoundSum: number
  maxEdgeQuantityUpperBound: number
  tightenedEdgesVersusCurrent: number
  tightenedOperationUpperBoundsVersusCurrent: number
  zeroQuantityEdges: number
}
type RecipeBound = { id:string; groupKey:string; current:number; floor:number }
type GroupBound = { key:string; eligibility:number; current:number; floor:number; recipes:number }
type EdgeBound = {
  key:string; kind:Kind; contributingRecipes:number; contributingGroups:number; repeatedWithinRecipe:boolean
  quantity:BoundValues; minimumOperationUpper:BoundValues
}
const safe = (n:number) => Number.isSafeInteger(n) && n>=0
function checked(n:number):number {
  if(!safe(n)) throw Error('Unsafe integer bound')
  return n
}
const safeId = (s:string) => typeof s==='string' && s.length>0 && !/[\u001d\u001e\u001f]/.test(s)
function profile(edges: readonly EdgeBound[],method:Method,stack:number):Profile {
  const buckets:BucketCounts={zero:0,one:0,twoToStackCapacity:0,overStackCapacity:0}
  let qSum=0,opSum=0,max=0,tight=0,tightOp=0
  for(const e of edges){
    const q=e.quantity[method]
    buckets[q===0?'zero':q===1?'one':q<=stack?'twoToStackCapacity':'overStackCapacity']++
    qSum=checked(qSum+q); opSum=checked(opSum+e.minimumOperationUpper[method]); max=Math.max(max,q)
    if(q<e.quantity.current)tight++
    if(e.minimumOperationUpper[method]<e.minimumOperationUpper.current)tightOp++
  }
  return {quantityUpperBoundBuckets:buckets,operationUpperBoundSum:opSum,quantityUpperBoundSum:qSum,
    maxEdgeQuantityUpperBound:max,tightenedEdgesVersusCurrent:tight,tightenedOperationUpperBoundsVersusCurrent:tightOp,
    zeroQuantityEdges:buckets.zero}
}

export function auditZeroSlackMachineBounds(domain:Domain, assumptions:Assumptions, stack:number) {
  const N=domain.serviceableCustomerIds.length, U=assumptions.exactProductionUnits
  const customers=new Set(domain.serviceableCustomerIds)
  // Conservative audit gate: do NOT infer exact U merely from even N.
  // The caller must independently establish the exact prefix/full coverage.
  if(!safe(stack)||stack<2||!safe(U)||U<1||!Number.isSafeInteger(2*U)||2*U!==N||
    assumptions.fullCoverage!==true||customers.size!==N||[...customers].some(id=>!safeId(id))||
    domain.recipes.length===0||
    (domain.request.materialSourceMode!==undefined&&domain.request.materialSourceMode!=='normal')||
    domain.request.constraints?.maxJarFillOperations!==undefined||
    domain.request.constraints?.maxJarTypeSwitches!==undefined||
    [...(domain.request.initialAvailableJuiceJars??[]),...(domain.request.initialCarriedJuiceJars??[])].some(j=>j.servings!==0)){
    throw Error('Zero-slack audit gate rejected')
  }
  const recipeIds=new Set<string>(),covered=new Set<string>()
  const groups=new Map<string,GroupBound>(), recipeBounds:RecipeBound[]=[]
  const edgeMap=new Map<string,{
    kind:Kind; current:number; floor:number; recipes:number; repeated:boolean
    groupMax:Map<string,number>
  }>()
  for(const r of domain.recipes){
    const id=r.candidate.id, eligible=[...r.eligibleCustomerIds].sort()
    if(!safeId(id)||recipeIds.has(id)||eligible.length===0||new Set(eligible).size!==eligible.length||
      eligible.some(c=>!customers.has(c))||!safe(r.juiceUnitIngredientCost)||
      (r.initialFinishedServings??0)!==0||r.maxProductionUnits!==undefined){
      throw Error('Invalid original recipe identity/eligibility or unsupported state')
    }
    recipeIds.add(id); eligible.forEach(c=>covered.add(c))
    // Exact-equivalence group key matches the solver's partition, but JSON
    // avoids delimiter ambiguity in this independent audit.
    const groupKey=JSON.stringify([eligible,r.juiceUnitIngredientCost])
    const current=Math.min(U,Math.max(1,Math.ceil(eligible.length/2)))
    const floor=Math.min(U,Math.floor(eligible.length/2))
    recipeBounds.push({id,groupKey,current,floor})
    const g=groups.get(groupKey)
    if(g)g.recipes++
    else groups.set(groupKey,{key:groupKey,eligibility:eligible.length,current,floor,recipes:1})
    const mult=new Map<string,{kind:Kind; count:number}>()
    for(const e of r.productionPath.edges){
      if(typeof e.key!=='string'||e.key.length===0||!kinds.includes(e.kind))throw Error('Invalid production edge')
      const prior=mult.get(e.key)
      if(prior&&prior.kind!==e.kind)throw Error('Production edge changed kind')
      mult.set(e.key,{kind:e.kind,count:checked((prior?.count??0)+1)})
    }
    for(const [key,{kind,count}] of mult){
      let e=edgeMap.get(key)
      if(e&&e.kind!==kind)throw Error('Production edge changed kind')
      if(!e){e={kind,current:0,floor:0,recipes:0,repeated:false,groupMax:new Map()};edgeMap.set(key,e)}
      e.current=checked(e.current+checked(count*current))
      e.floor=checked(e.floor+checked(count*floor))
      e.recipes++; e.repeated ||= count>1
      e.groupMax.set(groupKey,Math.max(count,e.groupMax.get(groupKey)??0))
    }
  }
  if(covered.size!==N)throw Error('Missing eligible customer')
  const edges:EdgeBound[]=[]
  for(const [key,e] of edgeMap){
    const weights=[...e.groupMax].map(([g,m])=>({cap:groups.get(g)!.floor,m})).sort((a,b)=>b.m-a.m)
    let groupFloor=0,groupGlobal=0,remaining=U
    for(const {cap,m} of weights){
      groupFloor=checked(groupFloor+checked(cap*m))
      const take=Math.min(cap,remaining)
      groupGlobal=checked(groupGlobal+checked(take*m));remaining-=take
    }
    if(!(groupGlobal<=groupFloor&&groupFloor<=e.floor&&e.floor<=e.current))throw Error('Non-monotone bound')
    const quantity={current:e.current,recipeFloor:e.floor,groupFloor,groupGlobal}
    const minimumOperationUpper=Object.fromEntries(methods.map(m=>[m,Math.min(N,Math.ceil(quantity[m]/stack))])) as BoundValues
    edges.push({key,kind:e.kind,contributingRecipes:e.recipes,contributingGroups:e.groupMax.size,
      repeatedWithinRecipe:e.repeated,quantity,minimumOperationUpper})
  }
  const groupBounds=[...groups.values()]
  const summarizeCaps=(rows:readonly {current:number;floor:number}[])=>({
    count:rows.length,currentUpperSum:rows.reduce((n,r)=>checked(n+r.current),0),
    floorUpperSum:rows.reduce((n,r)=>checked(n+r.floor),0),
    tightened:rows.filter(r=>r.floor<r.current).length,zero:rows.filter(r=>r.floor===0).length
  })
  const profiles=Object.fromEntries(methods.map(m=>[m,profile(edges,m,stack)])) as Record<Method,Profile>
  const byKind=Object.fromEntries(kinds.map(k=>[k,Object.fromEntries(methods.map(m=>[m,profile(edges.filter(e=>e.kind===k),m,stack)]))]))
  return {recipeBounds,groupBounds,edges,summary:{
    authority:'conditional-structure-only-not-solver-result',
    serviceableCustomers:N,exactProductionUnits:U,stack,
    recipes:summarizeCaps(recipeBounds),groups:summarizeCaps(groupBounds),
    operationEdges:edges.length,sharedRecipeEdges:edges.filter(e=>e.contributingRecipes>1).length,
    sharedGroupEdges:edges.filter(e=>e.contributingGroups>1).length,
    repeatedWithinRecipeEdges:edges.filter(e=>e.repeatedWithinRecipe).length,
    profiles,byKind
  }}
}
