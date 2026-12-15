import path from 'node:path';
import { ReplayArchive, type ReplayArchiveOptions } from './replayArchive.ts';

export const EXIT_STUDY_SYMBOLS = ['ARIAUSD', 'INITUSD', 'PARTIUSD', 'EVAAUSD', 'SOLUSD'] as const;
/** Separate bounded retention prevents the broad universe from evicting this study's tape.
 * Both writers are observational; failure in either is reported, never an execution gate. */
export class FocusedReplay {
  readonly broad: ReplayArchive;
  readonly study: ReplayArchive;
  private studySymbols = new Set<string>(EXIT_STUDY_SYMBOLS);
  private broadSymbols: string[] = [];
  private selected = new Set<string>();
  captureVersion = 0;
  constructor(options: ReplayArchiveOptions, ethOnly = false) {
    this.ethOnly = ethOnly;
    this.broad = new ReplayArchive(options);
    this.study = new ReplayArchive({
      ...options,
      dir: path.join(options.dir, 'entry-invalidation-v1'),
      keepDays: 21,
      maxBytes: 4 * 1024 ** 3,
      minFreeBytes: 4 * 1024 ** 3,
    });
    // The ETH profile has no research monitor. Select before the first feed
    // event, including after cold start with no open or pending positions.
    if (this.ethOnly) {
      this.studySymbols = new Set(['ETHUSD']);
      this.setSymbols(['ETHUSD']);
    }
    this.study.setSymbols([...this.studySymbols]);
  }
  private readonly ethOnly: boolean;
  setSymbols(symbols: string[], at?: number) {
    this.broadSymbols = this.ethOnly ? ['ETHUSD'] : [...new Set([...symbols, ...this.studySymbols])];
    const next = new Set(this.broadSymbols);
    if (next.size !== this.selected.size || [...next].some((s) => !this.selected.has(s)))
      this.captureVersion++;
    this.selected = next;
    this.broad.setSymbols(this.broadSymbols, at);
  }
  /** Selected active/recent reference markets share the existing bounded study archive. */
  setStudySymbols(symbols: string[], at?: number) {
    if (this.ethOnly) return;
    const next = new Set([...EXIT_STUDY_SYMBOLS, ...symbols]);
    if (next.size !== this.studySymbols.size || [...next].some((s) => !this.studySymbols.has(s)))
      this.captureVersion++;
    this.studySymbols = next;
    this.study.setSymbols([...this.studySymbols], at);
  }
  includeStudy(symbol: string, at?: number) {
    this.setStudySymbols([...this.studySymbols, symbol], at);
    this.setSymbols(this.broadSymbols, at);
  }
  captures(symbol: string) {
    return this.selected.has(symbol) || this.studySymbols.has(symbol);
  }
  capturesStudy(symbol: string) {
    return this.studySymbols.has(symbol);
  }
  record(symbol: string, kind: string, payload: unknown, at?: number, source?: string) {
    this.broad.record(symbol, kind, payload, at, source);
    this.study.record(symbol, kind, payload, at, source);
  }
  async flush() {
    await Promise.all([this.broad.flush(), this.study.flush()]);
  }
  async close() {
    await Promise.all([this.broad.close(), this.study.close()]);
  }
  runtimeStatus() {
    return { ...this.broad.runtimeStatus(), entryInvalidationStudy: this.study.runtimeStatus() };
  }
  status() {
    return { ...this.broad.status(), entryInvalidationStudy: this.study.status() };
  }
}
