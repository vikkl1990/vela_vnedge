import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { Db } from '../src/db.ts';
import { recordChartReceipt, chartReceipt } from '../src/scanners/chartReceipts.ts';
import { CHART_WINDOW_LIMITS, CHART_SOURCE_LIMITS } from '../src/scanners/chartWindows.ts';

test(
  'saturated diagnostic capture stays bounded at fleet size without blocking the loop for seconds',
  { timeout: 60000 },
  (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chart-capacity-'));
    const db = new Db(path.join(dir, 'load.db'));
    t.after(() => {
      db.db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });
    const T = 1800000000000;
    const source =
      '//@version=6\nindicator("Owned capacity fixture")\n' + '// retained diagnostic source\n'.repeat(3000);
    const result = {
      id: 1,
      ok: true,
      ms: 1,
      bars: 1500,
      lastBarTime: T,
      warnings: 0,
      alerts: [],
      labels: [],
      plots: [],
      shapes: [],
    };
    const barsAt = (at: number) =>
      Array.from({ length: 1500 }, (_, i) => ({
        time: at - (1499 - i) * 900000,
        open: 100.1234567,
        high: 101.2234567,
        low: 99.5234567,
        close: 100.3234567,
        volume: 12345.1234567,
      }));
    recordChartReceipt(db, 'warm', 'SOLUSD', '15m', source, {}, barsAt(T), result, []);
    db.transaction(() => {
      for (let i = 0; i < 2060; i++)
        db.run(
          'INSERT INTO chart_signal_receipts VALUES(?,?,?,?,?)',
          `legacy-${i}`,
          'SOLUSD',
          '15m',
          Date.now(),
          JSON.stringify({
            historyHash: `old-${i}`,
            sourceHash: `old-source-${i}`,
            channels: { labels: Array.from({ length: 200 }, (_, j) => `label ${j}`) },
          }),
        );
      for (let i = 0; i < CHART_WINDOW_LIMITS.windows; i++)
        db.run('INSERT INTO chart_input_windows VALUES(?,?,?,?)', `filler-${i}`, Date.now(), 2, '[]');
      for (let i = 0; i < CHART_SOURCE_LIMITS.sources; i++)
        db.run('INSERT INTO chart_input_sources VALUES(?,?,?,?)', `filler-${i}`, Date.now(), 1, 'x');
    });
    const times: number[] = [];
    for (let cycle = 0; cycle < 4; cycle++)
      for (let cell = 0; cell < 40; cell++)
        for (let arm = 0; arm < 2; arm++) {
          const at = T + (cycle * 40 + cell) * 900000,
            bars = barsAt(at),
            start = performance.now();
          recordChartReceipt(
            db,
            `cell-${cell}-arm-${arm}`,
            'SOLUSD',
            '15m',
            source + `\n// source ${cell}`,
            {},
            bars,
            { ...result, lastBarTime: at },
            [],
          );
          times.push(performance.now() - start);
          assert.equal(
            chartReceipt(db, `cell-${cell}-arm-${arm}`, 'SOLUSD', '15m')?.barTime,
            at,
            'capture must not silently fail',
          );
        }
    times.sort((a, b) => a - b);
    const p95 = times[Math.floor(times.length * 0.95)];
    t.diagnostic(
      JSON.stringify({
        captures: times.length,
        p95Ms: p95,
        maxMs: times.at(-1),
        legacyReceipts: 2060,
        windows: 512,
        sources: 128,
        barsPerCapture: 1500,
      }),
    );
    // Deliberately generous for shared CI runners. The indexed/non-correlated query-plan
    // regression test is the machine-independent guard; this catches seconds-long stalls.
    assert.ok(p95 < 250, `saturated capture p95 ${p95.toFixed(1)}ms exceeds the 250ms stall budget`);
    assert.ok(
      db.get<{ n: number }>('SELECT count(*) n FROM chart_input_windows')!.n <= CHART_WINDOW_LIMITS.windows,
    );
    assert.ok(
      db.get<{ n: number }>('SELECT count(*) n FROM chart_input_sources')!.n <= CHART_SOURCE_LIMITS.sources,
    );
    for (const table of ['signals', 'positions', 'orders', 'trade_policies'])
      assert.equal(db.get<{ n: number }>(`SELECT count(*) n FROM ${table}`)!.n, 0);
  },
);
