import { spawn, execFileSync } from 'node:child_process'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { summarizeCohort } from './optimizer-singleton-abba-summary.mjs'
import { anchorSha, solverPath, assertAllowedDescendantPaths, assertExactInstrumentedSolver } from './optimizer-singleton-source-integrity.mjs'

// Run FROM THE REPOSITORY ROOT after adding the benchmark test file.
// Each arm is a fresh process; the parent enforces a hard wall-clock cap.
// TIMEOUT IS NOT INFEASIBLE. Full 68/72 proxy solves are never triggered.
const parsedSizes = (process.env.OPTIMIZER_AB_SIZES ?? '8,12')
  .split(',').map(Number)
const sizes = parsedSizes.filter((size) =>
  Number.isInteger(size) && size >= 2 && size <= 32 && size % 2 === 0,
)
if (sizes.length !== parsedSizes.length || sizes.length === 0 ||
  new Set(sizes).size !== sizes.length) {
  throw new Error('OPTIMIZER_AB_SIZES must be unique even integers from 2 through 32')
}
const capSec = Number(process.env.OPTIMIZER_AB_CAP_SEC ?? '60')
if (!Number.isInteger(capSec) || capSec < 15 || capSec > 180) {
  throw new Error('OPTIMIZER_AB_CAP_SEC must be 15..180')
}
const runOrder = [false, true, true, false] // ABBA
const runId = new Date().toISOString().replaceAll(':', '-').replaceAll('.', '-')
const outputPath = resolve('artifacts', `optimizer-singleton-abba-${runId}.json`)
const vitestPath = resolve('node_modules/vitest/vitest.mjs')
const requiredSha = anchorSha
const checkoutSha = execFileSync('git', ['rev-parse', 'HEAD'], {
  encoding: 'utf-8',
}).trim()
if (checkoutSha !== requiredSha) {
  try {
    execFileSync('git', ['merge-base', '--is-ancestor', requiredSha, 'HEAD'])
  } catch {
    throw new Error(`Not a descendant of #307 anchor ${requiredSha}: HEAD=${checkoutSha}. Checkout must include anchor history (fetch-depth: 0).`)
  }
  const changedPaths = execFileSync('git', [
    'diff', '--name-only', `${requiredSha}..HEAD`,
  ], { encoding: 'utf-8' }).trim().split('\n').filter(Boolean)
  assertAllowedDescendantPaths(changedPaths)
}
// This check covers both committed and uncommitted changes. Descendant check
// alone is insufficient, since an unreviewed solver change would invalidate A/B.
const referenceSource = execFileSync('git', [
  'show', `${requiredSha}:${solverPath}`,
], { encoding: 'utf-8', maxBuffer: 10 * 1024 * 1024 })
const actualSource = await readFile(resolve(solverPath), 'utf-8')
assertExactInstrumentedSolver(referenceSource, actualSource)
const gitStatus = execFileSync('git', ['status', '--porcelain=v1', '--untracked-files=all'], {
  encoding: 'utf-8',
}).trim()
if (gitStatus) {
  throw new Error('Benchmark requires a clean committed worktree (including untracked files): ' + gitStatus)
}

