import { describe, expect, it } from 'vitest'
import { customers as canonicalCustomers } from '../data/customers'
import { PROCESSING_STACK_CAPACITY } from './inventoryRules'
import { buildOptimizationModel, type OptimizationRequest, type OptimizationSource } from './optimizerModel'
import { buildRecipeCandidatePool } from './recipeCandidatePool'
import { auditCandidateBOperationBounds } from './optimizerDevOperationBoundAudit'
import { auditZeroSlackMachineBounds } from './optimizerDevZeroSlackMachineBoundAudit'

const enabled=(globalThis as {process?:{env?:Record<string,string|undefined>}}).process?.env?.OPTIMIZER_DEV_ZERO_SLACK_BOUND_AUDIT==='1'
type Domain=Parameters<typeof auditZeroSlackMachineBounds>[0]
type Recipe=Domain['recipes'][number]
const edge=(key:string,kind:'juicing'|'seasoning'|'blending'|'finalizing'='blending')=>({key,kind})
const recipe=(id:string,eligibleCustomerIds:string[],cost:number,edges:Recipe['productionPath']['edges']):Recipe=>({
  candidate:{id},eligibleCustomerIds,juiceUnitIngredientCost:cost,productionPath:{edges}
})
const assumptions=(U:number)=>({fullCoverage:true,exactProductionUnits:U})
const check=(ok:boolean,msg:string)=>{if(!ok)throw Error(msg)}
const A=['a','b','c','d']
const base:Domain={serviceableCustomerIds:A,request:{materialSourceMode:'normal'},recipes:[
  recipe('r1',A,1,[edge('shared'),edge('shared'),edge('only1','finalizing')]),
  recipe('r2',A,1,[edge('shared'),edge('only2','finalizing')]),
  recipe('r3',['a'],2,[edge('zero','seasoning')]),
]}

