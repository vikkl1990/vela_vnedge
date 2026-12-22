// Opt-in local Vela research library. Never replace an existing library or scanner.
import assert from 'node:assert/strict';
import { readFileSync, existsSync, mkdirSync, writeFileSync, renameSync, mkdtempSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { publicText, completeSource } from '../server/src/library/sync.ts';
import { declaredOverlay } from '../server/src/scanners/registry.ts';
export const pins = JSON.parse(readFileSync(new URL('eth-author-pins.json', import.meta.url)));
export function verifiedSource(row, body) {
  assert.equal(body.scriptAccess, 'open_no_auth');
  assert.equal(String(body.version), String(row.version));
  const code = completeSource(body.source, body.sourcePreview);
  assert.equal(createHash('sha256').update(code).digest('hex'), row.sha256, 'Author source changed');
  assert(row.url.startsWith('https://www.tradingview.com/script/' + row.publication + '-'));
  return code;
}
export async function build(root, cache) {
  const dest = join(root, 'library');
  assert(!existsSync(dest), 'Choose an empty research data directory');
  mkdirSync(root, { recursive: true });
  const stage = mkdtempSync(join(root, '.catalogue-'));
  mkdirSync(join(stage, 'pine'));
  const manifest = [],
    existing = JSON.parse(readFileSync(new URL('../scripts/manifest.json', import.meta.url)));
  for (const p of pins) {
    assert(
      !existing.some(
        (x) =>
          x.id === p.id ||
          (x.status === 'removed' && (x.pub === p.pub || x.url?.includes('/' + p.publication + '-'))),
      ),
    );
    const raw = cache
      ? readFileSync(join(cache, p.publication + '.json'), 'utf8')
      : await publicText(
          'https://pine-facade.tradingview.com/pine-facade/get/' +
            encodeURIComponent(p.pub) +
            '/last?no_4xx=true',
        );
    const code = verifiedSource(p, JSON.parse(raw)),
      file = p.publication + '-' + p.id + '.pine';
    writeFileSync(join(stage, 'pine', file), code, { flag: 'wx', mode: 0o600 });
    manifest.push({
      ...p,
      file,
      name: p.name + (p.revision ? ' · review ' + p.version : ''),
      access: 'Open-source script',
      status: 'ok',
      pineVersion: code.match(/@version\s*=\s*(\d+)/)?.[1],
      lines: code.split('\n').length,
      overlay: declaredOverlay(code),
      license: p.author === 'Zeiierman' ? 'CC BY-NC-SA 4.0' : null,
    });
  }
  writeFileSync(join(stage, 'manifest.json'), JSON.stringify(manifest, null, 2));
  assert(!existsSync(dest));
  renameSync(stage, dest);
  return manifest.length;
}
if (import.meta.main) {
  assert(process.argv[2], 'Pass an empty research data directory');
  console.log(await build(resolve(process.argv[2]), process.argv[3]), 'pinned Vela research sources');
}
