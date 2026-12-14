import { spawn, execFileSync } from 'node:child_process'
import { mkdir, writeFile } from 'node:fs/promises'
import { performance } from 'node:perf_hooks'
import { resolve } from 'node:path'
import assert from 'node:assert/strict'

// Same source tree and dependency installation; only explicit adapter injection differs.
const anchor = '8556ec6be3d13a088440a4134ba2c25643a9559c'
const solver = 'src/domain/optimizerHighsSolver.ts'
const solverBlob = 'b3e00858c22e18104cdbacedd8f81644428496c1'
const allowed = new Set(["src/domain/optimizerDevMachineBounds20Comparison.test.ts","scripts/optimizer-machine-bounds20-abba.mjs",".github/workflows/optimizer-machine-bounds20-ab.yml"])
const git = (...args) => execFileSync('git', args, { encoding:'utf8', maxBuffer:16*1024*1024 }).trim()
const status = () => git('status','--porcelain=v1','--untracked-files=all')
const unexpected = () => status().split('\n').filter(l=>l&&!l.startsWith('?? artifacts/'))
const assertSource = () => {
  assert.equal(git('rev-parse',anchor+':'+solver),solverBlob)
  assert.equal(git('hash-object',solver),solverBlob)
  assert.deepEqual(unexpected(),[])
}
const cohort = '7d0a32ae869c94a703f4e6e6d9c23928595c6d5d0c3b4ec35407afa6c6557403'
const model = '0944a3adfee452d086ab1c6d8e067bc844aec118357238c4aeb5d3cbcd896129'
const cohort16 = '7d50f808291453c2bc40a2375f22a071349a36e647c9c5c028d93bd6fbd07699'
const model16 = 'c7ee6cbef77abdb55d82a272c5b52b19163f803950d3a39c772a670e2c2b481b'
const cohort20 = '4c0c35d6a26d412b21036533917df6c1371abc0c5cada3063cb01969a0b0885a'
const model20 = '1ba210cfa2eb12f7b3049174f61370387d2b107cf5445991588f45a763d84066'
const objectiveKeys = ['productionUnits','negativeAssignedIngredientCost','machineOperations','cost','kinds']
const isInt = n=>Number.isSafeInteger(n)
const same = (a,b)=>JSON.stringify(a)===JSON.stringify(b)
const manifest = phase=>Object.fromEntries(Object.entries(phase).filter(([k])=>k!=='name'&&k!=='elapsedMs'))
let expected = null
function eligibilityOK(m) {
  const histogram = (xs,count,edges)=>Array.isArray(xs)&&xs.length===21&&xs[0]===0&&
    xs.every(n=>isInt(n)&&n>=0)&&xs.reduce((s,n)=>s+n,0)===count&&xs.reduce((s,n,i)=>s+n*i,0)===edges
  const degrees = (xs,edges,max)=>Array.isArray(xs)&&xs.length===20&&
    xs.every((n,i)=>isInt(n)&&n>0&&n<=max&&(i===0||n>=xs[i-1]))&&xs.reduce((s,n)=>s+n,0)===edges
  return histogram(m.recipeEligibilityHistogram,m.recipes,m.originalAssignmentVariables)&&
    histogram(m.groupEligibilityHistogram,m.assignmentGroups,m.groupedAssignmentVariables)&&
    degrees(m.customerEligibilityDegrees,m.originalAssignmentVariables,m.recipes)&&
    degrees(m.customerGroupedEligibilityDegrees,m.groupedAssignmentVariables,m.assignmentGroups)
}
const parse = (text,marker) => text.split(/\r?\n/).flatMap(line=>{
  const i=line.indexOf(marker+' ')
  if(i<0)return []
  try{return [JSON.parse(line.slice(i+marker.length+1))]}catch{return []}
})
function segment(stages, start, end, matches=()=>true) {
  const a=stages.find(e=>e.step===start&&matches(e))
  const b=stages.find(e=>e.step===end&&matches(e))
  return {started:!!a,ended:!!b,startElapsedMs:a?.elapsedMs??null,endElapsedMs:b?.elapsedMs??null,
    durationMs:a&&b?b.elapsedMs-a.elapsedMs:null,status:b?.status??null}
}
function timing(stages,phases) {
  const at=step=>stages.find(e=>e.step===step)?.elapsedMs??null
  const delta=(a,b)=>a===null||b===null?null:b-a
  const projected=segment(stages,'projected-kinds-solve-start','projected-kinds-solve-end')
  const fixedX=segment(stages,'projected-kinds-fixed-x-solve-start','projected-kinds-fixed-x-solve-end')
  const generic=segment(stages,'generic-solve-start','generic-solve-end',e=>e.objective==='kinds')
  const machine=segment(stages,'generic-solve-start','generic-solve-end',e=>e.objective==='machineOperations')
  const kindStart=stages.find(e=>e.step==='objective-start'&&e.objective==='kinds')?.elapsedMs??null
  const boundedMachine=segment(stages,'zero-slack-machine-bounds-solve-start','zero-slack-machine-bounds-solve-end')
  const machineStart=stages.find(e=>e.step==='objective-start'&&e.objective==='machineOperations')?.elapsedMs??null
  return {machine,boundedMachine,projected,fixedX,generic,
    boundedBuildMs:delta(machineStart,at('zero-slack-machine-bounds-model-built')),
    boundedVerificationMs:delta(boundedMachine.endElapsedMs,at('zero-slack-machine-bounds-verified')),
    machineTotalMs:delta(machineStart,stages.find(e=>e.step==='objective-fixed'&&e.objective==='machineOperations')?.elapsedMs??null),
    projectedBuildMs:delta(kindStart,at('projected-kinds-model-built')),
    fixedXBuildAndExtractionMs:delta(projected.endElapsedMs,at('projected-kinds-fixed-x-model-built')),
    independentVerificationMs:delta(fixedX.endElapsedMs,at('projected-kinds-verified')),
    kindsTotalMs:delta(kindStart,stages.find(e=>e.step==='objective-fixed'&&e.objective==='kinds')?.elapsedMs??null),
    solverWallMs:phases.find(p=>p.name==='solver-finished')?.solverWallMs??null,
    physicalPhaseElapsedMs:phases.find(p=>p.name==='physical-parity-checked')?.elapsedMs??null}
}
function inspect(run) {
  const {stages,phases,measured}=run
  const find=step=>stages.filter(e=>e.step===step)
  const fp=phases.filter(p=>p.name==='cohort-model-built')
  const fingerprintsOK=fp.length===1&&same(manifest(fp[0]),expected)
  const fixed=find('objective-fixed')
  const prefix=fixed.slice(0,4).map(e=>[e.objective,e.optimum])
  const prefixComplete=prefix.length===4
  const derived=prefix.length>=2?-prefix[1][1]/2:null
  const prefixOK=fixed.length<=5&&fixed.every((e,i)=>e.objective===objectiveKeys[i]&&isInt(e.optimum))&&
    (prefix.length<1||prefix[0][1]===10)&&(prefix.length<2||prefix[1][1]===-1138)&&
    (prefix.length<3||prefix[2][1]>=0)&&(prefix.length<4||prefix[3][1]===derived)
  const machine=find('generic-model-built').filter(e=>e.objective==='machineOperations')
  const machineEnds=find('generic-solve-end').filter(e=>e.objective==='machineOperations')
  const bound=find('zero-slack-machine-bounds-model-built')
  const boundStarts=find('zero-slack-machine-bounds-solve-start')
  const boundEnds=find('zero-slack-machine-bounds-solve-end')
  const boundVerified=find('zero-slack-machine-bounds-verified')
  const machineFallback=find('zero-slack-machine-bounds-fallback')
  const implied=find('objective-implied-fix')
  const projected=find('projected-kinds-model-built')
  const generic=find('generic-model-built').filter(e=>e.objective==='kinds')
  const fallback=find('projected-kinds-fallback')
  const verified=find('projected-kinds-verified')
  const fixedX=find('projected-kinds-fixed-x-model-built')
  const dims=(e,assignments,fixes)=>e.recipes===expected.recipes&&e.productionVariables===expected.recipes&&
    e.operationVariables===expected.operationVariables&&e.assignmentVariables===assignments&&e.fixedObjectives===fixes
  const machineOK=machine.length<=1&&machine.every(e=>dims(e,expected.groupedAssignmentVariables,2)&&
    e.groupedAssignments===1&&e.relaxedAssignments===1&&e.exactGroupedCapacity===1&&e.derivedProductionCostFix===derived&&(e.substitutedOperationExpressions??0)===0)
  const boundOK=bound.length<=1&&bound.every(e=>e.fixedObjectives===2&&e.productionVariables===expected.recipes&&
    e.operationVariables===expected.operationVariables&&e.assignmentVariables===expected.groupedAssignmentVariables&&
    e.groupConstraints===expected.assignmentGroups&&e.zeroRecipeBounds===expected.boundSummary.zeroRecipeBounds&&
    e.zeroEdges===expected.boundSummary.zeroEdges&&e.quantityUpperSum===expected.boundSummary.quantityUpperSum)&&
    boundStarts.length<=bound.length&&boundEnds.length<=boundStarts.length&&boundVerified.length<=1&&machineFallback.length<=1&&
    (!boundVerified.length||boundEnds.length===1&&boundEnds[0].status==='optimal'&&isInt(boundVerified[0].optimum)&&boundVerified[0].optimum>=0&&
      machineFallback.length===0&&machine.length===0&&(prefix.length<3||prefix[2][1]===boundVerified[0].optimum))&&
    find('zero-slack-machine-bounds-gate-rejected').length===0
  const machineFixed=prefix.length>=3
  const machineRouteOK=run.arm==='control'?!stages.some(e=>e.step.startsWith('zero-slack-machine-bounds-'))&&
      (!machineFixed||machine.length===1&&machineEnds.some(e=>e.status==='optimal')):
    boundOK&&(!machine.length||machineFallback.length===1)&&
      (!machineFixed||boundVerified.length===1||machineFallback.length===1&&machine.length===1&&machineEnds.some(e=>e.status==='optimal'))
  const costOK=implied.length<=1&&implied.every(e=>e.optimum===derived&&e.proof==='zero-slack-post-machine'&&e.objective==='cost')&&
    !stages.some(e=>e.objective==='cost'&&['generic-model-built','generic-solve-start','generic-solve-end'].includes(e.step))
  const genericOK=generic.length===1&&dims(generic[0],expected.originalAssignmentVariables,4)&&generic[0].groupedAssignments===0&&generic[0].relaxedAssignments===0
  const projectedOK=projected.length===1&&dims(projected[0],expected.groupedAssignmentVariables,4)&&projected[0].usageVariables===expected.recipes
  const fixedXOK=fixedX.length===0||fixedX.length===1&&dims(fixedX[0],expected.originalAssignmentVariables,5)
  const adapter=phases.find(p=>p.name==='solver-start')?.adapter
  const routeOK=adapter===(run.arm==='candidate'?'zeroSlackMachineBoundSolverAdapter':'zeroSlackKindsProjectionSolverAdapter')&&
    machineOK&&machineRouteOK&&costOK&&(!prefixComplete||implied.length===1)&&
    (projected.length===0||projectedOK)&&fixedXOK&&fallback.length<=1&&verified.length<=1&&
    (generic.length===0||genericOK&&fallback.length===1)&&(!fixedX.length||projectedOK)&&
    (!verified.length||fixedX.length===1&&fallback.length===0&&generic.length===0)&&
    (!(generic.length||projected.length)||prefixComplete)
  const returned=run.outcome==='completed'
  const machineRoute=boundVerified.length===1?'bounds-verified':run.arm==='control'?'original-grouped':'bounds-fallback'
  const witnessOK=returned?fingerprintsOK&&prefixOK&&prefixComplete&&routeOK&&measured?.witnessVerified===true&&measured.arm===run.arm&&measured.size===20&&
    measured.cohortFingerprint===expected.cohortFingerprint&&measured.modelFingerprint===expected.modelFingerprint&&
    measured.machineRoute===machineRoute&&fixed.length===5&&same(fixed.map(e=>e.optimum),measured.lexVector)&&isInt(measured.lexVector[4])&&
    measured.lexVector[4]>=1&&measured.lexVector[4]<=10&&phases.some(p=>p.name==='physical-parity-checked')&&
    (measured.route==='projected-verified'?verified.length===1&&verified[0].optimum===measured.lexVector[4]&&
      verified[0].assignments===20&&find('projected-kinds-solve-end').some(e=>e.status==='optimal')&&
      find('projected-kinds-fixed-x-solve-end').some(e=>e.status==='optimal')&&fixedX.length===1&&generic.length===0&&fallback.length===0:
      genericOK&&find('generic-solve-end').some(e=>e.objective==='kinds'&&e.status==='optimal')&&measured.route==='generic-fallback'&&verified.length===0):null
  return {fingerprintsOK,prefixOK,prefixComplete,prefix,routeOK,witnessOK,machineFixed,
    machineBoundBuilt:bound.length===1,machineBoundVerified:boundVerified.length===1&&machineFixed,machineVerifiedOptimum:boundVerified[0]?.optimum??null,
    projectedVerified:returned&&measured?.route==='projected-verified'&&witnessOK===true,
    fallbackObserved:fallback.length>0||machineFallback.length>0,machineFallbackObserved:machineFallback.length>0,kindsFallbackObserved:fallback.length>0,
    lastStage:stages.at(-1)??null,timing:timing(stages,phases)}
}
function summarize(runs,integrityOK) {
  const complete=runs.filter(r=>r.outcome==='completed')
  const sameReturned=complete.length>=2?complete.every(r=>same(r.measured.lexVector,complete[0].measured.lexVector)):null
  const validReturned=complete.length>0?complete.every(r=>r.audit.witnessOK===true):null
  const observedMachine=runs.flatMap(r=>[r.audit.prefix[2]?.[1],r.audit.machineVerifiedOptimum].filter(isInt))
  const prefixConsistent=runs.every(a=>runs.every(b=>same(a.audit.prefix.slice(0,b.audit.prefix.length),b.audit.prefix.slice(0,a.audit.prefix.length))))&&
    observedMachine.every(n=>n===observedMachine[0])
  const allPrefixesComplete=runs.length===4&&runs.every(r=>r.audit.prefixComplete)
  const evidenceOK=runs.length===4&&integrityOK&&prefixConsistent&&same(runs.map(r=>r.arm),['control','candidate','candidate','control'])&&
    sameReturned!==false&&runs.every(r=>r.audit.fingerprintsOK&&r.audit.prefixOK&&r.audit.routeOK&&r.outcome!=='failed-or-unresolved'&&r.audit.witnessOK!==false)
  const candidate=runs.filter(r=>r.arm==='candidate'),control=runs.filter(r=>r.arm==='control')
  const candidateMachineVerified=candidate.length===2&&candidate.every(r=>r.audit.machineBoundVerified&&!r.audit.machineFallbackObserved)
  const candidateVerified=candidateMachineVerified&&candidate.every(r=>r.audit.projectedVerified&&!r.audit.fallbackObserved)
  const cleanComparison=candidateVerified&&control.every(r=>r.audit.projectedVerified&&!r.audit.fallbackObserved)
  const fullParity=evidenceOK&&allPrefixesComplete&&complete.length===4&&sameReturned===true&&validReturned===true
  const controlMachineCensored=control.length===2&&control.every(r=>r.outcome==='hard-wall-timeout-not-infeasible'&&
    r.audit.prefix.length===2&&r.audit.timing?.machine.started&&!r.audit.timing.machine.ended)
  const machineBoundedProgress=evidenceOK&&candidateMachineVerified&&controlMachineCensored
  const boundedCompletion=machineBoundedProgress&&candidateVerified&&sameReturned===true&&validReturned===true
  return {evidenceOK,integrityOK,prefixConsistent,allPrefixesComplete,completedCount:complete.length,validReturned,sameReturned,
    candidateMachineVerified,candidateVerified,cleanComparison,fullParity,controlMachineCensored,machineBoundedProgress,boundedCompletion,
    disposition:!evidenceOK?'invalid-or-incomplete-evidence':fullParity&&cleanComparison?'complete-parity-directional-timing-only':
      boundedCompletion?'candidate-completes-control-machine-censored-no-full-AB-parity':machineBoundedProgress?'machine-stage-bounded-progress-no-full-completion':
      fullParity?'complete-parity-with-fallback-no-isolated-speed-claim':'bounded-unresolved'}
}
// Tiny runner self-checks: a missing end event never becomes a zero duration,
// and no returned solution never becomes a successful witness/parity claim.
if(process.argv.includes('--self-test')){
  assert.equal(segment([{step:'start',elapsedMs:12}],'start','end').durationMs,null)
  assert.equal(segment([{step:'start',elapsedMs:12},{step:'end',elapsedMs:19,status:'optimal'}],'start','end').durationMs,7)
  const empty=summarize([],true)
  assert.equal(empty.validReturned,null)
  assert.equal(empty.sameReturned,null)
  assert.equal(empty.fullParity,false)
  assert.equal(empty.boundedCompletion,false)
  const censored=['control','candidate','candidate','control'].map(arm=>({arm,outcome:'hard-wall-timeout-not-infeasible',
    audit:{fingerprintsOK:true,prefixOK:true,prefix:[],prefixComplete:false,routeOK:true,witnessOK:null,projectedVerified:false}}))
  assert.equal(summarize(censored,true).disposition,'bounded-unresolved')
  assert.equal(summarize(censored,true).validReturned,null)
  assert.equal(summarize(censored,true).allPrefixesComplete,false)
  const mismatch=censored.map((r,i)=>({...r,audit:{...r.audit,prefix:[['productionUnits',i===0?9:10]]}}))
  assert.equal(summarize(mismatch,true).prefixConsistent,false)
  const small={recipes:1,assignmentGroups:1,originalAssignmentVariables:20,groupedAssignmentVariables:20,
    recipeEligibilityHistogram:[...Array(20).fill(0),1],groupEligibilityHistogram:[...Array(20).fill(0),1],
    customerEligibilityDegrees:Array(20).fill(1),customerGroupedEligibilityDegrees:Array(20).fill(1)}
  assert.equal(eligibilityOK(small),true)
  assert.equal(eligibilityOK({...small,originalAssignmentVariables:21}),false)
  const p=[['productionUnits',10],['negativeAssignedIngredientCost',-1138]]
  const machineCensored=censored.map(r=>({...r,audit:{...r.audit,prefix:p,timing:{machine:{started:true,ended:false}}}}))
  const progress=machineCensored.map(r=>r.arm==='candidate'?{...r,audit:{...r.audit,prefix:[...p,['machineOperations',30]],machineBoundVerified:true,machineVerifiedOptimum:30}}:r)
  assert.equal(summarize(progress,true).machineBoundedProgress,true)
  assert.equal(summarize(progress,true).boundedCompletion,false)
  assert.equal(summarize(progress,true).validReturned,null)
  const disagreement=progress.map((r,i)=>i===1?{...r,audit:{...r.audit,machineVerifiedOptimum:31}}:r)
  assert.equal(summarize(disagreement,true).evidenceOK,false)
  const completeB=progress.map(r=>r.arm==='candidate'?{...r,outcome:'completed',measured:{lexVector:[10,-1138,30,569,7]},
    audit:{...r.audit,prefix:[...p,['machineOperations',30],['cost',569]],prefixComplete:true,projectedVerified:true,witnessOK:true}}:r)
  assert.equal(summarize(completeB,true).boundedCompletion,true)
  assert.equal(summarize(completeB,true).fullParity,false)
  const withFallback=completeB.map(r=>r.arm==='candidate'?{...r,audit:{...r.audit,fallbackObserved:true,machineFallbackObserved:true}}:r)
  assert.equal(summarize(withFallback,true).boundedCompletion,false)
  const completeMismatch=completeB.map((r,i)=>i===1?{...r,measured:{lexVector:[10,-1138,30,569,8]}}:r)
  assert.equal(summarize(completeMismatch,true).evidenceOK,false)
  const allComplete=completeB.map(r=>r.arm==='control'?{...r,outcome:'completed',measured:{lexVector:[10,-1138,30,569,7]},
    audit:{...r.audit,prefix:[...p,['machineOperations',30],['cost',569]],prefixComplete:true,projectedVerified:true,witnessOK:true}}:r)
  assert.equal(summarize(allComplete,true).fullParity,true)
  assert.equal(summarize(allComplete,true).cleanComparison,true)
  assert.equal(summarize(allComplete,true).boundedCompletion,false)
  console.log('ABBA runner self-checks passed')
  process.exit(0)
}
const checkoutSha=git('rev-parse','HEAD')
git('merge-base','--is-ancestor',anchor,'HEAD')
const changes=git('diff','--name-only',anchor+'..HEAD').split('\n').filter(Boolean)
assert.equal(changes.length,allowed.size)
assert.ok(changes.every(p=>allowed.has(p)))
assert.equal(status(),'')
assertSource()
const out=resolve('artifacts','optimizer-machine-bounds20-abba.json')
await mkdir(resolve('artifacts'),{recursive:true})
const report={checkoutSha,anchor,solverBlob,size:20,capSec:60,gitStatusBefore:'',
  environment:{node:process.version,platform:process.platform,arch:process.arch},runs:[]}
