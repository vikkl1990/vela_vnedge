import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import assert from 'node:assert/strict';

export const scope =
  'Static runtime relative imports/re-exports in server/src and shared; type-only, dynamic and external dependencies excluded.';
export function assertNoDebtGrowth(actual, baseline, label) {
  for (const field of ['cycleEdges', 'boundaries']) {
    const additions = actual[field].filter((edge) => !baseline[field].includes(edge));
    assert.deepEqual(additions, [], `${label}: new ${field}; existing debt may only shrink`);
  }
}
export function boundaryReason(from, to) {
  if (from.startsWith('shared/') && /^(server|dashboard)\//.test(to))
    return 'shared must not depend on applications';
  if (from.startsWith('server/') && to.startsWith('dashboard/')) return 'server must not depend on dashboard';
  if (
    /^server\/src\/(paper|risk|evidence|scanners|data|delta|config\.ts|db\.ts)(\/|$)/.test(from) &&
    /^(server\/src\/(app\.ts|api\/|cli\/)|ops\/)/.test(to)
  )
    return 'core must not depend on composition, API, CLI or ops';
  if (from === 'server/src/config.ts' && /^server\/src\/(paper|scanners|risk|evidence|incubator)\//.test(to))
    return 'config should be a leaf; domain validation still needs extraction';
  return null;
}
export function runtimeDeclaration(node) {
  if (ts.isImportDeclaration(node)) {
    const c = node.importClause;
    return (
      !c ||
      (!c.isTypeOnly &&
        (!!c.name ||
          !c.namedBindings ||
          ts.isNamespaceImport(c.namedBindings) ||
          c.namedBindings.elements.some((e) => !e.isTypeOnly)))
    );
  }
  return (
    ts.isExportDeclaration(node) &&
    !node.isTypeOnly &&
    (!node.exportClause ||
      ts.isNamespaceExport(node.exportClause) ||
      node.exportClause.elements.some((e) => !e.isTypeOnly))
  );
}
export function analyze(root) {
  const files = (dir) =>
    fs
      .readdirSync(path.join(root, dir), { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name, 'en'))
      .flatMap((e) =>
        e.isDirectory()
          ? files(`${dir}/${e.name}`)
          : e.name.endsWith('.ts') && !e.name.endsWith('.test.ts')
            ? [`${dir}/${e.name}`]
            : [],
      );
  const nodes = [...files('server/src'), ...files('shared')],
    edges = new Map(nodes.map((p) => [p, new Set()])),
    boundaries = [];
  for (const file of nodes) {
    const source = ts.createSourceFile(
      file,
      fs.readFileSync(path.join(root, file), 'utf8'),
      ts.ScriptTarget.Latest,
      true,
    );
    for (const s of source.statements) {
      if (
        !runtimeDeclaration(s) ||
        !s.moduleSpecifier ||
        !ts.isStringLiteral(s.moduleSpecifier) ||
        !s.moduleSpecifier.text.startsWith('.')
      )
        continue;
      let target = path.posix.normalize(path.posix.join(path.posix.dirname(file), s.moduleSpecifier.text));
      if (!path.posix.extname(target)) target += '.ts';
      const reason = boundaryReason(file, target);
      if (reason) boundaries.push(`${file} -> ${target}: ${reason}`);
      if (edges.has(target)) edges.get(file).add(target);
    }
  }
  let next = 0;
  const index = new Map(),
    low = new Map(),
    stack = [],
    active = new Set(),
    components = [];
  function visit(v) {
    index.set(v, next);
    low.set(v, next++);
    stack.push(v);
    active.add(v);
    for (const w of edges.get(v)) {
      if (!index.has(w)) {
        visit(w);
        low.set(v, Math.min(low.get(v), low.get(w)));
      } else if (active.has(w)) low.set(v, Math.min(low.get(v), index.get(w)));
    }
    if (low.get(v) === index.get(v)) {
      const group = [];
      let w;
      do {
        w = stack.pop();
        active.delete(w);
        group.push(w);
      } while (w !== v);
      if (group.length > 1 || edges.get(v).has(v)) components.push(group.sort());
    }
  }
  for (const v of nodes) if (!index.has(v)) visit(v);
  const cycleEdges = components
    .flatMap((group) =>
      group.flatMap((from) =>
        [...edges.get(from)].filter((to) => group.includes(to)).map((to) => `${from} -> ${to}`),
      ),
    )
    .sort();
  return {
    version: 1,
    scope,
    files: nodes.length,
    runtimeEdges: [...edges.values()].reduce((n, s) => n + s.size, 0),
    components: components.sort((a, b) => a[0].localeCompare(b[0], 'en')),
    cycleEdges,
    boundaries: [...new Set(boundaries)].sort(),
  };
}
