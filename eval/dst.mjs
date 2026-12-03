#!/usr/bin/env node

import { pathToFileURL } from 'node:url';
import { availableParallelism } from 'node:os';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import {
  SUITES, RETAINED_SEEDS, createRng, runPart,
  compactPayload, mergeCoverage, recordCoverage, withCoverage,
} from './dst/shared.mjs';
import { runLayoutSeed } from './dst/layout.mjs';
import { runBackgroundSeed } from './dst/background.mjs';
import { runPromptSeed } from './dst/prompt.mjs';
import { runPoolSeed } from './dst/pool.mjs';
import { runExportSeed } from './dst/export.mjs';
import { runOcrSeed } from './dst/ocr.mjs';
import { runStateSeed } from './dst/state.mjs';
import { runCacheSeed } from './dst/cache.mjs';

export { SUITES, RETAINED_SEEDS, createRng, shrinkTrace } from './dst/shared.mjs';

const SUITE_RUNNERS = {
  layout: runLayoutSeed,
  background: runBackgroundSeed,
  prompt: runPromptSeed,
  pool: runPoolSeed,
  export: runExportSeed,
  ocr: runOcrSeed,
  state: runStateSeed,
  cache: runCacheSeed,
};

function buildSeedPlan(suite, startSeed, count, includeRetained = true) {
  const out = [];
  const seen = new Set();
  if (includeRetained && startSeed <= 1 && Array.isArray(RETAINED_SEEDS[suite])) {
    for (const s of RETAINED_SEEDS[suite]) {
      if (out.length >= count) break;
      if (!seen.has(s)) {
        seen.add(s);
        out.push(s);
      }
    }
  }
  let cur = startSeed;
  while (out.length < count) {
    if (!seen.has(cur)) {
      seen.add(cur);
      out.push(cur);
    }
    cur++;
  }
  return out;
}

export async function runSeed(suite, seed) {
  const fn = SUITE_RUNNERS[suite];
  if (!fn) throw new Error(`Unknown DST suite "${suite}". Valid suites: ${SUITES.join(', ')}`);
  const rng = createRng(suite, seed);
  const violations = [];
  const cov = {};
  await withCoverage(cov, async () => {
    recordCoverage(`suite.${suite}`);
    await runPart(violations, () => fn(seed, rng, violations));
  });
  if (violations.length === 0) {
    return { suite, seed, ok: true, violations: [], coverage: cov };
  }
  const primary = violations[0];
  return {
    suite,
    seed,
    ok: false,
    invariant: primary.invariant,
    message: primary.message,
    repro: `node eval/dst.mjs --seed ${seed} --only ${suite}`,
    payload: primary.payload,
    coverage: cov,
    violations: violations.map((v) => ({
      ...v,
      repro: `node eval/dst.mjs --seed ${seed} --only ${suite}`,
    })),
  };
}

export async function runSuite(suite, seedList, { failFast = false } = {}) {
  const t0 = performance.now();
  const failures = [];
  const coverage = {};
  let passed = 0;
  let ran = 0;
  for (const seed of seedList) {
    const res = await runSeed(suite, seed);
    ran++;
    mergeCoverage(coverage, res.coverage);
    if (res.ok) {
      passed++;
    } else {
      failures.push(res);
      if (failFast) break;
    }
  }
  return {
    suite,
    total: ran,
    passed,
    failed: failures.length,
    durationMs: +(performance.now() - t0).toFixed(1),
    coverage,
    failures,
  };
}

function makeSuiteAccumulator(suite) {
  return {
    suite,
    total: 0,
    passed: 0,
    failed: 0,
    durationMs: 0,
    coverage: {},
    failures: [],
  };
}

