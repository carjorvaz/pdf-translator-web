import test from 'node:test';
import assert from 'node:assert/strict';
import { SUITES, RETAINED_SEEDS, runSeed, runSuite, shrinkTrace } from '../eval/dst.mjs';

const EXPECTED_SUITES = ['layout', 'background', 'prompt', 'pool', 'export', 'ocr', 'state', 'cache'];
const SLICE_SEEDS = Array.from({ length: 25 }, (_, i) => i + 1);

function formatSuiteFailure(res) {
  const byInv = new Map();
  for (const f of res.failures) {
    for (const v of f.violations) {
      if (!byInv.has(v.invariant)) byInv.set(v.invariant, []);
      byInv.get(v.invariant).push({ seed: f.seed, repro: f.repro, message: v.message });
    }
  }
  const lines = [
    `DST suite "${res.suite}" failed ${res.failed}/${res.total} seeds (${res.durationMs}ms):`,
  ];
  for (const [inv, list] of byInv) {
    const first = list[0];
    lines.push(`  - ${inv} (${list.length} seed${list.length === 1 ? '' : 's'}): ${first.message}`);
    lines.push(`    repro: ${first.repro}`);
  }
  return lines.join('\n');
}

const REQUIRED_COVERAGE = Object.freeze({
  background: ['bg.layout-bilinear-1to1-fastpath', 'bg.layout-bilinear-prime-dims', 'bg.scratch-retention-trim'],
  ocr: ['ocr.sha256-single-bit-tamper-mismatch', 'ocr.heron-tampered-cache-evict-model', 'ocr.reject-stale-main-heron-cache', 'ocr.reject-stale-main-translate-cache'],
  state: ['state.unified-app-lifecycle', 'state.unified-export-cancel', 'state.orchestration-async-interleaving', 'state.geometry-vertical-columns'],
});

test('DST harness: exports all 8 deterministic simulation suites and RETAINED_SEEDS registry', () => {
  assert.deepEqual(SUITES, EXPECTED_SUITES);
  for (const suite of EXPECTED_SUITES) {
    assert.ok(Array.isArray(RETAINED_SEEDS[suite]) && RETAINED_SEEDS[suite].length >= 1, `missing RETAINED_SEEDS for "${suite}"`);
  }
  assert.ok(RETAINED_SEEDS.background.includes(2), 'RETAINED_SEEDS.background must retain seed 2');
  assert.ok(RETAINED_SEEDS.background.includes(369), 'RETAINED_SEEDS.background must retain seed 369');
});

for (const suite of EXPECTED_SUITES) {
  test(`DST [${suite}]: invariants hold across ${SLICE_SEEDS.length} deterministic seeds`, async () => {
    const res = await runSuite(suite, SLICE_SEEDS);
    assert.equal(res.failed, 0, formatSuiteFailure(res));
    assert.ok(res.coverage && Object.keys(res.coverage).length >= 1, `suite "${suite}" emitted empty coverage telemetry`);
    for (const tag of REQUIRED_COVERAGE[suite] || []) {
      assert.ok((res.coverage[tag] || 0) >= 1, `suite "${suite}" missed required coverage tag "${tag}"`);
    }
  });
}

test('DST harness: RETAINED_SEEDS pass across all 8 suites', async () => {
  for (const suite of EXPECTED_SUITES) {
    const res = await runSuite(suite, RETAINED_SEEDS[suite]);
    assert.equal(res.failed, 0, formatSuiteFailure(res));
  }
});

test('DST harness: single-seed and multi-seed execution across all 8 suites is 100% deterministic', async () => {
  const probeSeeds = [1, 7, 42];
  for (const suite of EXPECTED_SUITES) {
    const s1 = await runSeed(suite, 1);
    const s2 = await runSeed(suite, 1);
    assert.deepEqual(s1, s2, `seed 1 for suite "${suite}" was not deterministic`);

    const r1 = await runSuite(suite, probeSeeds);
    const r2 = await runSuite(suite, probeSeeds);
    assert.deepEqual(
      { suite: r1.suite, total: r1.total, passed: r1.passed, failed: r1.failed, coverage: r1.coverage, failures: r1.failures },
      { suite: r2.suite, total: r2.total, passed: r2.passed, failed: r2.failed, coverage: r2.coverage, failures: r2.failures },
      `multi-seed run for suite "${suite}" was not deterministic`
    );
  }
});

test('DST harness: shrinkTrace minimizes a 40-step failing trace down to its 2-step root cause', async () => {
  const steps = Array.from({ length: 40 }, (_, i) => ({ idx: i, op: i === 11 ? 'ARM' : (i === 29 ? 'TRIGGER' : 'NOOP') }));
  const runSteps = (cand) => {
    let armed = false;
    for (const s of cand) {
      if (s.op === 'ARM') armed = true;
      else if (s.op === 'TRIGGER' && armed) {
        return { failed: true, violation: { invariant: 'synthetic.boom', message: 'triggered after arm' } };
      }
    }
    return { failed: false };
  };
  const out = await shrinkTrace(steps, runSteps, { maxAttempts: 200 });
  assert.equal(out.shrunk, true);
  assert.equal(out.originalLength, 40);
  assert.equal(out.minimalLength, 2);
  assert.deepEqual(out.steps.map((s) => s.op), ['ARM', 'TRIGGER']);
  assert.equal(out.violation?.invariant, 'synthetic.boom');
});
