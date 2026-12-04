import { createHash } from 'node:crypto';
export interface DbOperationTiming {
  at: number;
  operation: string;
  origin: string;
  sqlHash: string;
  elapsedMs: number;
  cpuMs: number;
}
/** Observe slow synchronous work without persisting SQL, bound values or changing its result. */
export function timeDbOperation<T>(
  observe: ((r: DbOperationTiming) => void) | undefined,
  sql: string,
  fn: () => T,
): T {
  if (!observe) return fn();
  const start = performance.now(),
    cpu = process.cpuUsage();
  try {
    return fn();
  } finally {
    const elapsedMs = performance.now() - start;
    if (elapsedMs >= 50) {
      try {
        const used = process.cpuUsage(cpu);
        const verb = /^\s*(\w+)/.exec(sql)?.[1]?.toUpperCase() ?? 'SQL';
        const table = /\b(?:FROM|INTO|UPDATE|TABLE)\s+([a-zA-Z_]\w*)/i.exec(sql)?.[1] ?? '';
        const origin =
          (new Error().stack ?? '')
            .split('\n')
            .find((s) => s.includes('/server/src/') && !/\/(?:db|dbTiming)\.ts:/.test(s))
            ?.replace(/^.*\/server\/src\//, 'server/src/')
            .trim() ?? 'unknown';
        observe({
          at: Date.now(),
          operation: `${verb} ${table}`.trim(),
          origin,
          sqlHash: createHash('sha256').update(sql).digest('hex').slice(0, 16),
          elapsedMs,
          cpuMs: (used.user + used.system) / 1000,
        });
      } catch {
        /* Diagnostic failures cannot affect a query, transaction or financial callback. */
      }
    }
  }
}