async function runWithWorkers({
  targetSuites,
  startSeed,
  maxSeedsPerSuite,
  durationMs,
  failFast,
  workerCount,
}) {
  const suitesAcc = Object.fromEntries(targetSuites.map((s) => [s, makeSuiteAccumulator(s)]));
  const deadline = durationMs !== null ? performance.now() + durationMs : null;
  const perSuitePlans = Number.isFinite(maxSeedsPerSuite)
    ? Object.fromEntries(targetSuites.map((s) => [s, buildSeedPlan(s, startSeed, maxSeedsPerSuite, startSeed <= 1)]))
    : null;
  const perSuiteIdx = Object.fromEntries(targetSuites.map((s) => [s, 0]));
  let curSeed = startSeed;
  let curSuiteIdx = 0;
  let halted = false;
  let workerErr = null;

  const nextTask = () => {
    if (halted) return null;
    if (deadline !== null && performance.now() >= deadline) return null;
    if (perSuitePlans) {
      for (let tries = 0; tries < targetSuites.length; tries++) {
        const s = targetSuites[curSuiteIdx];
        curSuiteIdx = (curSuiteIdx + 1) % targetSuites.length;
        const plan = perSuitePlans[s];
        if (perSuiteIdx[s] < plan.length) {
          return { suite: s, seed: plan[perSuiteIdx[s]++] };
        }
      }
      return null;
    }
    const task = { suite: targetSuites[curSuiteIdx], seed: curSeed };
    curSuiteIdx++;
    if (curSuiteIdx >= targetSuites.length) {
      curSuiteIdx = 0;
      curSeed++;
    }
    return task;
  };

  const scriptUrl = new URL(import.meta.url);
  const workers = [];
  let activeWorkers = workerCount;
  let resolved = false;

  await new Promise((resolve, reject) => {
    const finishOk = () => {
      if (resolved) return;
      resolved = true;
      resolve();
    };
    const finishErr = (err) => {
      if (resolved) return;
      resolved = true;
      reject(err);
    };

    const dispatch = (w) => {
      const task = nextTask();
      if (task) {
        w.postMessage({ type: 'run', suite: task.suite, seed: task.seed });
      } else {
        w.postMessage({ type: 'stop' });
      }
    };

    for (let i = 0; i < workerCount; i++) {
      const w = new Worker(scriptUrl, { workerData: { dstWorker: true } });
      workers.push(w);

      w.on('message', (msg) => {
        if (resolved || !msg || msg.type !== 'result') return;
        const { res, elapsedMs } = msg;
        const acc = suitesAcc[res.suite];
        if (acc) {
          acc.total++;
          acc.durationMs += elapsedMs || 0;
          mergeCoverage(acc.coverage, res.coverage);
          if (res.ok) {
            acc.passed++;
          } else {
            acc.failed++;
            acc.failures.push(res);
            if (failFast) {
              halted = true;
              finishOk();
              return;
            }
          }
        }
        dispatch(w);
      });

      w.on('error', (err) => {
        if (!halted && !workerErr) {
          workerErr = err;
          finishErr(err);
        }
      });

      w.on('exit', (code) => {
        activeWorkers--;
        if (!halted && !resolved && code !== 0) {
          finishErr(new Error(`DST worker exited unexpectedly with code ${code}`));
          return;
        }
        if (activeWorkers <= 0) {
          finishOk();
        }
      });

      dispatch(w);
    }
  }).finally(async () => {
    await Promise.allSettled(workers.map((w) => w.terminate()));
  });

  for (const s of targetSuites) {
    suitesAcc[s].durationMs = +suitesAcc[s].durationMs.toFixed(1);
    suitesAcc[s].failures.sort((a, b) => a.seed - b.seed);
  }
  return suitesAcc;
}

