#!/usr/bin/env node
/** Source-correctness migration only. No trading enablement, risk/exit overrides or evidence edits. */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { ConfigStore, validateConfig } from '../server/src/config.ts';
import { INTEGRITY_READERS } from '../server/src/scanners/readerFixes.ts';

export function enableEntryIntegrity(file: string, dryRun = true, expectedHash?: string) {
  const before = fs.readFileSync(file, 'utf8');
  const hash = createHash('sha256').update(before).digest('hex');
  if (expectedHash && expectedHash !== hash) throw Error('Configuration revision differs');
  if (!dryRun && !expectedHash) throw Error('Apply requires the reviewed configuration hash');
  const raw = JSON.parse(before), cfg = new ConfigStore(file).get();
  if (cfg.execution.mode !== 'paper' || cfg.execution.allowProduction) throw Error('Paper mode required');
  const next = structuredClone(raw);
  next.scanners ??= {};
  for (const id of INTEGRITY_READERS) {
    const old = next.scanners[id];
    if (old?.reader !== undefined && ![1, 2, 4].includes(old.reader)) throw Error(`Incompatible existing reader: ${id}`);
    next.scanners[id] = { ...(old ?? { enabled: false, symbols: null, timeframes: null, exitMode: 'both' }), reader: 4 };
  }
  const errors = validateConfig({ ...cfg, scanners: { ...cfg.scanners, ...next.scanners } });
  if (errors.length) throw Error(errors.join('; '));
  const changed = JSON.stringify(raw) !== JSON.stringify(next);
  const result = { changed, dryRun, configHash: hash, scanners: [...INTEGRITY_READERS],
    paperOnly: true, riskCapsUnchanged: true, exitPoliciesUnchanged: true, evidenceRulesUnchanged: true };
  if (dryRun || !changed) return result;
  if (fs.readFileSync(file, 'utf8') !== before) throw Error('Concurrent configuration edit');
  const backup = `${file}.before-entry-integrity-${Date.now()}`;
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(backup, before, { flag: 'wx', mode: 0o600 });
  try {
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    fs.renameSync(tmp, file);
  } finally { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); }
  return { ...result, backup };
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const apply = process.argv.includes('--apply');
  if (apply && spawnSync('systemctl', ['is-active', '--quiet', 'vnedge']).status === 0)
    throw Error('Stop the engine before changing reader identities');
  console.log(JSON.stringify(enableEntryIntegrity(process.env.VNEDGE_CONFIG ?? path.resolve(
    path.dirname(fileURLToPath(import.meta.url)), '../data/config.json'), !apply, process.env.VNEDGE_EXPECTED_CONFIG_HASH)));
}
