// Offline, paired comparison of recorded closes. An enforced refusal has no observed outcome.
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

function results(rows) {
  let gains = 0,
    losses = 0,
    wins = 0;
  for (const { net } of rows) {
    if (!Number.isFinite(net)) throw Error("Invalid receipt");
    if (net > 0) {
      gains += net;
      wins++;
    } else losses -= net;
  }
  return {
    closed: rows.length,
    wins,
    winPct: rows.length ? (100 * wins) / rows.length : null,
    profitFactor: losses ? gains / losses : null,
    netUSD: gains - losses,
  };
}

export function compareEntries({ signals, fills }) {
  const observed = new Map();
  let enforced = 0;
  for (const { id, status, entryReview } of signals) {
    if (entryReview?.policy === "enforce" && entryReview.reason) enforced++;
    if (status === "Filled" && entryReview?.policy === "observe")
      observed.set(id, entryReview.reason);
  }
  const closed = fills.filter((f) => f.net !== null);
  const paired = closed.filter((f) => observed.has(f.id));
  const kept = paired.filter((f) => observed.get(f.id) === null);
  const skipped = paired.filter((f) => observed.get(f.id) !== null);
  return {
    outsideObservation: closed.length - paired.length,
    pendingOutcome: observed.size - paired.length,
    enforcedRefusals: enforced,
    observed: results(paired),
    wouldKeep: results(kept),
    wouldSkip: results(skipped),
  };
}

if (
  process.argv[1] &&
  pathToFileURL(process.argv[1]).href === import.meta.url
) {
  const book = JSON.parse(readFileSync(process.argv[2], "utf8"));
  console.log(JSON.stringify(compareEntries(book), null, 2));
}
