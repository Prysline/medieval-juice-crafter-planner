import { spawn, execFileSync } from 'node:child_process'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { performance } from 'node:perf_hooks'
import { resolve } from 'node:path'

// Diagnostic only. Exact original blobs, no solver instrumentation or feature toggles.
const control = '86ea383924b1c058e3feef24367108bab04c3745'
const candidate = '0ffc53c97962e7ced477666aace8f57441527e77'
const solver = 'src/domain/optimizerHighsSolver.ts'
const expected = { control: '8d0641c4d8257db69bc47b4ec9b92511af642687', candidate: '5181f456c898c327cf45b1838bcf3d9800174613' }
const git = (...args) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }).trim()
const checkoutSha = git('rev-parse','HEAD')
const allowed = new Set(["src/domain/optimizerDevCostBoundedComparison.test.ts","scripts/optimizer-cost-abba.mjs",".github/workflows/optimizer-cost-bounded-ab.yml"])
git('merge-base','--is-ancestor',candidate,'HEAD')
const changes = git('diff','--name-only',candidate+'..HEAD').split('\n').filter(Boolean)
if (changes.length !== allowed.size || changes.some(p => !allowed.has(p))) throw Error('Unexpected committed changes since correctness anchor')
const status = () => git('status','--porcelain=v1','--untracked-files=all')
if (status()) throw Error('Expected clean committed checkout')
const source = {
  control: execFileSync('git',['show',control+':'+solver],{maxBuffer:16*1024*1024}),
  candidate: execFileSync('git',['show',candidate+':'+solver],{maxBuffer:16*1024*1024}),
}
for (const [arm,ref] of Object.entries({control,candidate})) {
  if (git('rev-parse',ref+':'+solver)!==expected[arm]) throw Error('Wrong pinned solver blob')
}
if (!(await readFile(solver)).equals(source.candidate)) throw Error('Wrong initial solver source')
const out = resolve('artifacts','optimizer-cost-abba.json')
await mkdir(resolve('artifacts'),{recursive:true})
const report = { checkoutSha, control, candidate, expected, size:12, capSec:60,
  gitStatusBefore:'', environment:{node:process.version, platform:process.platform, arch:process.arch}, runs:[] }
const save = () => writeFile(out,JSON.stringify(report,null,2)+'\n')
await save()
const parse = (text,marker) => text.split(/\r?\n/).flatMap(line => {
  const i=line.indexOf(marker+' ')
  if (i<0) return []
  try { return [JSON.parse(line.slice(i+marker.length+1))] } catch { return [] }
})
async function runArm(arm, sequence) {
  await writeFile(solver,source[arm])
  if (git('hash-object',solver)!==expected[arm]) throw Error('Arm source mismatch')
  const start=performance.now()
  const child=spawn(process.execPath,[resolve('node_modules/vitest/vitest.mjs'),'run',
    'src/domain/optimizerDevCostBoundedComparison.test.ts','--reporter=verbose','--maxWorkers=1'], {
    env:{...process.env,OPTIMIZER_DEV_COST_AB:'1',OPTIMIZER_DEV_COST_ARM:arm,OPTIMIZER_DEV_SINGLETON_SUBSTITUTION:'0'},
    detached:true,stdio:['ignore','pipe','pipe'],
  })
  let stdout='',stderr='',timedOut=false,spawnError=null
  child.stdout.on('data',c=>{stdout=(stdout+String(c)).slice(-1000000)})
  child.stderr.on('data',c=>{stderr=(stderr+String(c)).slice(-500000)})
  child.on('error',e=>{spawnError=String(e)})
  const timer=setTimeout(()=>{timedOut=true;try{process.kill(-child.pid,'SIGKILL')}catch{child.kill('SIGKILL')}},60000)
  const {exitCode,signal}=await new Promise(done=>child.on('close',(exitCode,signal)=>done({exitCode,signal})))
  clearTimeout(timer)
  const stages=parse(stdout,'[optimizer-cost-ab-stage]')
  const phases=parse(stdout,'[optimizer-cost-ab-phase]')
  const measured=parse(stdout,'[optimizer-cost-ab-result]').at(-1)??null
  return {arm,sequence,solverBlob:expected[arm],processWallMs:Math.round(performance.now()-start),
    outcome:timedOut?'hard-wall-timeout-not-infeasible':exitCode===0&&measured?.completed?'completed':'failed-or-unresolved',
    exitCode,signal,spawnError,stages,phases,measured,tail:{stdout:stdout.slice(-24000),stderr:stderr.slice(-12000)}}
}
try {
  for (const [i,arm] of ['control','candidate','candidate','control'].entries()) {
    console.log('ABBA arm',i+1,arm)
    const run=await runArm(arm,i+1)
    report.runs.push(run)
    await save()
    console.log(JSON.stringify({arm,sequence:i+1,outcome:run.outcome,wallMs:run.processWallMs,lastStage:run.stages.at(-1)}))
    // Do not spend further arms on a real test/fixture/runner failure.
    if(run.outcome==='failed-or-unresolved') break
  }
} finally {
  await writeFile(solver,source.candidate)
  report.restoredSolverBlob=git('hash-object',solver)
  // artifacts are the only intentional untracked output.
  report.unexpectedStatusAfter=status().split('\n').filter(l=>l&&!l.startsWith('?? artifacts/'))
  await save()
}
const runs=report.runs
const fingerprintsOK=runs.length===4&&runs.every(run=>run.phases.some(p=>p.name==='cohort-model-built'&&
 p.cohortFingerprint==='7d0a32ae869c94a703f4e6e6d9c23928595c6d5d0c3b4ec35407afa6c6557403'&&
 p.modelFingerprint==='0944a3adfee452d086ab1c6d8e067bc844aec118357238c4aeb5d3cbcd896129'))
