import { parentPort, workerData } from 'node:worker_threads';
import { FiveMinuteArchive } from './collector.ts';
import { CandleArchiveStore, archiveQuiet, backfillWindow, type ArchivedBar } from './store.ts';
const port = parentPort!;
const store = new CandleArchiveStore(workerData.file);
const collector = new FiveMinuteArchive();
let busy = true,
  loadAt = 0,
  scope: string[] = [],
  index = 0,
  fetching = false,
  stopped = false,
  lastError: string | null = null;
let accepted = 0,
  rejected = 0,
  corrected = 0,
  requests = 0;
const controller = new AbortController();
let summary = store.status(),
  summaryAt = Date.now();
const status = () => {
  if (Date.now() - summaryAt >= 60000) {
    summary = store.status();
    summaryAt = Date.now();
  }
  return {
    ...summary,
    accepted,
    rejected,
    corrected,
    runtimeCollection: { ...collector.stats },
    requests,
    lastError,
    scope: scope.length,
    limits: { days: 365, rows: 2000000, bytes: 1073741824 },
    researchOnly: true,
  };
};
port.on('message', (m) => {
  if (m.type === 'stop') {
    stopped = true;
    controller.abort();
    clearInterval(timer);
    store.close();
    port.postMessage({ stopped: true });
    port.close();
    return;
  }
  try {
    busy = m.busy;
    loadAt = Date.now();
    scope = m.scope.slice(0, 32);
    const now = Date.now();
    const r = store.write(
      (m.bars as ArchivedBar[]).flatMap((x) => collector.push(x, now)),
      now,
    );
    accepted += r.accepted;
    rejected += r.rejected;
    corrected += r.corrected;
    port.postMessage({ status: status() });
  } catch (e) {
    lastError = String(e);
    port.postMessage({ status: { lastError, researchOnly: true } });
  }
});
const timer = setInterval(
  () =>
    void (async () => {
      if (
        stopped ||
        !workerData.backfill ||
        fetching ||
        !scope.length ||
        !archiveQuiet(Date.now(), busy, loadAt)
      )
        return;
      fetching = true;
      try {
        store.maintain();
        const symbol = scope[index++ % scope.length],
          now = Date.now(),
          w = backfillWindow(store.before(symbol, now), now);
        if (!w) return;
        const url = new URL('https://api.india.delta.exchange/v2/history/candles');
        for (const [k, v] of Object.entries({
          symbol,
          resolution: '5m',
          start: String(w.from / 1000),
          end: String((w.to - 1) / 1000),
        }))
          url.searchParams.set(k, v);
        requests++;
        const res = await fetch(url, {
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10000)]),
        });
        if (!res.ok) throw Error(`archive public REST ${res.status}`);
        const body = (await res.json()) as { success?: boolean; result?: Array<Record<string, number>> };
        if (!body.success || !Array.isArray(body.result) || body.result.length > 2000)
          throw Error('invalid archive public REST response');
        if (stopped) return;
        const observedAt = Date.now();
        const batch = body.result
          .filter((b) => b.time * 1000 >= w.from && b.time * 1000 < w.to)
          .map((b) => ({
            symbol,
            tf: '5m',
            source: 'delta-india-rest' as const,
            observedAt,
            bar: {
              time: b.time * 1000,
              open: b.open,
              high: b.high,
              low: b.low,
              close: b.close,
              volume: b.volume,
            },
          }));
        const r = store.write(batch, observedAt);
        accepted += r.accepted;
        rejected += r.rejected;
        corrected += r.corrected;
        // Empty pages are recorded as attempted, never as complete coverage. Invalid pages retry rather than silently advancing.
        if (!r.rejected) store.advance(symbol, w.from);
        lastError = null;
        port.postMessage({ status: status() });
      } catch (e) {
        if (!stopped) {
          lastError = String(e);
          port.postMessage({ status: { lastError, researchOnly: true } });
        }
      } finally {
        fetching = false;
      }
    })(),
  30000,
);
port.postMessage({ status: status() });
