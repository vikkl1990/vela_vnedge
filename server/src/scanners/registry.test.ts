import { test } from 'node:test';
import assert from 'node:assert/strict';

test('the overlay flag comes from the script declaration, not the manifest', async () => {
  const { declaredOverlay } = await import('./registry.ts');
  assert.equal(
    declaredOverlay(
      '//@version=6\nindicator("AI Predictive Flow (Zeiierman)", overlay = false)\nplot(close)',
    ),
    false,
  );
  assert.equal(
    declaredOverlay('//@version=5\nindicator(title="X", shorttitle="x", overlay=true, max_lines_count=500)'),
    true,
  );
  assert.equal(declaredOverlay('//@version=5\nstrategy("Y",\n  overlay = true,\n  pyramiding = 1)'), true);
  assert.equal(declaredOverlay('//@version=5\nindicator("Z")'), null, 'no declaration: the manifest decides');
});

test('retired catalogue entries stay absent and duplicate canonical scanners remain available', async () => {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const crypto = await import('node:crypto');
  const { SCRIPTS_DIR, PINE_DIR } = await import('../config.ts');
  const { ScannerRegistry, loadVariants } = await import('./registry.ts');
  const review = JSON.parse(fs.readFileSync(path.join(SCRIPTS_DIR, 'retirements-20261027.json'), 'utf8'));
  const manifest = JSON.parse(fs.readFileSync(path.join(SCRIPTS_DIR, 'manifest.json'), 'utf8')) as Array<{
    id: string;
    file: string;
    status: string;
    reason: string;
  }>;
  const byId = new Map(manifest.map((s) => [s.id, s]));
  const registry = new ScannerRegistry();
  for (const retired of review.retired) {
    const row = byId.get(retired.id)!;
    assert.equal(row.status, 'removed', retired.id);
    assert.match(row.reason, /Retired 2026-10-27/);
    assert.equal(registry.get(retired.id), undefined, retired.id);
    if (retired.canonicalId) {
      const canonical = registry.get(retired.canonicalId);
      assert.ok(canonical, `duplicate keeper ${retired.canonicalId}`);
      assert.equal(crypto.createHash('sha256').update(canonical.source).digest('hex'), retired.sourceSha256);
    }
  }
  for (const file of review.deletedFiles) {
    assert.equal(fs.existsSync(path.join(PINE_DIR, file)), false, file);
    assert.equal(
      manifest.some((s) => s.status !== 'removed' && s.file === file),
      false,
      `no retained scanner lost ${file}`,
    );
  }
  for (const v of loadVariants()) {
    assert.ok(registry.get(v.id), `intentional reading variant ${v.id} is retained`);
    assert.ok(registry.get(v.base), `variant base ${v.base} is retained`);
  }
});

test('unresolved library imports cannot inherit a stale compatible verdict', async () => {
  const { ScannerRegistry } = await import('./registry.ts');
  const { readLibraryLock } = await import('../../../shared/pineLibraries.ts');
  const registry = new ScannerRegistry();
  const supported = registry.get('enhanced-candle-sticks')!;
  assert.equal(supported.status, 'ok');
  assert.equal(Object.keys(readLibraryLock(supported.patched)).length, 2);
  const missing = registry.get('split-atr')!;
  assert.equal(missing.status, 'incompatible');
  assert.match(missing.reason!, /alodis\/OKLCh\/1/);
  assert.equal(
    registry.runnable().some((s) => s.id === missing.id),
    false,
  );
});

test('research drawing compatibility is source-pinned and leaves the legacy scanner untouched', async () => {
  const { ScannerRegistry } = await import('./registry.ts');
  const { applyPatches } = await import('../pine/patches.ts');
  const { variantCompatibleSource } = await import('./variantCompat.ts');
  const registry = new ScannerRegistry(),
    base = registry.get('breaker-blocks-with-signals')!,
    variant = registry.get('breaker-blocks-with-signals-author-retests')!;
  assert.equal(variant.source, base.source, 'raw author source stays preserved');
  assert.equal(
    base.patched,
    applyPatches(base.source, base.file).source,
    'base execution source is unchanged',
  );
  assert.equal(variant.status, 'ok');
  assert.notEqual(variant.patched, base.patched);
  assert.ok(variant.patches.includes('breaker-drawing-methods-v1'));
  assert.throws(() => variantCompatibleSource(variant.id, base.source + '\n'), /source changed/);
  assert.deepEqual(variantCompatibleSource(base.id, base.source), { source: base.source });
});

test('advisory lookahead warnings do not globally quarantine cells, while confirmed holds survive compilation', async () => {
  const { ScannerRegistry, reviewedStatus } = await import('./registry.ts');
  const registry = new ScannerRegistry();
  const session = registry.all().find((s) => s.file === 'q20SWzgQ-Session-Levels-Pro-PineLogic.pine');
  assert.ok(session);
  assert.equal(session.status, 'ok', session.reason ?? '');
  assert.deepEqual(reviewedStatus({ status: 'ok', quarantine: 'confirmed future leak' }, { ok: true }), {
    status: 'incompatible',
    reason: 'confirmed future leak',
  });
});