export async function runAll({
  seeds = 100,
  seedsSpecified = false,
  seed = null,
  only = null,
  startSeed = 1,
  duration = null,
  failFast = false,
  workers = 1,
} = {}) {
  const targetSuites = only ? [only] : SUITES;
  for (const s of targetSuites) {
    if (!SUITE_RUNNERS[s]) {
      throw new Error(`Unknown suite "${s}". Valid suites: ${SUITES.join(', ')}`);
    }
  }

  const isSingle = seed !== null && seed !== undefined;
  const isDuration = !isSingle && typeof duration === 'number' && Number.isFinite(duration) && duration > 0;
  const effStartSeed = isSingle ? seed : Math.max(0, Math.floor(Number(startSeed) || 0));
  const maxSeedsPerSuite = isSingle
    ? 1
    : (isDuration && !seedsSpecified ? Infinity : Math.max(1, Math.floor(Number(seeds) || 100)));
  const durationMs = isDuration ? duration * 1000 : null;
  const reqWorkers = Math.max(1, Math.floor(Number(workers) || 1));
  const maxTasks = Number.isFinite(maxSeedsPerSuite) ? targetSuites.length * maxSeedsPerSuite : Infinity;
  const effWorkers = isSingle ? 1 : Math.min(reqWorkers, maxTasks);

  const t0 = performance.now();
  let suitesOut;

  if (effWorkers > 1) {
    suitesOut = await runWithWorkers({
      targetSuites,
      startSeed: effStartSeed,
      maxSeedsPerSuite,
      durationMs,
      failFast,
      workerCount: effWorkers,
    });
  } else if (isDuration || failFast) {
    suitesOut = Object.fromEntries(targetSuites.map((s) => [s, makeSuiteAccumulator(s)]));
    const deadline = durationMs !== null ? t0 + durationMs : null;
    const plans = Number.isFinite(maxSeedsPerSuite)
      ? Object.fromEntries(targetSuites.map((s) => [s, buildSeedPlan(s, effStartSeed, maxSeedsPerSuite, effStartSeed <= 1)]))
      : null;
    let stepIdx = 0;
    let curSeed = effStartSeed;
    let stop = false;
    while (!stop) {
      if (plans && stepIdx >= maxSeedsPerSuite) break;
      for (const s of targetSuites) {
        if (deadline !== null && performance.now() >= deadline) { stop = true; break; }
        const seedToRun = plans ? plans[s][stepIdx] : curSeed;
        const st0 = performance.now();
        const res = await runSeed(s, seedToRun);
        const acc = suitesOut[s];
        acc.total++;
        acc.durationMs += performance.now() - st0;
        mergeCoverage(acc.coverage, res.coverage);
        if (res.ok) {
          acc.passed++;
        } else {
          acc.failed++;
          acc.failures.push(res);
          if (failFast) { stop = true; break; }
        }
      }
      stepIdx++;
      curSeed++;
    }
    for (const s of targetSuites) {
      suitesOut[s].durationMs = +suitesOut[s].durationMs.toFixed(1);
    }
  } else {
    suitesOut = {};
    for (const s of targetSuites) {
      const seedList = isSingle
        ? [seed]
        : buildSeedPlan(s, effStartSeed, maxSeedsPerSuite, effStartSeed <= 1);
      suitesOut[s] = await runSuite(s, seedList);
    }
  }

  const allFailures = [];
  const totalCoverage = {};
  let totalRuns = 0;
  let totalPassed = 0;
  for (const s of targetSuites) {
    const res = suitesOut[s];
    totalRuns += res.total;
    totalPassed += res.passed;
    mergeCoverage(totalCoverage, res.coverage);
    for (const f of res.failures) allFailures.push(f);
  }

  const invariantSummary = {};
  for (const f of allFailures) {
    for (const v of f.violations) {
      const key = `${f.suite}:${v.invariant}`;
      if (!invariantSummary[key]) {
        invariantSummary[key] = {
          suite: f.suite,
          invariant: v.invariant,
          count: 0,
          firstSeed: f.seed,
          repro: f.repro,
          sampleMessage: v.message,
        };
      }
      invariantSummary[key].count++;
    }
  }

  const totalDurationMs = +(performance.now() - t0).toFixed(1);
  const seedsPerSec = +(totalRuns / Math.max(0.001, totalDurationMs / 1000)).toFixed(1);
  const maxRanPerSuite = targetSuites.reduce((m, s) => Math.max(m, suitesOut[s]?.total || 0), 0);

  return {
    mode: isSingle ? 'single' : (isDuration ? 'duration' : 'multi'),
    seedsPerSuite: Number.isFinite(maxSeedsPerSuite) && !failFast ? maxSeedsPerSuite : maxRanPerSuite,
    startSeed: effStartSeed,
    workers: effWorkers,
    failFast: Boolean(failFast),
    durationLimitSec: isDuration ? duration : null,
    durationMs: totalDurationMs,
    seedsPerSec,
    coverage: totalCoverage,
    suites: suitesOut,
    summary: {
      totalRuns,
      passed: totalPassed,
      failed: allFailures.length,
      invariantsViolated: Object.values(invariantSummary),
      failingSeeds: allFailures.map((f) => ({
        suite: f.suite,
        seed: f.seed,
        invariants: f.violations.map((v) => v.invariant),
        repro: f.repro,
      })),
    },
  };
}

