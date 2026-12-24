import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { journal } from "../server/src/desks/solanaService.ts";
import { audit } from "./solana-paper-audit.mjs";
test("audit a pending ledger, real writer round trip, and altered fill evidence", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "spot-audit-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "solana-paper-v1.db");
  const store = journal(dir, () => 1000);
  const proof = {
    source: "moltnode.ag",
    supply: "20000000000",
    creator: "dev",
    assetVault: "asset",
    quoteVault: "usd",
    indexSlot: 1,
    slot: 1,
    at: 5000,
    accounts: 20,
    hash: "b".repeat(64),
  };
  const checks = ["one", "two"].map((wallet) => ({
    at: 5100,
    slot: 1,
    pool: "pool",
    mint: "mint",
    sampleOwners: 18,
    largestTenPct: 13,
    creatorInSample: false,
    signature: wallet,
    wallet,
    flow: "buy",
    holderProof: proof,
  }));
  function sample(slot) {
    const at = slot * 5000;
    const row = {
      id: "pool",
      name: "sample",
      slot,
      at,
      requested: at - 100,
      mint: "mint",
      creator: "dev",
      assetVault: "asset",
      quoteVault: "usd",
      supply: proof.supply,
      decimals: 6,
      units: String(10000000000 - slot * 100000),
      usd: String((slot < 4 ? 5000 : 6000) * 1000000 + slot * 2000000),
      fee: 2500,
      lpBurn: 100,
      lp: { mint: "lp", counter: "10100", issued: "10000", remaining: "0" },
      reason: null,
      hash: "a".repeat(64),
    };
    store.append({
      batch: { slot, at, excluded: [], discovered: 1, rows: [row] },
      details: slot === 2 ? checks : [],
    });
  }
  sample(1);
  sample(2);
  assert.equal(audit(file).result, "Awaiting first Paper fill");
  sample(3);
  assert.equal(audit(file).open, true);
  sample(4);
  sample(5);
  store.close();
  const result = audit(file);
  assert.equal(result.closed, 1);
  assert(result.netUSDC > 0);
  const db = new DatabaseSync(file);
  db.exec(
    "UPDATE paper_receipts SET evidence=json_set(evidence,'$.receipt.usdc',1) WHERE slot=5",
  );
  db.close();
  assert.throws(() => audit(file));
});
