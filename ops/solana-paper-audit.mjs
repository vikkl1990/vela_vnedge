// Independent, read-only reconciliation for the Solana Paper journal.
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { isAbsolute } from "node:path";

function checkEntry(row) {
  const lp = row.lp,
    proof = row.check?.holderProof;
  assert(
    lp && proof && row.buyers >= 2 && row.reason === null,
    "Missing admission evidence",
  );
  const issued = BigInt(lp.issued);
  assert(
    issued > 0n &&
      issued + 100n === BigInt(lp.counter) &&
      BigInt(lp.remaining) * 10n <= issued,
    "LP evidence",
  );
  assert(
    proof.indexSlot <= proof.slot &&
      proof.slot <= row.slot &&
      proof.at <= row.requested &&
      row.at - proof.at < 180000 &&
      proof.supply === row.supply &&
      proof.creator === row.creator &&
      proof.assetVault === row.assetVault &&
      proof.quoteVault === row.quoteVault &&
      /^[a-f0-9]{64}$/.test(proof.hash),
    "Stale or mismatched holder proof",
  );
  assert(
    row.check.sampleOwners >= 10 &&
      row.check.sampleOwners <= proof.accounts &&
      Number.isFinite(row.check.largestTenPct) &&
      row.check.largestTenPct <= 40 &&
      row.check.creatorInSample === false,
    "Holder screen",
  );
}

export function audit(file) {
  assert(
    isAbsolute(file),
    "Supply the absolute path to the Solana Paper database",
  );
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    db.exec("PRAGMA query_only=ON; BEGIN");
    const state = db
      .prepare("SELECT slot,state FROM paper_account WHERE id=1")
      .get();
    const paper = JSON.parse(state.state);
    assert.equal(
      state.slot,
      db.prepare("SELECT MAX(slot) AS slot FROM observations").get().slot,
    );
    const sample = db.prepare("SELECT payload FROM observations WHERE slot=?");
    function match(row, manual = false, exitTrigger = false) {
      const { batch } = JSON.parse(sample.get(row.slot).payload);
      const observed = batch.rows.find(
        (x) => x.id === row.id && x.mint === row.mint,
      );
      assert(
        observed &&
          row.slot === batch.slot &&
          (manual ? row.at >= batch.at : row.at === batch.at) &&
          (exitTrigger || !observed.reason),
        "Missing pool observation",
      );
      for (const k of Object.keys(observed)) {
        if (k === "at" && manual) continue;
        assert.deepEqual(row[k], observed[k], "Evidence mismatch " + k);
      }
    }
    const recent = db.prepare(
      "SELECT payload FROM observations WHERE slot<=? ORDER BY slot DESC LIMIT 256",
    );
    function verifyProof(row) {
      checkEntry(row);
      const signers = new Set();
      let owner = false;
      for (const item of recent.iterate(row.slot)) {
        const { batch, details } = JSON.parse(item.payload);
        if (batch.at <= row.at - 180000) break;
        for (const d of details) {
          if (
            d.pool !== row.id ||
            d.mint !== row.mint ||
            d.at > row.requested ||
            d.slot > row.slot ||
            d.at <= row.at - 180000
          )
            continue;
          if (d.flow === "buy" && d.signature && d.wallet)
            signers.add(d.wallet);
          if (d.holderProof?.hash === row.check.holderProof.hash) {
            assert.deepEqual(d.holderProof, row.check.holderProof);
            assert.equal(d.sampleOwners, row.check.sampleOwners);
            assert.equal(d.largestTenPct, row.check.largestTenPct);
            assert.equal(d.creatorInSample, row.check.creatorInSample);
            owner = true;
          }
        }
      }
      assert(owner && signers.size >= 2, "Missing journal evidence");
    }
    let cash = 100000000,
      held = null,
      fills = 0,
      closed = 0,
      net = 0;
    for (const record of db
      .prepare("SELECT slot,evidence FROM paper_receipts ORDER BY slot")
      .iterate()) {
      const { order, receipt: r, fill: f } = JSON.parse(record.evidence),
        prior = order.row;
      const manual = order.reason === "Manual exit";
      assert(
        r.slot === record.slot &&
          r.slot === f.slot &&
          r.sourceSlot === prior.slot &&
          r.slot > r.sourceSlot &&
          r.signal === prior.at &&
          r.signal >= paper.start &&
          r.at === f.at &&
          f.requested >= r.signal + 1500 &&
          f.requested <= r.at &&
          r.at - f.requested < 10000 &&
          r.reason === order.reason &&
          f.hash === r.hash &&
          /^[a-f0-9]{64}$/.test(r.hash),
        "Timing or receipt mismatch",
      );
      assert([prior, f].every((x) => x.mint === r.mint && x.id === r.id));
      match(f);
      match(prior, manual, r.side === "sell");
      const buy = r.side === "buy";
      assert(
        r.network === 3000 &&
          (buy
            ? !held
            : r.side === "sell" && held?.id === r.id && held.mint === r.mint),
      );
      const [x, y] = [BigInt(f.usd), BigInt(f.units)];
      const input = buy ? 10000000n : BigInt(r.qty),
        fee = (input * BigInt(f.fee) + 999999n) / 1000000n;
      const output =
        ((buy ? y : x) * (input - fee)) / ((buy ? x : y) + input - fee);
      assert(input > 0n && output > 0n && String(fee) === r.poolFee);
      if (buy) {
        verifyProof(prior);
        verifyProof(f);
        assert(
          !manual &&
            prior.pressure &&
            prior.gate === "Candidate" &&
            f.at - r.signal <= 30000 &&
            r.usdc === Number(input) &&
            String(output) === r.qty &&
            r.net === null &&
            cash >= 10006000,
        );
        cash -= r.usdc + r.network;
        held = {
          id: r.id,
          mint: r.mint,
          qty: output,
          pnl: -r.usdc - r.network,
        };
      } else {
        assert(
          output === BigInt(r.usdc) &&
            output > 3000n &&
            input <= held.qty &&
            input <= y / 100n,
        );
        held.qty -= input;
        held.pnl += r.usdc - r.network;
        cash += r.usdc - r.network;
        assert.equal(r.net, held.qty === 0n ? held.pnl : null);
        if (!held.qty) {
          net += held.pnl;
          held = null;
          closed++;
        }
      }
      fills++;
    }
    assert.equal(held?.id, paper.held?.id);
    assert.equal(held?.mint, paper.held?.mint);
    assert.equal(held?.qty.toString(), paper.held?.qty);
    assert.equal(net, paper.net);
    assert.equal(cash, paper.cash);
    assert.equal(closed, paper.closed);
    assert.equal(Math.min(fills, 80), paper.receipts.length);
    return {
      slot: state.slot,
      fills,
      closed,
      netUSDC: net / 1e6,
      cashUSDC: cash / 1e6,
      open: !!held,
      pending: !!paper.pending,
      result: fills ? "Receipts reconciled" : "Awaiting first Paper fill",
    };
  } finally {
    db.close();
  }
}
if (import.meta.main) console.log(JSON.stringify(audit(process.argv[2])));
