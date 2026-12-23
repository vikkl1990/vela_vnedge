import { test } from "node:test";
import assert from "node:assert/strict";
import { PaperBook } from "../meme/book.ts";
import { compare } from "./meme-exit-study.mjs";
import { regime, regimeTests } from "./meme-regime.mjs";
function fixture(side) {
  const symbol = "TESTUSD",
    sign = side === "long" ? 1 : -1;
  const asset = {
    id: 3,
    symbol,
    tick: 0.001,
    cv: 1,
    fee: 0.0005,
    maintenance: 0.025,
    active: true,
    maxLev: 20,
  };
  const at = 1800000000000,
    book = new PaperBook(":memory:", at - 1);
  const s = {
    at,
    reading: {
      symbol,
      tf: "1m",
      at,
      score: 60,
      price: 1,
      risk: 20,
      spread: 10,
    },
    trigger: { scanner: "Momentum", side, stop: 1 - sign * 0.02 },
  };
  const depth = (i, level) => {
    const requested = at + 1000 + i * 1500;
    const askSide = i === 0 ? side === "long" : side === "short";
    const bid = 1 + sign * level - (askSide ? 0.001 : 0);
    return {
      requested,
      received: requested + 100,
      exchange: requested + 50,
      symbol,
      bids: [{ price: bid, size: 500 }],
      asks: [{ price: bid + 0.001, size: 500 }],
    };
  };
  book.signal(asset, s.reading, s.trigger, at);
  const [opening, ...path] = [0, 0.008, 0.002, 0.001, -0.021, -0.022].map(
    (m, i) => depth(i, m),
  );
  for (const d of [opening, ...path]) book.depth(d, d.received, asset);
  const [f, x] = book.db
    .prepare("SELECT data,depth FROM receipts ORDER BY rowid")
    .all()
    .map((r) => ({ ...JSON.parse(r.data), ...JSON.parse(r.depth) }));
  book.db.close();
  assert.equal(x.reason, "Stop");
  return { s, f, x, path };
}
for (const side of ["long", "short"])
  test(
    "observed " + side + " retracement waits for a subsequent fill, with costs",
    () => {
      const { s, f, x, path } = fixture(side),
        r = compare(s, f, x, path);
      assert.equal(r.status, "matched");
      assert.equal(r.trigger, path[1].received);
      assert.equal(r.exitMs, path[2].received);
      assert.equal(r.fee, 0);
      assert.ok(Math.abs(r.net - (0.001 * f.qty - f.fee)) < 1e-9);
      assert.ok(x.net < 0);
      const thin = structuredClone(path);
      thin[0][side === "long" ? "bids" : "asks"][0].size = 1;
      assert.equal(compare(s, f, x, thin).net, x.net);
      const late = structuredClone(path);
      late[2].requested = late[1].received + 400;
      late[2].exchange = late[2].requested + 250;
      assert.equal(compare(s, f, x, late).exitMs, path[3].received);
      assert.equal(compare(s, f, x, path.slice(-2)).status, "matched");
      const delayed = structuredClone(path.slice(-2));
      for (const d of delayed)
        for (const k of ["received", "requested", "exchange"]) d[k] += 100;
      const shifted = structuredClone(x);
      for (const k of ["time", "exchange", "ready"]) shifted[k] += 100;
      shifted.position.intent.time += 100;
      assert.deepEqual(compare(s, f, shifted, delayed), {
        status: "depth gap",
        maxGapMs: 6100,
      });
      assert.equal(compare(s, f, x, path.slice(-1)).status, "exit mismatch");
      assert.equal(compare(s, f, x, path.slice(0, -1)).status, "exit mismatch");
      assert.equal(
        compare(s, f, { ...x, fee: 1 }, path).status,
        "exit mismatch",
      );
      assert.equal(compare(s, f, x, []).status, "missing");
    },
  );
test("trend diagnostics require history and reject volatility shocks", () => {
  const flat = Array(24).fill(1);
  assert.equal(regime(flat), null);
  assert.equal(regime(flat.slice(1)), null);
  const prices = flat.map((_, i) => 100 + 0.01 * (i % 2));
  assert.deepEqual(regimeTests("Momentum", prices), [false, true, false]);
  assert.deepEqual(regimeTests("Band reclaim", prices), [true, true, true]);
  prices[23] = 150;
  assert.equal(regime(prices).alert, true);
});