describe('C1 zero-slack machine bounds (diagnosis-only)',()=>{
  it('retains identities and counts shared/repeated multiplicity with group and global budgets',()=>{
    const audit=auditZeroSlackMachineBounds(base,assumptions(2),5)
    expect(audit.recipeBounds.map(r=>[r.current,r.floor])).toEqual([[2,2],[2,2],[1,0]])
    expect(audit.groupBounds.map(g=>[g.recipes,g.floor])).toEqual([[2,2],[1,0]])
    expect(audit.edges.find(e=>e.key==='shared')?.quantity).toEqual({current:6,recipeFloor:6,groupFloor:4,groupGlobal:4})
    expect(audit.edges.find(e=>e.key==='zero')?.quantity).toEqual({current:1,recipeFloor:0,groupFloor:0,groupGlobal:0})
    expect(audit.edges.find(e=>e.key==='shared')?.minimumOperationUpper).toEqual({current:2,recipeFloor:2,groupFloor:1,groupGlobal:1})
    const split={...base,recipes:[base.recipes[0],{...base.recipes[1],juiceUnitIngredientCost:2},base.recipes[2]]}
    const differentCost=auditZeroSlackMachineBounds(split,assumptions(2),5)
    expect(differentCost.groupBounds).toHaveLength(3)
    expect(differentCost.edges.find(e=>e.key==='shared')?.quantity).toEqual({current:6,recipeFloor:6,groupFloor:6,groupGlobal:4})
  })
  it('rejects slack, partial coverage, stock, caps, hard jar constraints, malformed identity and unsafe edges',()=>{
    expect(()=>auditZeroSlackMachineBounds(base,assumptions(3),5)).toThrow()
    expect(()=>auditZeroSlackMachineBounds(base,{...assumptions(2),fullCoverage:false},5)).toThrow()
    expect(()=>auditZeroSlackMachineBounds(base,assumptions(2),1)).toThrow()
    for(const request of [
      {materialSourceMode:'inventory-only'},
      {constraints:{maxJarFillOperations:0}}, {constraints:{maxJarTypeSwitches:0}},
      {initialAvailableJuiceJars:[{servings:1}]}, {initialCarriedJuiceJars:[{servings:1}]}
    ])expect(()=>auditZeroSlackMachineBounds({...base,request},assumptions(2),5)).toThrow()
    for(const r of [
      {...base.recipes[0],initialFinishedServings:1}, {...base.recipes[0],maxProductionUnits:1},
      {...base.recipes[0],juiceUnitIngredientCost:-1}, {...base.recipes[0],juiceUnitIngredientCost:0.5},
      {...base.recipes[0],eligibleCustomerIds:['a','a']},
      {...base.recipes[0],eligibleCustomerIds:['outside']},
      {...base.recipes[0],candidate:{id:'r2'}},
      {...base.recipes[0],productionPath:{edges:[edge('shared'),edge('shared','juicing')]}}
    ])expect(()=>auditZeroSlackMachineBounds({...base,recipes:[r,...base.recipes.slice(1)]},assumptions(2),5)).toThrow()
    // A nonminimal op may exceed ceil(q/5); that representation is NOT
    // preserved by the proposed minimum-operation cap.
    expect([0,1,2].filter(op=>2<=5*op&&op<=2)).toEqual([1,2])
  })
  it('exhaustively checks full assignments and exact relaxed edge maxima on small domains',()=>{
    // All nonempty service sets for three original recipes, two cost
    // partitions and two repeated/shared-edge layouts. No solver.
    const sets=Array.from({length:15},(_,i)=>A.filter((_,c)=>(i+1)&(1<<c)))
    const layouts=[
      [[edge('s'),edge('s'),edge('f1','finalizing')],[edge('s'),edge('f2','finalizing')],[edge('t'),edge('f3','finalizing')]],
      [[edge('s'),edge('t'),edge('f1','finalizing')],[edge('t'),edge('t'),edge('f2','finalizing')],[edge('s'),edge('s'),edge('s'),edge('f3','finalizing')]]
    ]
    let domains=0,assignmentVectors=0,feasibleWitnesses=0,relaxedVectors=0,relaxedEdgeMaxChecks=0
    for(const e1 of sets)for(const e2 of sets)for(const e3 of sets){
      if(new Set([...e1,...e2,...e3]).size!==4)continue
      for(const costs of [[1,1,1],[1,2,1]])for(const layout of layouts){
        const recipes=[e1,e2,e3].map((e,i)=>recipe('r'+i,e,costs[i],layout[i]))
        const d:Domain={serviceableCustomerIds:A,request:{materialSourceMode:'normal'},recipes}
        const audit=auditZeroSlackMachineBounds(d,assumptions(2),5);domains++
        const multiplicity=(key:string,i:number)=>recipes[i].productionPath.edges.filter(e=>e.key===key).length
        const quantity=(key:string,x:number[])=>x.reduce((s,n,i)=>s+n*multiplicity(key,i),0)
        const maxRelaxed=new Map(audit.edges.map(e=>[e.key,0]))
        const maxGroupOnly=new Map(audit.edges.map(e=>[e.key,0]))
        // Independently group by set equality and cost (not audit group keys).
        const equalGroup=(i:number,j:number)=>costs[i]===costs[j]&&
          recipes[i].eligibleCustomerIds.length===recipes[j].eligibleCustomerIds.length&&
          recipes[i].eligibleCustomerIds.every(c=>recipes[j].eligibleCustomerIds.includes(c))
        const groupOK=(x:number[])=>recipes.every((r,i)=>2*x.reduce((s,n,j)=>s+(equalGroup(i,j)?n:0),0)<=r.eligibleCustomerIds.length)
        for(let i=0;i<=2;i++)for(let j=0;j<=2;j++)for(let k=0;k<=2;k++){
          const x=[i,j,k]
          if(!x.every((n,r)=>2*n<=recipes[r].eligibleCustomerIds.length)||!groupOK(x))continue
          for(const e of audit.edges)maxGroupOnly.set(e.key,Math.max(maxGroupOnly.get(e.key)!,quantity(e.key,x)))
          if(i+j+k>2)continue
          relaxedVectors++
          for(const e of audit.edges)maxRelaxed.set(e.key,Math.max(maxRelaxed.get(e.key)!,quantity(e.key,x)))
        }
        for(const e of audit.edges){
          check(e.quantity.groupFloor===maxGroupOnly.get(e.key),'Group-only bound not exact on relaxation')
          check(e.quantity.groupGlobal===maxRelaxed.get(e.key),'Global greedy bound not exact on relaxation')
          relaxedEdgeMaxChecks++
        }
        // Enumerate every original identity assignment, independent of the
        // projection. Full coverage and even assigned counts give exact U=2.
        for(let code=0;code<81;code++){
          assignmentVectors++
          let n=code;const counts=[0,0,0];let valid=true
          for(const c of A){const r=n%3;n=Math.floor(n/3);if(!recipes[r].eligibleCustomerIds.includes(c)){valid=false;break};counts[r]++}
          if(!valid||counts.some(c=>c%2!==0))continue
          const x=counts.map(c=>c/2);feasibleWitnesses++
          check(x.reduce((s,n)=>s+n,0)===2,'Wrong full-cover production units')
          check(x.every((n,i)=>n<=audit.recipeBounds[i].floor),'Recipe floor excluded a full witness')
          check(groupOK(x),'Group floor excluded a full witness')
          for(const e of audit.edges){
            const q=quantity(e.key,x),op=Math.ceil(q/5)
            check(Object.values(e.quantity).every(b=>q<=b),'Edge quantity bound excluded a full witness')
            check(Object.values(e.minimumOperationUpper).every(b=>op<=b),'Minimum operation bound excluded a full witness')
          }
        }
      }
    }
    // Independent enumeration of the mask/cost/layout oracle pins the
    // coverage of the regression, not just nonzero execution counts.
    expect(domains).toBe(8644)
    expect(assignmentVectors).toBe(700164)
    expect(feasibleWitnesses).toBe(19980)
    expect(relaxedVectors).toBe(48456)
    expect(relaxedEdgeMaxChecks).toBe(43220)
    console.info('[zero-slack-synthetic-exhaustive]',JSON.stringify({domains,assignmentVectors,feasibleWitnesses,relaxedVectors,relaxedEdgeMaxChecks,solverInvocations:0}))
  },60000)
})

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

