// All external programs in these tests are fake: Git is a controlled CLI shim
// and the 'vitest' child is a synthetic JSON emitter, NOT the HiGHS solver.
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, readdirSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { expectedInstrumentedSolver } from './optimizer-singleton-source-integrity.mjs'

const runner = resolve(import.meta.dirname, 'optimizer-singleton-abba.mjs')
const anchorSource = [
  'export const fakeSolver = async () => {',
  '      let built = buildHighsStage(',
  '        stageDomain,',
  '      )',
  "      trace('generic-model-built', {",
  '        objective: objectiveKey,',
  '      })',
  "      trace('generic-solve-start', { index: objectiveIndex + 1, objective: objectiveKey })",
  '      let solution = await built.model.solve()',
  "      trace('generic-solve-end', { index: objectiveIndex + 1, objective: objectiveKey, status: solution.status })",
  '}',
  '',
].join('\n')

function fixture({ drift = false, tamper = false, badAncestor = false, dirty = false, fast = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'optimizer307-synthetic-integration-'))
  const bin = join(root, 'bin')
  mkdirSync(bin)
  mkdirSync(join(root, 'src/domain'), { recursive: true })
  mkdirSync(join(root, 'node_modules/vitest'), { recursive: true })
  writeFileSync(join(root, 'src/domain/optimizerHighsSolver.ts'),
    expectedInstrumentedSolver(anchorSource) + (tamper ? '\n// unreviewed solver modification' : ''))
  const git = `#!/usr/bin/env node
const fs = require('node:fs')
const a = process.argv.slice(2)
if (a[0] === 'rev-parse') console.log('ffffffffffffffffffffffffffffffffffffffff')
else if (a[0] === 'merge-base') process.exit(process.env.SYNTHETIC_BAD_ANCESTOR === '1' ? 1 : 0)
else if (a[0] === 'diff') console.log('src/domain/optimizerHighsSolver.ts')
else if (a[0] === 'show') process.stdout.write(fs.readFileSync(process.env.SYNTHETIC_ANCHOR_SOURCE, 'utf8'))
else if (a[0] === 'status' && process.env.SYNTHETIC_DIRTY === '1') console.log(' M src/domain/optimizer.ts')
else if (a[0] === 'status') process.exit(0)
else process.exit(4)
`
  writeFileSync(join(bin, 'git'), git, { mode: 0o755 })
  const anchorPath = join(root, 'anchor.txt')
  writeFileSync(anchorPath, anchorSource)
  const mock = `// Synthetic benchmark emitter. No optimizer code is imported.
const size = Number(process.env.OPTIMIZER_DEV_SINGLETON_AB_SIZE)
const arm = process.env.OPTIMIZER_DEV_SINGLETON_SUBSTITUTION === '1' ? 'opt-in' : 'generic'
const replaced = arm === 'opt-in' ? 2 : 0
const op = 10 - replaced
const phase = name => console.info('[optimizer-singleton-ab-phase]', JSON.stringify({ name }))
phase('fixture-prepare-start')
phase('solver-start')
phase('solver-finished')
const measured = {
 completed:true, arm,size,cohortFingerprint:'stable-cohort',
 modelFingerprint: process.env.SYNTHETIC_DRIFT === '1' && arm === 'opt-in' ? 'drifted' : 'stable-model',
 lexVector:{ productionUnits:size/2, negativeAssignedIngredientCost:-10*size, machineOperations:9 },
 machineStage:{ firstSolveStatus:'optimal',sourceDerivedIntegerVariables:5+op,
 sourceDerivedColumns:12+op,sourceDerivedContinuousVariables:7,
 sourceDerivedConstraintRows:size+3+2*op+3,xVariables:5,yVariables:7,opVariables:op,
 groupedAssignmentGroups:3,substitutedExpressions:replaced,modelBuildMs:3,
 solveMs:process.env.SYNTHETIC_FAST==='1'?10:arm==='opt-in'?150:200 },
 physicalWitness:{ independentlyRecomputedMachineOperations:9,
 physicalProductionMachineOperations:9,assignedServings:size },
}
console.info('[optimizer-singleton-ab]',JSON.stringify(measured))
phase('physical-parity-checked')
`
  writeFileSync(join(root, 'node_modules/vitest/vitest.mjs'), mock)
  return { root, bin, anchorPath, drift, badAncestor, dirty, fast }
}

