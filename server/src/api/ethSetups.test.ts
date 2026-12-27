import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { journalDir, readSetupLedger } from './ethSetups.ts';
import { setupSummary } from '../../../shared/ethSetups.ts';

const setup = (id: string, status: string, extra: object = {}) => ({
  id,
  rule: 'r',
  title: 'R',
  side: 'long',
  at: Number(id),
  seenAt: Number(id) + 60,
  entry: 100,
  stop: 99,
  target: 102,
  expireMin: 10,
  holdMin: 30,
  riskBps: 100,
  status,
  ...extra,
});

function dir(t: { after: (fn: () => void) => void }, content?: string) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'setups-'));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  if (content !== undefined) {
    fs.mkdirSync(path.join(d, 'lab'));
    fs.writeFileSync(path.join(d, 'lab', 'setups.json'), content);
  }
  return d;
}

test('a missing, broken or misshapen ledger reads as empty', (t) => {
  assert.deepEqual(readSetupLedger(dir(t)), { goLive: null, setups: [] });
  assert.deepEqual(readSetupLedger(dir(t, '{not json')), { goLive: null, setups: [] });
  assert.deepEqual(readSetupLedger(dir(t, JSON.stringify({ setups: 'x' }))), { goLive: null, setups: [] });
});

test('the ledger is read with unusable rows dropped, and summed', (t) => {
  const ledger = {
    goLive: 1000,
    updatedAt: 5000,
    lastBar: 4940,
    priceError: null,
    setups: [
      setup('1100', 'won', { r: 2, netBps: 190 }),
      setup('1200', 'lost', { r: -1, netBps: -108 }),
      setup('1300', 'missed', { reason: 'not filled in time' }),
      setup('1400', 'open', { entryT: 1460 }),
      setup('1500', 'waiting'),
      { ...setup('1600', 'won'), entry: 'x' },
      { ...setup('1700', 'nonsense') },
    ],
  };
  const read = readSetupLedger(dir(t, JSON.stringify(ledger)));
  assert.equal(read.goLive, 1000);
  assert.equal(read.updatedAt, 5000);
  assert.deepEqual(
    read.setups.map((s) => s.id),
    ['1100', '1200', '1300', '1400', '1500'],
  );
  assert.deepEqual(setupSummary(read), {
    seen: 5,
    waiting: 1,
    open: 1,
    missed: 1,
    finished: 2,
    won: 1,
    lost: 1,
    totalR: 1,
    netBps: 41,
  });
});

test('a long ledger keeps every unfinished setup and the newest finished ones', (t) => {
  const setups = [
    setup('10', 'open'),
    ...Array.from({ length: 20 }, (_, i) => setup(String(100 + i), 'lost', { r: -1, netBps: -100 })),
    setup('500', 'waiting'),
  ];
  const read = readSetupLedger(dir(t, JSON.stringify({ goLive: 1, setups })), 5);
  assert.deepEqual(
    read.setups.map((s) => s.id),
    ['10', '115', '116', '117', '118', '119', '500'],
  );
});

test('the ledger is looked for beside the journal that was opened, not under the process data folder', () => {
  assert.equal(journalDir('/opt/vnedge/data/vnedge.db', '/tmp/vnedge-report-x'), '/opt/vnedge/data');
  assert.equal(journalDir(':memory:', '/tmp/fallback'), '/tmp/fallback');
  assert.equal(journalDir('', '/tmp/fallback'), '/tmp/fallback');
});