const pins=[
  {size:12,cohort:'7d0a32ae869c94a703f4e6e6d9c23928595c6d5d0c3b4ec35407afa6c6557403',
    model:'0944a3adfee452d086ab1c6d8e067bc844aec118357238c4aeb5d3cbcd896129',R:6068,E:17555,Y:1712,P:12402,A:688},
  {size:16,cohort:'7d50f808291453c2bc40a2375f22a071349a36e647c9c5c028d93bd6fbd07699',
    model:'c7ee6cbef77abdb55d82a272c5b52b19163f803950d3a39c772a670e2c2b481b',R:6068,E:21875,Y:2185,P:12402,A:920,groups:476},
  {size:20,cohort:'4c0c35d6a26d412b21036533917df6c1371abc0c5cada3063cb01969a0b0885a',
    model:'1ba210cfa2eb12f7b3049174f61370387d2b107cf5445991588f45a763d84066',R:7003,E:27130,Y:2917,P:14223,A:1138,groups:615},
]
const sha256=async(data:unknown)=>{
  const bytes=new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(JSON.stringify(data))))
  return [...bytes].map(b=>b.toString(16).padStart(2,'0')).join('')
}

it.skipIf(!enabled)('audits the exact historical nested 12/16/20 structures without any solve',async()=>{
  const originalSelectedIds=canonicalCustomers.map(c=>c.id).sort().slice(0,72)
  expect(originalSelectedIds).toHaveLength(72)
  const source:OptimizationSource={customers:canonicalCustomers,candidatePool:buildRecipeCandidatePool('liquid-blender-unlocked')}
  const fullProxy=buildOptimizationModel(canonicalRequest(originalSelectedIds),source)
  // Copy the pinned historical deterministic pairing exactly. The 72
  // selection is built ONLY to select the same first ten pairs.
  const used=new Set<string>(),pairs:string[][]=[]
  for(const recipe of fullProxy.recipes){
    const eligible=recipe.eligibleCustomerIds.filter(id=>!used.has(id))
    if(eligible.length<2)continue
    const pair=eligible.slice(0,2);pairs.push(pair);pair.forEach(id=>used.add(id))
    if(pairs.length===10)break
  }
  expect(pairs).toHaveLength(10)
  for(const pin of pins){
    const selected=pairs.slice(0,pin.size/2)
    const customerIds=selected.flat(),request=canonicalRequest(customerIds)
    const model=buildOptimizationModel(request,source)
    expect(new Set(customerIds).size).toBe(pin.size)
    expect([...model.serviceableCustomerIds].sort()).toEqual([...customerIds].sort())
    expect(model.unresolvedCustomerIds).toHaveLength(0)
    const cohortFingerprint=await sha256(customerIds)
    const modelFingerprint=await sha256({
      request:model.request,customers:model.serviceableCustomerIds,unresolvedCustomers:model.unresolvedCustomerIds,
      recipes:model.recipes.map(recipe=>({
        candidate:recipe.candidate,unitCost:recipe.juiceUnitIngredientCost,cap:recipe.maxProductionUnits??null,
        finishedServings:recipe.initialFinishedServings??0,eligibleCustomerIds:recipe.eligibleCustomerIds,productionPath:recipe.productionPath
      }))
    })
    expect(cohortFingerprint).toBe(pin.cohort);expect(modelFingerprint).toBe(pin.model)
    // Feasible pair construction proves exact U from the capacity lower
    // bound, independent of assigned cost or any machine optimum.
    const witness=new Map<string,number>()
    for(const pair of selected){
      const r=model.recipes.find(r=>pair.every(id=>r.eligibleCustomerIds.includes(id)))
      expect(r).toBeDefined()
      witness.set(r!.candidate.id,(witness.get(r!.candidate.id)??0)+1)
    }
    expect([...witness.values()].reduce((s,n)=>s+n,0)).toBe(pin.size/2)
    const audit=auditZeroSlackMachineBounds(model,assumptions(pin.size/2),PROCESSING_STACK_CAPACITY)
    const old=auditCandidateBOperationBounds(model,PROCESSING_STACK_CAPACITY)
    expect(model.recipes).toHaveLength(pin.R)
    expect(model.recipes.reduce((s,r)=>s+r.eligibleCustomerIds.length,0)).toBe(pin.E)
    expect(audit.groupBounds.reduce((s,g)=>s+g.eligibility,0)).toBe(pin.Y)
    if(pin.groups!==undefined)expect(audit.groupBounds).toHaveLength(pin.groups)
    expect(audit.summary.operationEdges).toBe(pin.P)
    expect(old.operationEdges).toBe(pin.P)
    expect(audit.summary.profiles.current.quantityUpperBoundBuckets).toEqual(old.quantityUpperBoundBuckets)
    expect(audit.summary.profiles.current.maxEdgeQuantityUpperBound).toBe(old.maxEdgeQuantityUpperBound)
    expect(witness.size).toBeGreaterThan(0)
    for(const r of audit.recipeBounds)expect(witness.get(r.id)??0).toBeLessThanOrEqual(r.floor)
    for(const g of audit.groupBounds){
      const groupUnits=audit.recipeBounds.filter(r=>r.groupKey===g.key).reduce((s,r)=>s+(witness.get(r.id)??0),0)
      expect(groupUnits).toBeLessThanOrEqual(g.floor)
    }
    if(pin.size===20){
      expect(audit.summary.recipes).toEqual({count:7003,currentUpperSum:15860,floorUpperSum:11270,tightened:4590,zero:2321})
      expect(audit.summary.groups).toEqual({count:615,currentUpperSum:1632,floorUpperSum:1285,tightened:347,zero:107})
    }
    // No recipe or customer identities in the artifact. A is historical
    // evidence only; it was NOT recomputed or used to restrict these bounds.
    console.info('[zero-slack-machine-bound-audit]',JSON.stringify({size:pin.size,cohortFingerprint,modelFingerprint,
      historicalExactPartialPrefix:[pin.size/2,-pin.A],originalAssignmentVariables:pin.E,groupedAssignmentVariables:pin.Y,
      solverInvocations:0,...audit.summary}))
  }
},60000)