function parseArgs(argv) {
  const opts = {
    seeds: 100,
    seedsSpecified: false,
    seed: null,
    startSeed: 1,
    only: null,
    duration: null,
    failFast: false,
    workers: 1,
    json: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--seeds') {
      const val = Number(argv[++i]);
      if (!Number.isInteger(val) || val < 1) throw new Error('--seeds must be a positive integer');
      opts.seeds = val;
      opts.seedsSpecified = true;
    } else if (arg === '--seed') {
      const val = Number(argv[++i]);
      if (!Number.isInteger(val) || val < 0) throw new Error('--seed must be a non-negative integer');
      opts.seed = val;
    } else if (arg === '--start-seed') {
      const val = Number(argv[++i]);
      if (!Number.isInteger(val) || val < 0) throw new Error('--start-seed must be a non-negative integer');
      opts.startSeed = val;
    } else if (arg === '--duration') {
      const val = Number(argv[++i]);
      if (!Number.isFinite(val) || val <= 0) throw new Error('--duration must be a positive number of seconds');
      opts.duration = val;
    } else if (arg === '--until-fail' || arg === '--fail-fast') {
      opts.failFast = true;
    } else if (arg === '--workers') {
      const raw = argv[++i];
      if (raw === 'auto') {
        opts.workers = Math.max(1, availableParallelism());
      } else {
        const val = Number(raw);
        if (!Number.isInteger(val) || val < 1) throw new Error('--workers must be a positive integer or "auto"');
        opts.workers = val;
      }
    } else if (arg === '--only') {
      opts.only = argv[++i];
      if (!opts.only || !SUITE_RUNNERS[opts.only]) {
        throw new Error(`--only must be one of: ${SUITES.join(', ')}`);
      }
    } else if (arg === '--json') {
      opts.json = true;
    } else if (arg === '--help' || arg === '-h') {
      console.log('Usage: node eval/dst.mjs [--seeds <N>] [--seed <S>] [--start-seed <S>] [--duration <sec>] [--until-fail|--fail-fast] [--workers <N|auto>] [--only <suite>] [--json]');
      console.log(`Suites: ${SUITES.join(', ')}`);
      process.exit(0);
    } else {
      throw new Error(`Unknown flag: ${arg}`);
    }
  }
  return opts;
}

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`Error: ${err.message}`);
    process.exit(2);
  }

  const report = await runAll(opts);

  if (opts.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    const modeDesc = report.mode === 'single'
      ? `seed ${opts.seed}`
      : report.mode === 'duration'
        ? `hunt ${report.durationLimitSec}s, start=${report.startSeed}`
        : `${report.seedsPerSuite} seeds/suite, start=${report.startSeed}`;
    const workerDesc = report.workers > 1 ? `, workers=${report.workers}` : '';
    const ffDesc = report.failFast ? ', fail-fast' : '';
    console.log(`DST Report (${modeDesc}${workerDesc}${ffDesc}, ${report.durationMs}ms, ${report.seedsPerSec} runs/s)`);
    console.log('─'.repeat(76));
    for (const [name, st] of Object.entries(report.suites)) {
      const badge = st.failed === 0 ? 'PASS' : 'FAIL';
      console.log(`  [${badge}] ${name.padEnd(11)} ${String(st.passed).padStart(4)}/${String(st.total).padEnd(4)} passed  (${st.durationMs}ms)`);
      if (st.failed > 0) {
        const byInv = new Map();
        for (const f of st.failures) {
          for (const v of f.violations) {
            if (!byInv.has(v.invariant)) byInv.set(v.invariant, []);
            byInv.get(v.invariant).push({ seed: f.seed, repro: f.repro, ...v });
          }
        }
        for (const [inv, list] of byInv) {
          const first = list[0];
          console.log(`         invariant : ${inv} (${list.length} seed${list.length === 1 ? '' : 's'})`);
          console.log(`         message   : ${first.message}`);
          console.log(`         repro     : ${first.repro}`);
          if (first.payload?.minimalTrace) {
            console.log(`         minimal   : ${JSON.stringify(first.payload.minimalTrace)}`);
          } else if (first.payload !== null && first.payload !== undefined) {
            console.log(`         payload   : ${compactPayload(first.payload)}`);
          }
          if (list.length > 1) {
            const sampleSeeds = list.slice(0, 8).map((x) => x.seed).join(', ');
            console.log(`         seeds     : ${sampleSeeds}${list.length > 8 ? `, ... (+${list.length - 8} more)` : ''}`);
          }
        }
      }
    }
    console.log('─'.repeat(76));
    const covCount = Object.keys(report.coverage || {}).length;
    console.log(`Total: ${report.summary.passed}/${report.summary.totalRuns} passed, ${report.summary.failed} failed (${report.seedsPerSec} runs/s, ${covCount} coverage tags)`);
  }

  process.exitCode = report.summary.failed === 0 ? 0 : 1;
}

function runWorkerLoop() {
  parentPort.on('message', async (msg) => {
    if (!msg || msg.type === 'stop') {
      parentPort.close();
      return;
    }
    if (msg.type === 'run') {
      const t0 = performance.now();
      const res = await runSeed(msg.suite, msg.seed);
      parentPort.postMessage({
        type: 'result',
        res,
        elapsedMs: +(performance.now() - t0).toFixed(2),
      });
    }
  });
}

if (!isMainThread && workerData?.dstWorker) {
  runWorkerLoop();
} else {
  const isEntrypoint = isMainThread && process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
  if (isEntrypoint) {
    main();
  }
}
