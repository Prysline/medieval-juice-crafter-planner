import { spawn, execFileSync } from 'node:child_process'
import { mkdir, writeFile } from 'node:fs/promises'
import { performance } from 'node:perf_hooks'
import { resolve } from 'node:path'
import assert from 'node:assert/strict'

// Same source tree and dependency installation; only explicit adapter injection differs.
const anchor = '9f58d25a61aca7aa777e01f43ab3a5d71fbf8c56'
const solver = 'src/domain/optimizerHighsSolver.ts'
const solverBlob = 'f9d5fd66e70198cbeeabd6ba98f18fe993fa9fac'
const allowed = new Set(["src/domain/optimizerDevKindsBoundedComparison.test.ts","scripts/optimizer-kinds-abba.mjs",".github/workflows/optimizer-kinds-bounded-ab.yml"])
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
const prefix = [['productionUnits',6],['negativeAssignedIngredientCost',-688],['machineOperations',24],['cost',344]]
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
  return {machine,projected,fixedX,generic,
    projectedBuildMs:delta(kindStart,at('projected-kinds-model-built')),
    fixedXBuildAndExtractionMs:delta(projected.endElapsedMs,at('projected-kinds-fixed-x-model-built')),
    independentVerificationMs:delta(fixedX.endElapsedMs,at('projected-kinds-verified')),
    kindsTotalMs:delta(kindStart,stages.find(e=>e.step==='objective-fixed'&&e.objective==='kinds')?.elapsedMs??null),
    solverWallMs:phases.find(p=>p.name==='solver-finished')?.solverWallMs??null,
    physicalPhaseElapsedMs:phases.find(p=>p.name==='physical-parity-checked')?.elapsedMs??null}
}
function inspect(run) {
  const {stages,phases,measured}=run
  const find=(step)=>stages.filter(e=>e.step===step)
  const fp=phases.filter(p=>p.name==='cohort-model-built')
  const fingerprintsOK=fp.length===1&&fp[0].cohortFingerprint===cohort&&fp[0].modelFingerprint===model&&fp[0].recipes===6068
  const fixed=find('objective-fixed')
  const machine=find('generic-model-built').filter(e=>e.objective==='machineOperations')
  const implied=find('objective-implied-fix')
  const prefixOK=JSON.stringify(fixed.slice(0,4).map(e=>[e.objective,e.optimum]))===JSON.stringify(prefix)&&
    machine.length===1&&machine[0].productionVariables===6068&&machine[0].operationVariables===12402&&
    machine[0].assignmentVariables===1712&&machine[0].groupedAssignments===1&&machine[0].relaxedAssignments===1&&
    (machine[0].substitutedOperationExpressions??0)===0&&
    find('generic-solve-end').some(e=>e.objective==='machineOperations'&&e.status==='optimal')&&
    implied.length===1&&implied[0].optimum===344&&implied[0].proof==='zero-slack-post-machine'&&
    !stages.some(e=>e.objective==='cost'&&['generic-model-built','generic-solve-start','generic-solve-end'].includes(e.step))
  const projected=find('projected-kinds-model-built')
  const generic=find('generic-model-built').filter(e=>e.objective==='kinds')
  const fallback=find('projected-kinds-fallback')
  const verified=find('projected-kinds-verified')
  const fixedX=find('projected-kinds-fixed-x-model-built')
  const genericOK=generic.length===1&&generic[0].fixedObjectives===4&&generic[0].productionVariables===6068&&
    generic[0].assignmentVariables===17555&&generic[0].operationVariables===12402&&generic[0].groupedAssignments===0&&generic[0].relaxedAssignments===0
  const projectedOK=projected.length===1&&projected[0].fixedObjectives===4&&projected[0].productionVariables===6068&&
    projected[0].assignmentVariables===1712&&projected[0].usageVariables===6068&&projected[0].operationVariables===12402
  const fixedXOK=fixedX.length===0||fixedX.length===1&&fixedX[0].fixedObjectives===5&&fixedX[0].recipes===6068&&
    fixedX[0].productionVariables===6068&&fixedX[0].assignmentVariables===17555&&fixedX[0].operationVariables===12402
  const routeOK=phases.find(p=>p.name==='solver-start')?.adapter===(run.arm==='candidate'?'zeroSlackKindsProjectionSolverAdapter':'highsSolverAdapter')&&
    (run.arm==='control'?genericOK&&projected.length===0&&fallback.length===0&&verified.length===0:
      projectedOK&&fixedXOK&&fallback.length<=1&&verified.length<=1&&
      (generic.length===0||genericOK&&fallback.length===1))
  const returned=run.outcome==='completed'
  const witnessOK=returned?measured?.witnessVerified===true&&measured.arm===run.arm&&measured.size===12&&
    measured.cohortFingerprint===cohort&&measured.modelFingerprint===model&&
    JSON.stringify(measured.lexVector?.slice(0,4))===JSON.stringify([6,-688,24,344])&&
    Number.isSafeInteger(measured.lexVector?.[4])&&measured.lexVector[4]>=1&&measured.lexVector[4]<=6&&
    fixed.length===5&&fixed[4].objective==='kinds'&&fixed[4].optimum===measured.lexVector[4]&&
    phases.some(p=>p.name==='physical-parity-checked')&&
    (measured.route==='projected-verified'?verified.length===1&&verified[0].optimum===measured.lexVector[4]&&
      verified[0].assignments===12&&find('projected-kinds-solve-end').some(e=>e.status==='optimal')&&
      find('projected-kinds-fixed-x-solve-end').some(e=>e.status==='optimal')&&fixedX.length===1&&generic.length===0&&fallback.length===0:
      genericOK&&find('generic-solve-end').some(e=>e.objective==='kinds'&&e.status==='optimal')&&
      measured.route===(run.arm==='control'?'generic-control':'generic-fallback')&&verified.length===0):null
  return {fingerprintsOK,prefixOK,routeOK,witnessOK,projectedVerified:returned&&measured?.route==='projected-verified'&&witnessOK===true,
    fallbackObserved:fallback.length>0,lastStage:stages.at(-1)??null,timing:timing(stages,phases)}
}
function summarize(runs,integrityOK) {
  const complete=runs.filter(r=>r.outcome==='completed')
  const sameReturned=complete.length>=2?complete.every(r=>JSON.stringify(r.measured.lexVector)===JSON.stringify(complete[0].measured.lexVector)):null
  const validReturned=complete.length>0?complete.every(r=>r.audit.witnessOK===true):null
  const evidenceOK=runs.length===4&&integrityOK&&runs.every(r=>r.audit.fingerprintsOK&&r.audit.prefixOK&&r.audit.routeOK&&
    r.outcome!=='failed-or-unresolved'&&r.audit.witnessOK!==false)
  const candidate=runs.filter(r=>r.arm==='candidate'),control=runs.filter(r=>r.arm==='control')
  const candidateVerified=candidate.length===2&&candidate.every(r=>r.audit.projectedVerified)
  const fullParity=evidenceOK&&complete.length===4&&sameReturned===true&&validReturned===true
  const boundedCompletion=evidenceOK&&candidateVerified&&sameReturned===true&&validReturned===true&&
    control.length===2&&control.every(r=>r.outcome==='hard-wall-timeout-not-infeasible')
  return {evidenceOK,integrityOK,completedCount:complete.length,validReturned,sameReturned,candidateVerified,fullParity,boundedCompletion,
    disposition:fullParity&&candidateVerified?'complete-parity-directional-timing-only':boundedCompletion?'candidate-completes-control-censored-no-full-AB-parity':
      fullParity?'complete-parity-with-candidate-fallback-no-projection-claim':evidenceOK?'bounded-unresolved':'invalid-or-incomplete-evidence'}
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
    audit:{fingerprintsOK:true,prefixOK:true,routeOK:true,witnessOK:null,projectedVerified:false}}))
  assert.equal(summarize(censored,true).disposition,'bounded-unresolved')
  assert.equal(summarize(censored,true).validReturned,null)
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
const out=resolve('artifacts','optimizer-kinds-abba.json')
await mkdir(resolve('artifacts'),{recursive:true})
const report={checkoutSha,anchor,solverBlob,size:12,capSec:60,gitStatusBefore:'',
  environment:{node:process.version,platform:process.platform,arch:process.arch},runs:[]}
