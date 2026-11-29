import assert from 'node:assert/strict';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { analyze, assertNoDebtGrowth as noGrowth } from './architecture.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const file = new URL('./architecture-baseline.json', import.meta.url);
const current = analyze(root);
if (process.argv.includes('--update')) {
  assert.ok(!process.env.CI, 'CI cannot update architecture debt');
  if (fs.existsSync(file)) noGrowth(current, JSON.parse(fs.readFileSync(file, 'utf8')), 'baseline update');
  fs.writeFileSync(file, JSON.stringify(current, null, 2) + '\n');
}
const baseline = JSON.parse(fs.readFileSync(file, 'utf8'));
// A PR cannot bypass the ratchet by adding violations to its own committed baseline.
if (process.env.VNEDGE_ARCHITECTURE_BASE && !/^0{40}$/.test(process.env.VNEDGE_ARCHITECTURE_BASE)) {
  const ref = process.env.VNEDGE_ARCHITECTURE_BASE;
  assert.match(ref, /^[a-f0-9]{40}$/);
  const name = `${ref}:server/tooling/architecture-baseline.json`;
  const exists = execFileSync('git', ['ls-tree', ref, '--', 'server/tooling/architecture-baseline.json'], {
    cwd: root,
    encoding: 'utf8',
  });
  if (exists.trim())
    noGrowth(
      baseline,
      JSON.parse(execFileSync('git', ['show', name], { cwd: root, encoding: 'utf8' })),
      'PR baseline',
    );
}
noGrowth(current, baseline, 'runtime imports');
for (const field of ['cycleEdges', 'boundaries'])
  assert.deepEqual(
    current[field],
    baseline[field],
    `Debt removed: run npm run architecture:update --workspace=server to ratchet ${field} down`,
  );
console.log(
  JSON.stringify(
    {
      scope: current.scope,
      files: current.files,
      runtimeEdges: current.runtimeEdges,
      cyclicComponents: current.components.length,
      cyclicFiles: current.components.reduce((n, c) => n + c.length, 0),
      cycleEdges: current.cycleEdges.length,
      boundaryViolations: current.boundaries.length,
    },
    null,
    2,
  ),
);
