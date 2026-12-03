import test from 'node:test';
import assert from 'node:assert/strict';
import { assessRetreat, type RetreatPair } from './retreatEvidence.ts';
const T = 1800000000000;
function controls(): RetreatPair[] {
  return Array.from({ length: 100 }, (_, i) => ({
    id: i + 1,
    entryAt: T + Math.floor(i / 5) * 86400000,
    exitAt: T + Math.floor(i / 5) * 86400000 + 600000,
    actual: i % 4 === 0 ? -1 : 0.2,
    candidate: i % 4 === 0 ? 0.1 : 0.2,
    stress: i % 4 === 0 ? 0.08 : 0.2,
    risk: 1,
    triggered: i % 4 === 0,
    sl: i % 4 === 0,
  }));
}
test('retreat review is a conservative research screen with no execution capability', () => {
  const xs = controls(),
    before = JSON.stringify(xs),
    r = assessRetreat(xs, 100, true);
  assert.equal(r.reviewReady, true);
  assert.deepEqual(r.blockers, []);
  assert.equal(r.paperAction, 'keep-current');
  assert.equal(r.stopsBefore, 25);
  assert.equal(r.stopsAfter, 0);
  assert.equal(r.winnersCut, 0);
  assert.equal(JSON.stringify(xs), before);
});
test('discovery, missing controls, sparse triggers, one-day fleets and truncated reports cannot pass', () => {
  const xs = controls();
  for (const r of [
    assessRetreat(xs, 100, false),
    assessRetreat(xs, 150, true),
    assessRetreat(xs.slice(0, 10), 10, true),
    assessRetreat(
      xs.map((x) => ({ ...x, entryAt: T })),
      100,
      true,
    ),
    assessRetreat(xs, 100, true, true),
  ])
    assert.equal(r.reviewReady, false);
});
test('fewer SLs do not qualify when stress loses money or eventual winners are cut', () => {
  const xs = controls();
  const harmed = xs.map((x) => ({ ...x, candidate: x.actual > 0 ? 0.1 : x.candidate }));
  assert.ok(assessRetreat(harmed, 100, true).blockers.includes('Candidate cuts eventual winners'));
  const stressed = xs.map((x) => ({ ...x, stress: x.actual > 0 ? 0.2 : -2 }));
  assert.equal(assessRetreat(stressed, 100, true).reviewReady, false);
});
test('a regime reversal or one exceptional entry day cannot be hidden by aggregate profits', () => {
  const xs = controls().map((x, i) => ({ ...x, stress: x.triggered ? (i < 50 ? 5 : -1.1) : x.stress }));
  assert.equal(assessRetreat(xs, 100, true).reviewReady, false);
  const concentrated = controls().map((x, i) => ({
    ...x,
    stress: x.triggered ? (i < 5 ? 50 : -1.01) : x.stress,
  }));
  assert.ok(assessRetreat(concentrated, 100, true).blockers.includes('Improvement depends on one entry day'));
});
test('duplicate, malformed and inconsistent controls cannot pass the review', () => {
  const xs = controls();
  for (const input of [
    [...xs, xs[0]],
    xs.map((x, i) => (i ? x : { ...x, risk: 0 })),
    xs.map((x, i) => (i ? x : { ...x, stress: NaN })),
  ])
    assert.equal(assessRetreat(input, input.length, true).reviewReady, false);
  assert.equal(assessRetreat(xs, 99, true).reviewReady, false);
});
