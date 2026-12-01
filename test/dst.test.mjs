import test from 'node:test';
import assert from 'node:assert/strict';
import { SUITES, runSeed, runSuite } from '../eval/dst.mjs';

const EXPECTED_SUITES = ['layout', 'background', 'prompt', 'pool', 'export', 'ocr', 'state'];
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

test('DST harness: exports all 7 deterministic simulation suites', () => {
  assert.deepEqual(SUITES, EXPECTED_SUITES);
});

for (const suite of EXPECTED_SUITES) {
  test(`DST [${suite}]: invariants hold across ${SLICE_SEEDS.length} deterministic seeds`, async () => {
    const res = await runSuite(suite, SLICE_SEEDS);
    assert.equal(res.failed, 0, formatSuiteFailure(res));
  });
}

test('DST harness: single-seed execution is 100% reproducible across repeated runs', async () => {
  for (const suite of EXPECTED_SUITES) {
    const a = await runSeed(suite, 1);
    const b = await runSeed(suite, 1);
    assert.deepEqual(a, b, `seed 1 for suite "${suite}" was not deterministic`);
  }
});

test('DST harness: multi-seed layout & state runs (Phase 4 CTM + LRU invariants) are 100% deterministic', async () => {
  const probeSeeds = [1, 7, 42];
  for (const suite of ['layout', 'state']) {
    const r1 = await runSuite(suite, probeSeeds);
    const r2 = await runSuite(suite, probeSeeds);
    assert.deepEqual(
      { suite: r1.suite, total: r1.total, passed: r1.passed, failed: r1.failed, failures: r1.failures },
      { suite: r2.suite, total: r2.total, passed: r2.passed, failed: r2.failed, failures: r2.failures },
      `multi-seed run for suite "${suite}" was not deterministic`
    );
    for (const f of r1.failures) {
      assert.equal(f.repro, `node eval/dst.mjs --seed ${f.seed} --only ${suite}`);
      assert.ok(f.violations.length >= 1, `failure on ${suite} seed ${f.seed} missing structured violations`);
    }
  }
});

test('DST harness: multi-seed Phase 5 runs (layout, background, prompt, pool) are 100% deterministic', async () => {
  const probeSeeds = [1, 7, 42];
  for (const suite of ['layout', 'background', 'prompt', 'pool']) {
    const r1 = await runSuite(suite, probeSeeds);
    const r2 = await runSuite(suite, probeSeeds);
    assert.deepEqual(
      { suite: r1.suite, total: r1.total, passed: r1.passed, failed: r1.failed, failures: r1.failures },
      { suite: r2.suite, total: r2.total, passed: r2.passed, failed: r2.failed, failures: r2.failures },
      `Phase 5 multi-seed run for suite "${suite}" was not deterministic`
    );
    for (const f of r1.failures) {
      assert.equal(f.repro, `node eval/dst.mjs --seed ${f.seed} --only ${suite}`);
      assert.ok(f.violations.length >= 1, `failure on ${suite} seed ${f.seed} missing structured violations`);
      for (const v of f.violations) {
        assert.ok(typeof v.invariant === 'string' && v.invariant.length > 0, `empty invariant on ${suite} seed ${f.seed}`);
        assert.ok(typeof v.message === 'string' && v.message.length > 0, `empty message on ${suite} seed ${f.seed}`);
      }
    }
  }
});

test('DST harness: multi-seed Phase 6 runs (layout, background, pool, export, ocr) are 100% deterministic with zero uncaught crashes', async () => {
  const probeSeeds = [1, 7, 42];
  for (const suite of ['layout', 'background', 'pool', 'export', 'ocr']) {
    const r1 = await runSuite(suite, probeSeeds);
    const r2 = await runSuite(suite, probeSeeds);
    assert.deepEqual(
      { suite: r1.suite, total: r1.total, passed: r1.passed, failed: r1.failed, failures: r1.failures },
      { suite: r2.suite, total: r2.total, passed: r2.passed, failed: r2.failed, failures: r2.failures },
      `Phase 6 multi-seed run for suite "${suite}" was not deterministic`
    );
    for (const f of r1.failures) {
      assert.equal(f.repro, `node eval/dst.mjs --seed ${f.seed} --only ${suite}`);
      assert.ok(f.violations.length >= 1, `failure on ${suite} seed ${f.seed} missing structured violations`);
      for (const v of f.violations) {
        assert.notEqual(v.invariant, 'no-throw', `uncaught harness error in ${suite} seed ${f.seed}: ${v.message}`);
        assert.ok(typeof v.invariant === 'string' && v.invariant.length > 0, `empty invariant on ${suite} seed ${f.seed}`);
        assert.ok(typeof v.message === 'string' && v.message.length > 0, `empty message on ${suite} seed ${f.seed}`);
      }
    }
  }
});

test('DST harness: multi-seed Phase 7 runs (state, prompt, pool, export) are 100% deterministic with zero uncaught crashes', async () => {
  const probeSeeds = [1, 7, 42];
  for (const suite of ['state', 'prompt', 'pool', 'export']) {
    const r1 = await runSuite(suite, probeSeeds);
    const r2 = await runSuite(suite, probeSeeds);
    assert.deepEqual(
      { suite: r1.suite, total: r1.total, passed: r1.passed, failed: r1.failed, failures: r1.failures },
      { suite: r2.suite, total: r2.total, passed: r2.passed, failed: r2.failed, failures: r2.failures },
      `Phase 7 multi-seed run for suite "${suite}" was not deterministic`
    );
    for (const f of r1.failures) {
      assert.equal(f.repro, `node eval/dst.mjs --seed ${f.seed} --only ${suite}`);
      assert.ok(f.violations.length >= 1, `failure on ${suite} seed ${f.seed} missing structured violations`);
      for (const v of f.violations) {
        assert.notEqual(v.invariant, 'no-throw', `uncaught harness error in ${suite} seed ${f.seed}: ${v.message}`);
        assert.ok(typeof v.invariant === 'string' && v.invariant.length > 0, `empty invariant on ${suite} seed ${f.seed}`);
        assert.ok(typeof v.message === 'string' && v.message.length > 0, `empty message on ${suite} seed ${f.seed}`);
      }
    }
  }
});

test('DST harness: multi-seed Phase 8 runs (layout, background, prompt, export) are 100% deterministic with zero uncaught crashes', async () => {
  const probeSeeds = [1, 7, 42];
  for (const suite of ['layout', 'background', 'prompt', 'export']) {
    const r1 = await runSuite(suite, probeSeeds);
    const r2 = await runSuite(suite, probeSeeds);
    assert.deepEqual(
      { suite: r1.suite, total: r1.total, passed: r1.passed, failed: r1.failed, failures: r1.failures },
      { suite: r2.suite, total: r2.total, passed: r2.passed, failed: r2.failed, failures: r2.failures },
      `Phase 8 multi-seed run for suite "${suite}" was not deterministic`
    );
    for (const f of r1.failures) {
      assert.equal(f.repro, `node eval/dst.mjs --seed ${f.seed} --only ${suite}`);
      assert.ok(f.violations.length >= 1, `failure on ${suite} seed ${f.seed} missing structured violations`);
      for (const v of f.violations) {
        assert.notEqual(v.invariant, 'no-throw', `uncaught harness error in ${suite} seed ${f.seed}: ${v.message}`);
        assert.ok(typeof v.invariant === 'string' && v.invariant.length > 0, `empty invariant on ${suite} seed ${f.seed}`);
        assert.ok(typeof v.message === 'string' && v.message.length > 0, `empty message on ${suite} seed ${f.seed}`);
      }
    }
  }
});
