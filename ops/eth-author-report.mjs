// Join public inventory metadata to our review. Never export third party bodies.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { WILLY_CONTRACTS } from '../shared/willyContracts.ts';
import { willyDirections } from '../shared/willyDirections.ts';
import { pins } from './eth-author-library.mjs';
import { csv } from './eth-combined-report.mjs';

const [dir, out] = process.argv.slice(2);
const inventory = JSON.parse(readFileSync(new URL('../scripts/manifest.json', import.meta.url)));
const publications = (author) => JSON.parse(readFileSync(join(dir, author + '-list.json')));
function classify(x) {
  const id = x.image_url,
    source = inventory.find((m) => m.pub === x.script_id_part || m.url?.includes('/' + id + '-')),
    staged = pins.find((p) => p.publication === id);
  const open = x.script_access === 1;
  const status = !open
    ? 'Restricted'
    : source?.status === 'removed'
      ? 'Removed'
      : staged?.revision
        ? 'Revision under review'
        : staged
          ? 'Local study'
          : source?.id?.includes('machine-learning-rsi')
            ? 'Held'
            : source?.status === 'ok'
              ? 'Library'
              : 'Unavailable';
  return {
    name: x.name,
    publication: id,
    url: x.chart_url,
    access: open ? 'Public source' : 'Description only',
    version: x.version,
    updated: x.updated_at || x.created_at,
    status,
    localId: source?.id,
    reviewId: staged?.id,
  };
}
const list = publications('WillyAlgoTrader');
assert.deepEqual(new Set(list.map((x) => x.image_url)), new Set(WILLY_CONTRACTS.map((c) => c.publication)));
const rows = list.map((x) => {
  const c = WILLY_CONTRACTS.find((c) => c.publication === x.image_url);
  const [long, short] = willyDirections(c);
  assert(readFileSync(join(dir, 'descriptions', c.publication + '.txt'), 'utf8').trim().length > 100);
  return {
    ...classify(x),
    name: c.name,
    role: c.role,
    long,
    short,
    entry: c.entry,
    exits: c.exits,
    timing: c.timing,
    readers: c.scannerIds.join(' / '),
  };
});
csv(join(out, 'willy-directions.csv'), rows);
csv(join(out, 'zeiierman.csv'), publications('Zeiierman').map(classify));
