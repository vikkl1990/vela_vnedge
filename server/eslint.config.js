import path from 'node:path';
import { fileURLToPath } from 'node:url';
import tseslint from 'typescript-eslint';
import { boundaryReason } from './tooling/architecture.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const boundaries = {
  meta: { type: 'suggestion', schema: [], messages: { direction: '{{reason}}' } },
  create(context) {
    function check(node) {
      if (!node.source?.value?.startsWith('.') || node.importKind === 'type' || node.exportKind === 'type')
        return;
      if (
        node.specifiers?.length &&
        node.specifiers.every((s) => s.importKind === 'type' || s.exportKind === 'type')
      )
        return;
      const from = path.relative(root, context.filename).split(path.sep).join('/');
      if (!from.startsWith('server/src/') || from.endsWith('.test.ts')) return;
      const to = path
        .relative(root, path.resolve(path.dirname(context.filename), node.source.value))
        .split(path.sep)
        .join('/');
      const reason = boundaryReason(from, to);
      if (reason) context.report({ node, messageId: 'direction', data: { reason } });
    }
    return { ImportDeclaration: check, ExportNamedDeclaration: check, ExportAllDeclaration: check };
  },
};
// Start with correctness checks; strict typing is already enforced by tsc.
// Existing architecture debt is warning-only here and separately ratcheted by identity.
export default [
  { ignores: ['.test-artifacts/**'] },
  tseslint.configs.base,
  {
    files: ['src/**/*.ts', 'test/**/*.ts', 'tooling/**/*.mjs', 'eslint.config.js'],
    plugins: { architecture: { rules: { boundaries } } },
    rules: {
      'architecture/boundaries': 'warn',
      'constructor-super': 'error',
      'for-direction': 'error',
      'getter-return': 'error',
      'no-async-promise-executor': 'error',
      'no-debugger': 'error',
      'no-dupe-else-if': 'error',
      'no-duplicate-case': 'error',
      'no-unexpected-multiline': 'error',
      'use-isnan': 'error',
      'valid-typeof': 'error',
    },
  },
];