const prefixOK=runs.length===4&&runs.every(run=>{
 const fixed=run.stages.filter(e=>e.step==='objective-fixed')
 const machine=run.stages.filter(e=>e.step==='generic-model-built'&&e.objective==='machineOperations')
 return JSON.stringify(fixed.slice(0,3).map(e=>[e.objective,e.optimum]))===JSON.stringify([['productionUnits',6],['negativeAssignedIngredientCost',-688],['machineOperations',24]])&&
 machine.length===1&&machine[0].operationVariables===12402&&(machine[0].substitutedOperationExpressions??0)===0&&
 run.stages.some(e=>e.step==='generic-solve-end'&&e.objective==='machineOperations'&&e.status==='optimal')
})
const routingOK=runs.length===4&&runs.every(run=>{
 const implied=run.stages.filter(e=>e.step==='objective-implied-fix')
 const cost=run.stages.filter(e=>e.step==='generic-model-built'&&e.objective==='cost')
 return run.arm==='candidate'?implied.length===1&&implied[0].optimum===344&&cost.length===0:
 implied.length===0&&cost.length===1
})
const completed=runs.filter(r=>r.outcome==='completed')
const validReturned=completed.every(r=>r.measured?.witnessVerified===true&&r.measured.arm===r.arm&&r.measured.size===12)
const candidateRuns=runs.filter(r=>r.arm==='candidate')
const controlRuns=runs.filter(r=>r.arm==='control')
const sameReturned=completed.length>0&&completed.every(r=>JSON.stringify(r.measured.lexVector)===JSON.stringify(completed[0].measured.lexVector))
const integrityOK=report.restoredSolverBlob===expected.candidate&&report.unexpectedStatusAfter.length===0
const evidenceOK=fingerprintsOK&&prefixOK&&routingOK&&validReturned&&integrityOK&&runs.every(r=>r.outcome!=='failed-or-unresolved')
const fullParity=evidenceOK&&completed.length===4&&sameReturned
const boundedCompletion=evidenceOK&&sameReturned&&candidateRuns.length===2&&candidateRuns.every(r=>r.outcome==='completed')&&controlRuns.length===2&&controlRuns.every(r=>r.outcome==='hard-wall-timeout-not-infeasible')
report.summary={fingerprintsOK,prefixOK,routingOK,validReturned,sameReturned,integrityOK,fullParity,boundedCompletion,
 disposition:fullParity?'complete-parity-directional-timing-only':boundedCompletion?'candidate-completes-control-censored-no-full-AB-parity':'unresolved-or-invalid',
 controlWallMs:controlRuns.map(r=>r.processWallMs),candidateWallMs:candidateRuns.map(r=>r.processWallMs)}
await save()
console.log(JSON.stringify(report.summary))
if(!fullParity&&!boundedCompletion)process.exitCode=1
