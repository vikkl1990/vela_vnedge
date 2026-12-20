import { test } from "node:test";
import assert from "node:assert/strict";
import {
  admission,
  entryTests,
  fit,
  observed,
  closeCues,
} from "./eth-cell-calibration.mjs";
const min = 60000;
function candle(i, price = 100 + i) {
  const at = (i + 1) * min + 51;
  return {
    receivedAt: at,
    symbol: "ETHUSD",
    kind: "candle_closed",
    source: "execution-candles",
    payload: {
      receivedAt: at,
      symbol: "ETHUSD",
      tf: "1m",
      historical: false,
      bar: {
        time: i * min,
        open: price,
        close: price,
        high: price + 0.5,
        low: price - 0.5,
      },
    },
  };
}
const run = Array.from({ length: 40 }, (_, i) => candle(i));
test("indicator warmup and causal upper and lower bounds use only prior bars", () => {
  const b = observed(run)
    .get("1m")
    .get(40 * min);
  assert.equal(b.high, 138.5);
  assert.equal(b.low, 118.5);
  assert.ok(Math.abs(b.rsi - 100) < 1e-10);
  assert.ok(Math.abs(b.adx - 100) < 1e-10);
  assert.equal(b.atr > 1, true);
  const r = { side: "long", close: b.close, prior: {}, signalAt: b.at - 1 };
  assert.equal(entryTests(r, b).rsi, undefined);
  assert.equal(entryTests({ ...r, signalAt: b.at }, b).rsi, true);
  assert.equal(
    entryTests({ ...r, signalAt: b.at, side: "short" }, b).rsi,
    false,
  );
  assert.deepEqual(
    observed([...run, candle(40, 5)])
      .get("1m")
      .get(40 * min),
    b,
  );
});
test("gaps restart warmup and late duplicate corrections never replace observations", () => {
  const frame = observed([...run, candle(39, 1), candle(42)]).get("1m");
  assert.equal(frame.get(40 * min).price, 139);
  assert(!frame.has(43 * min));
  assert.throws(() => observed([...run, candle(2)]), /Receipt order/);
});
test("bar exits respect entry and original exit clocks and never loosen a stop", () => {
  const b = observed([...run, candle(40, 80)]).get("1m"),
    at = 40 * min + 100;
  const item = {
    cell: { signalAt: at, close: 40 * min },
    market: new Map(),
    p: {
      tf: "1m",
      side: "long",
      slOriginal: 130,
      entryPrice: 139,
      entryAt: at + 20,
      fills: [{}, { at: 42 * min, reason: "sl" }],
    },
  };
  assert.equal(closeCues(item, b).donchian.at, 41 * min + 51);
  assert.equal(closeCues(item, b).atrClose.at, 41 * min + 51);
  item.p.slOriginal = 138.9;
  assert.equal(closeCues(item, b).atrClose, undefined);
  item.p.fills[1].at = 41 * min + 51;
  assert.deepEqual(closeCues(item, b), {});
});
test("training cannot consume the holdout or count missing indicators as blocked winners", () => {
  const a = Array.from({ length: 30 }, (_, i) => ({
    group: "train",
    signalAt: i * min,
    actual: i % 2 ? 2 : -1,
    filters: { adx: i % 2 === 1 },
    tests: {},
  }));
  assert.deepEqual(fit(a), { entry: "adx", exit: "native" });
  assert.throws(() => fit([...a, { group: "test" }]), /Training/);
  assert.equal(
    admission([...a, { filters: {}, actual: 999 }], "adx").delta,
    15,
  );
  assert.equal(admission(a, "adx").winnersMissed, 0);
});