async function oneArm(size, optIn, index) {
  const env = {
    ...process.env,
    OPTIMIZER_DEV_SINGLETON_AB: '1',
    OPTIMIZER_DEV_SINGLETON_AB_SIZE: String(size),
    OPTIMIZER_DEV_SINGLETON_SUBSTITUTION: optIn ? '1' : '0',
  }
  const start = performance.now()
  const command = [vitestPath, 'run',
    'src/domain/optimizerDevSingletonBoundedComparison.test.ts',
    '--reporter=verbose', '--maxWorkers=1']
  const child = spawn(process.execPath, command, {
    cwd: process.cwd(), env, stdio: ['ignore', 'pipe', 'pipe'],
    detached: process.platform !== 'win32',
  })
  let stdout = ''
  let stderr = ''
  let timedOut = false
  const reportLine = (stream, chunk) => {
    const value = String(chunk)
    if (stream === 'out') stdout += value
    else stderr += value
    // Preserve bounded logs in report, but never customer/recipe-level data.
    if ((stdout.length + stderr.length) > 2_000_000) {
      stdout = stdout.slice(-1_000_000)
      stderr = stderr.slice(-500_000)
    }
  }
  child.stdout.on('data', (chunk) => reportLine('out', chunk))
  child.stderr.on('data', (chunk) => reportLine('err', chunk))
  const timer = setTimeout(() => {
    timedOut = true
    try {
      if (process.platform !== 'win32') process.kill(-child.pid, 'SIGKILL')
      else child.kill('SIGKILL')
    } catch {
      child.kill('SIGKILL')
    }
  }, capSec * 1000)
  const { exitCode, signal, spawnError } = await new Promise((done) => {
    let spawnError = null
    child.on('error', (error) => { spawnError = String(error) })
    child.on('close', (exitCode, signal) => {
      done({ exitCode, signal, spawnError })
    })
  })
  clearTimeout(timer)
  const phases = stdout.split(/\r?\n/)
    .filter((entry) => entry.includes('[optimizer-singleton-ab-phase] {'))
    .flatMap((entry) => {
      try {
        return [JSON.parse(entry.slice(entry.indexOf('[optimizer-singleton-ab-phase] ') +
          '[optimizer-singleton-ab-phase] '.length))]
      } catch { return [] }
    })
  const lastPhase = phases.at(-1) ?? null
  const line = stdout.split(/\r?\n/).findLast((entry) =>
    entry.includes('[optimizer-singleton-ab] {'),
  )
  let measured = null
  if (line) {
    try {
      measured = JSON.parse(line.slice(line.indexOf('[optimizer-singleton-ab] ') +
        '[optimizer-singleton-ab] '.length))
    } catch {
      measured = null
    }
  }
  const outcome = timedOut ? 'hard-wall-timeout-not-infeasible'
    : exitCode === 0 && measured?.completed ? 'completed'
    : 'failed-or-unresolved'
  return {
    size, arm: optIn ? 'opt-in' : 'generic', sequence: index + 1,
    capSec, outcome, exitCode, signal, spawnError,
    processWallMs: Math.round(performance.now() - start),
    lastPhase,
    phases,
    measured,
    tail: {
      stdout: stdout.slice(-24_000),
      stderr: stderr.slice(-12_000),
    },
  }
}

const report = {
  description: 'same-source 72-proxy compatible-pair subsets, never the player request',
  refAnchor: requiredSha,
  checkoutSha,
  instrumentedSolverSourceVerified: true,
  gitStatus,
  buildTimingPatchRequired: true,
  startedAt: new Date().toISOString(),
  environment: {
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    capSec, sizes,
  },
  runs: [], comparisons: [],
}
await mkdir(resolve('artifacts'), { recursive: true })
for (const size of sizes) {
  for (const [index, optIn] of runOrder.entries()) {
    console.log(`cohort=${size} arm=${optIn ? 'opt-in' : 'generic'} repetition=${index + 1}`)
    const run = await oneArm(size, optIn, index)
    report.runs.push(run)
    // Persist after EACH arm, including hard timeout and failures.
    await writeFile(outputPath, JSON.stringify(report, null, 2) + '\n')
    console.log(`outcome=${run.outcome} machine-stage-ms=${run.measured?.machineStage?.solveMs ?? 'N/A'}`)
  }
  const results = report.runs.filter((run) => run.size === size)
  const comparison = summarizeCohort(size, results)
  report.comparisons.push(comparison)
  await writeFile(outputPath, JSON.stringify(report, null, 2) + '\n')
  console.log(JSON.stringify(comparison))
  if (!comparison.parityVerifiedForReturnedSolutions) {
    // Do not spend a second cohort's wall cap when the first cannot be
    // interpreted, but preserve every completed and failed arm in the report.
    report.stoppedAfterUnresolvedCohort = size
    break
  }
  if (comparison.timingInterpretation === 'too-fast-to-interpret') {
    // Correctness passed, but no directional timing evidence. Review before choosing a larger cohort.
    report.stoppedAfterTooFastCohort = size
    break
  }
}
report.finishedAt = new Date().toISOString()
await writeFile(outputPath, JSON.stringify(report, null, 2) + '\n')
console.log(`report=${outputPath}`)
// Failure/timeout is a result to preserve, never a fake exact proof.
if (report.comparisons.some((x) => !x.allFourCompleted || !x.parityVerifiedForReturnedSolutions)) {
  process.exitCode = 1
}