const save=()=>writeFile(out,JSON.stringify(report,null,2)+'\n')
await save()
async function runArm(arm,sequence){
  assertSource()
  const start=performance.now()
  const child=spawn(process.execPath,[resolve('node_modules/vitest/vitest.mjs'),'run',
    'src/domain/optimizerDevKindsBoundedComparison.test.ts','--reporter=verbose','--maxWorkers=1'],{
    env:{...process.env,OPTIMIZER_DEV_KINDS_AB:'1',OPTIMIZER_DEV_KINDS_ARM:arm,OPTIMIZER_DEV_SINGLETON_SUBSTITUTION:'0'},
    detached:true,stdio:['ignore','pipe','pipe']})
  let stdout='',stderr='',timedOut=false,spawnError=null
  child.stdout.on('data',c=>{stdout+=String(c)})
  child.stderr.on('data',c=>{stderr+=String(c)})
  child.on('error',e=>{spawnError=String(e)})
  const timer=setTimeout(()=>{timedOut=true;try{process.kill(-child.pid,'SIGKILL')}catch{child.kill('SIGKILL')}},60000)
  const {exitCode,signal}=await new Promise(done=>child.on('close',(exitCode,signal)=>done({exitCode,signal})))
  clearTimeout(timer)
  const processWallMs=Math.round(performance.now()-start)
  const stages=parse(stdout,'[optimizer-kinds-ab-stage]')
  const phases=parse(stdout,'[optimizer-kinds-ab-phase]')
  const measured=parse(stdout,'[optimizer-kinds-ab-result]').at(-1)??null
  const run={arm,sequence,solverBlob:git('hash-object',solver),processWallMs,
    outcome:timedOut?'hard-wall-timeout-not-infeasible':exitCode===0&&measured?.completed?'completed':'failed-or-unresolved',
    exitCode,signal,spawnError,stages,phases,measured,tail:{stdout:stdout.slice(-32000),stderr:stderr.slice(-16000)}}
  run.audit=inspect(run)
  return run
}
try{
  for(const [i,arm] of ['control','candidate','candidate','control'].entries()){
    console.log('ABBA arm',i+1,arm)
    const run=await runArm(arm,i+1)
    report.runs.push(run)
    await save()
    console.log(JSON.stringify({arm,sequence:i+1,outcome:run.outcome,wallMs:run.processWallMs,audit:run.audit}))
    assertSource()
    // Timeout is a censored observation, not a test failure. Stop only on a
    // true runner/assertion failure, or a completed but invalid witness.
    if(run.outcome==='failed-or-unresolved'||run.audit.witnessOK===false)break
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
if(!(report.summary.fullParity&&report.summary.candidateVerified)&&!report.summary.boundedCompletion)process.exitCode=1