function syntheticRun(options = {}) {
  const f = fixture(options)
  try {
    const result = spawnSync(process.execPath, [runner], {
      cwd:f.root,encoding:'utf8',timeout:15_000,
      env:{...process.env,PATH:f.bin + ':' + process.env.PATH,
        SYNTHETIC_ANCHOR_SOURCE:f.anchorPath,
        SYNTHETIC_BAD_ANCESTOR:f.badAncestor?'1':'0',
        SYNTHETIC_DRIFT:f.drift?'1':'0',
        SYNTHETIC_DIRTY:f.dirty?'1':'0',SYNTHETIC_FAST:f.fast?'1':'0',
        OPTIMIZER_AB_SIZES:f.fast?'8,12':'8',OPTIMIZER_AB_CAP_SEC:'15'},
    })
    const reports = (existsSync(join(f.root, 'artifacts'))
      ? readdirSync(join(f.root,'artifacts'),{withFileTypes:true}) : [])
      .filter(x=>x.isFile()&&x.name.endsWith('.json'))
      .map(x=>JSON.parse(readFileSync(join(f.root,'artifacts',x.name),'utf8')))
    return { exitCode:result.status, stderr:result.stderr, stdout:result.stdout, reports }
  } finally {rmSync(f.root,{recursive:true,force:true})}
}

test('actual runner process accepts a reviewed descendant and writes all four synthetic ABBA arms', () => {
  const run=syntheticRun()
  assert.equal(run.exitCode,0,run.stderr + run.stdout)
  assert.equal(run.reports.length,1)
  assert.equal(run.reports[0].runs.length,4)
  assert.equal(run.reports[0].instrumentedSolverSourceVerified,true)
  assert.equal(run.reports[0].comparisons[0].parityVerifiedForReturnedSolutions,true)
  assert.equal(run.reports[0].comparisons[0].timingInterpretation,'directional-benefit-needs-larger-fixture')
})

test('actual runner process rejects different synthetic model under identical customer count', () => {
  const run=syntheticRun({drift:true})
  assert.equal(run.exitCode,1,run.stderr + run.stdout)
  assert.equal(run.reports[0].runs.length,4)
  assert.equal(run.reports[0].comparisons[0].parityVerifiedForReturnedSolutions,false)
  assert.equal(run.reports[0].comparisons[0].optInOverGenericRuntimeRatio,null)
})

test('actual runner refuses a semantically altered solver even when Git ancestry is plausible', () => {
  const run=syntheticRun({tamper:true})
  assert.notEqual(run.exitCode,0)
  assert.match(run.stderr,/Solver differs/)
})

test('actual runner refuses an unrelated SHA rather than quietly comparing different source', () => {
  const run=syntheticRun({badAncestor:true})
  assert.notEqual(run.exitCode,0)
  assert.match(run.stderr,/Not a descendant/)
})

test('actual runner refuses a dirty worktree outside the reviewed commit', () => {
  const run=syntheticRun({dirty:true})
  assert.notEqual(run.exitCode,0)
  assert.match(run.stderr,/clean committed worktree/)
  assert.equal(run.reports.length,0)
})

test('too-fast cohort is accepted for parity but stops before larger cohort', () => {
  const run=syntheticRun({fast:true})
  assert.equal(run.exitCode,0,run.stderr + run.stdout)
  assert.equal(run.reports[0].runs.length,4)
  assert.equal(run.reports[0].stoppedAfterTooFastCohort,8)
  assert.equal(run.reports[0].comparisons[0].parityVerifiedForReturnedSolutions,true)
})
