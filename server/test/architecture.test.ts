import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
// Tooling is JS so it can run before the application type check.
// @ts-expect-error no declaration file for the build-time tool
import { analyze, assertNoDebtGrowth } from '../tooling/architecture.mjs';

test('architecture inventory catches runtime cycles and forbidden directions while excluding type-only imports', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'architecture-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const dir of ['server/src/paper', 'shared']) fs.mkdirSync(path.join(root, dir), { recursive: true });
  fs.writeFileSync(
    path.join(root, 'server/src/config.ts'),
    "import {x} from './paper/x.ts'; export const c=1;",
  );
  fs.writeFileSync(
    path.join(root, 'server/src/paper/x.ts'),
    "import {c} from '../config.ts'; import type {T} from '../app.ts'; export const x=c;",
  );
  fs.writeFileSync(
    path.join(root, 'server/src/app.ts'),
    "import {x} from './paper/x.ts'; export type T=string;",
  );
  fs.writeFileSync(path.join(root, 'shared/t.ts'), "export type {T} from '../server/src/app.ts';");
  const a = analyze(root);
  assert.equal(a.components.length, 1);
  assert.equal(a.cycleEdges.length, 2);
  assert.equal(a.boundaries.length, 1);
  fs.appendFileSync(path.join(root, 'server/src/paper/x.ts'), "export {c as bad} from '../app.ts';");
  fs.appendFileSync(path.join(root, 'shared/t.ts'), "export * from '../server/src/config.ts';");
  const b = analyze(root);
  assert.equal(b.boundaries.length, 3);
  assert.equal(b.components[0].length, 3);
});

test('debt ratchet refuses replacing an old violation with a new one even at the same count', () => {
  const baseline = { cycleEdges: ['a -> b', 'b -> a'], boundaries: ['old violation'] };
  assert.doesNotThrow(() => assertNoDebtGrowth({ cycleEdges: ['a -> b'], boundaries: [] }, baseline, 'test'));
  assert.throws(
    () => assertNoDebtGrowth({ ...baseline, boundaries: ['different violation'] }, baseline, 'test'),
    /new boundaries/,
  );
  assert.throws(
    () => assertNoDebtGrowth({ ...baseline, cycleEdges: ['a -> c', 'b -> a'] }, baseline, 'test'),
    /new cycleEdges/,
  );
});
