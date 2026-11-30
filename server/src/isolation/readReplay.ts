import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { ReplaySegment } from '../research/replayArchive.ts';
import type { ReplayCoverage } from '../../../shared/positionHealth.ts';

/** Reporting inventory only. Never acquires the durable archive's writer lock. */
export class ReadReplay {
  private segments: ReplaySegment[] = [];
  private files = new Map<string, ReplaySegment>();
  private lastAt = 0;
  private source: any = { ready: false, symbols: [], dropped: 0, failures: 0 };
  readonly broad = {
    coverage: (symbol: string, from: number, to: number) => this.coverage(symbol, from, to),
  };
  private dir: string;
  constructor(dir: string) {
    this.dir = dir;
  }
  setStatus(status: any) {
    this.source = status;
  }
  status() {
    return this.source;
  }
  async refresh() {
    if (Date.now() - this.lastAt < 30000) return;
    this.lastAt = Date.now();
    const names = (await fs.readdir(this.dir).catch(() => [])).filter((n) =>
      /^segment-\d+-[a-f0-9-]+\.json$/.test(n),
    );
    const next = new Set(names);
    for (const n of this.files.keys()) if (!next.has(n)) this.files.delete(n);
    let cursor = 0;
    const missing = names.filter((n) => !this.files.has(n));
    await Promise.all(
      Array.from({ length: Math.min(8, missing.length) }, async () => {
        while (cursor < missing.length) {
          const n = missing[cursor++];
          try {
            const m = JSON.parse(await fs.readFile(path.join(this.dir, n), 'utf8'));
            if (m.version === 1 && Number.isSafeInteger(m.ordinal)) this.files.set(n, m);
          } catch {
            /* inventory cannot establish missing coverage */
          }
        }
      }),
    );
    this.segments = [...this.files.values()];
  }
  private coverage(symbol: string, from: number, to: number): ReplayCoverage {
    const xs = this.segments.filter((s) => s.to >= from && s.from <= to && s.symbols.includes(symbol));
    return {
      capturing: !!this.source.ready && this.source.symbols.includes(symbol),
      segments: xs.length,
      from: xs.length ? Math.min(...xs.map((s) => s.from)) : null,
      to: xs.length ? Math.max(...xs.map((s) => s.to)) : null,
      checkpoints: xs.reduce((n, s) => n + (s.checkpoints[symbol] ?? 0), 0),
      segmentsWithGaps: xs.filter((s) => s.gaps > 0).length,
      failures: this.source.failures ?? 0,
      dropped: this.source.dropped ?? 0,
    };
  }
}