const save=()=>writeFile(out,JSON.stringify(report,null,2)+'\n')
await save()
async function runArm(arm,sequence){
  assertSource()
  const start=performance.now()
  const child=spawn(process.execPath,[resolve('node_modules/vitest/vitest.mjs'),'run',
    'src/domain/optimizerDevMachineBounds20Comparison.test.ts','--reporter=verbose','--maxWorkers=1'],{
    env:{...process.env,OPTIMIZER_DEV_MACHINE_BOUNDS20_AB:'1',OPTIMIZER_DEV_MACHINE_BOUNDS20_ARM:arm,OPTIMIZER_DEV_MACHINE_BOUNDS20_EXPECTED:JSON.stringify(expected),OPTIMIZER_DEV_SINGLETON_SUBSTITUTION:'0'},
    detached:true,stdio:['ignore','pipe','pipe']})
  let stdout='',stderr='',timedOut=false,spawnError=null
  child.stdout.on('data',c=>{stdout+=String(c)})
  child.stderr.on('data',c=>{stderr+=String(c)})
  child.on('error',e=>{spawnError=String(e)})
  const timer=setTimeout(()=>{timedOut=true;try{process.kill(-child.pid,'SIGKILL')}catch{child.kill('SIGKILL')}},60000)
  const {exitCode,signal}=await new Promise(done=>child.on('close',(exitCode,signal)=>done({exitCode,signal})))
  clearTimeout(timer)
  const processWallMs=Math.round(performance.now()-start)
  const stages=parse(stdout,'[optimizer-machine-bounds20-ab-stage]')
  const phases=parse(stdout,'[optimizer-machine-bounds20-ab-phase]')
  const measured=parse(stdout,'[optimizer-machine-bounds20-ab-result]').at(-1)??null
  const run={arm,sequence,solverBlob:git('hash-object',solver),processWallMs,
    outcome:timedOut?'hard-wall-timeout-not-infeasible':exitCode===0&&measured?.completed?'completed':'failed-or-unresolved',
    exitCode,signal,spawnError,stages,phases,measured,tail:{stdout:stdout.slice(-32000),stderr:stderr.slice(-16000)}}
  if(arm!=='structure')run.audit=inspect(run)
  return run
}
try{
  // Same checkout/dependencies, separate fresh OS process, structure-only.
  // The manifest is generated and frozen BEFORE any timed solver arm.
  const preflight=await runArm('structure',0)
  report.preflight=preflight
  await save()
  assert.equal(preflight.exitCode,0)
  assert.equal(preflight.signal,null)
  assert.equal(preflight.spawnError,null)
  assert.equal(preflight.stages.length,0)
  assert.equal(preflight.measured,null)
  const candidates=preflight.phases.filter(p=>p.name==='cohort-model-built')
  assert.equal(candidates.length,1)
  expected=manifest(candidates[0])
  assert.equal(expected.size,20)
  assert.equal(expected.pairs,10)
  assert.equal(expected.minimumProductionUnits,10)
  assert.equal(expected.zeroSlackWitness,1)
  assert.equal(expected.unresolved,0)
  assert.equal(expected.nested12CohortFingerprint,cohort)
  assert.equal(expected.nested12ModelFingerprint,model)
  assert.equal(expected.nested16CohortFingerprint,cohort16)
  assert.equal(expected.nested16ModelFingerprint,model16)
  assert.notEqual(expected.cohortFingerprint,cohort16)
  assert.notEqual(expected.modelFingerprint,model16)
  assert.equal(expected.cohortFingerprint,cohort20)
  assert.equal(expected.modelFingerprint,model20)
  assert.deepEqual([expected.recipes,expected.originalAssignmentVariables,expected.groupedAssignmentVariables,expected.operationVariables,expected.assignmentGroups],[7003,27130,2917,14223,615])
  assert.deepEqual(expected.boundSummary,{zeroRecipeBounds:2321,zeroEdges:4466,quantityUpperSum:26929,operationUpperSum:10480,groupQuantityUpperSum:38170,recipeQuantityUpperSum:73118,originalQuantityUpperSum:101897})
  assert.notEqual(expected.cohortFingerprint,cohort)
  assert.notEqual(expected.modelFingerprint,model)
  for(const k of ['recipes','originalAssignmentVariables','groupedAssignmentVariables','assignmentGroups','operationVariables'])assert.ok(isInt(expected[k])&&expected[k]>0)
  assert.ok(expected.groupedAssignmentVariables<=expected.originalAssignmentVariables)
  assert.ok(eligibilityOK(expected),'Eligibility distributions must conserve recipes/groups and assignment edges')
  report.structureManifest=expected
  // Preflight has no optimization result by design.
  report.preflight.outcome='structure-only-completed'
  await save()
  console.log('Pinned historical 20 machine bound structure manifest',JSON.stringify(expected))
  assertSource()
  for(const [i,arm] of ['control','candidate','candidate','control'].entries()){
    console.log('ABBA arm',i+1,arm)
    const run=await runArm(arm,i+1)
    report.runs.push(run)
    await save()
    console.log(JSON.stringify({arm,sequence:i+1,outcome:run.outcome,wallMs:run.processWallMs,audit:run.audit}))
    assertSource()
    // Timeout is a censored observation, not a test failure. Stop only on a
    // true runner/assertion failure, or a completed but invalid witness.
    if(run.outcome==='failed-or-unresolved'||run.audit.witnessOK===false||!run.audit.fingerprintsOK||!run.audit.prefixOK||!run.audit.routeOK)break
    const observed=summarize(report.runs,true)
    if(!observed.prefixConsistent||observed.sameReturned===false)break
  }
}finally{
  report.solverBlobAfter=git('hash-object',solver)
  report.unexpectedStatusAfter=unexpected()
  await save()
}
report.summary=summarize(report.runs,report.solverBlobAfter===solverBlob&&report.unexpectedStatusAfter.length===0&&
  report.runs.every(r=>r.solverBlob===solverBlob))
await save()
console.log(JSON.stringify(report.summary))
if(!(report.summary.fullParity&&report.summary.cleanComparison)&&!report.summary.boundedCompletion)process.exitCode=1
