import type { Db } from '../db.ts';
import { fork, type ChildProcess } from 'node:child_process';
export interface CoverageRow {
  scanner_id: string;
  symbol: string;
  tf: string;
  at: number;
  signature: string;
  result: string;
}
export type CoverageSubject = [scanner: string, tf: string, signature: string];
// Preserve the original rowid iteration order, including research-fit floating-point accumulation.
export const COVERAGE_SQL = `SELECT e.* FROM json_each(?) wanted
 JOIN pair_screen_evidence e ON e.scanner_id=json_extract(wanted.value,'$[0]')
 AND e.tf=json_extract(wanted.value,'$[1]') AND e.signature=json_extract(wanted.value,'$[2]')
 ORDER BY e.rowid`;
/** One bounded, killable read-only process. Never return partial evidence on failure. */
export class CoverageReader {
  private active: { child: ChildProcess; reject: (e: Error) => void } | null = null;
  read(db: Db, subjects: CoverageSubject[]): Promise<CoverageRow[]> {
    if (!subjects.length) return Promise.resolve([]);
    if (db.file === ':memory:')
      return Promise.resolve(db.all<CoverageRow>(COVERAGE_SQL, JSON.stringify(subjects)));
    if (this.active)
      return Promise.reject(Object.assign(Error('Screen evidence read busy; retry'), { status: 503 }));
    return new Promise((resolve, reject) => {
      const child = fork(new URL('./coverageWorker.ts', import.meta.url), [], {
        execArgv: ['--no-warnings=ExperimentalWarning', '--max-old-space-size=256'],
        stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
        env: { PATH: process.env.PATH, TZ: 'UTC' },
      });
      let done = false;
      const finish = (error: Error | null, rows?: CoverageRow[]) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        this.active = null;
        child.kill('SIGKILL');
        error ? reject(error) : resolve(rows!);
      };
      const timer = setTimeout(
        () => finish(Error('Screen evidence read timed out; coverage unavailable')),
        60000,
      );
      timer.unref();
      this.active = { child, reject: (e) => finish(e) };
      child.once('message', (message: unknown) => {
        const m = message as { rows?: CoverageRow[]; error?: boolean };
        if (!m || m.error || !Array.isArray(m.rows))
          finish(Error('Screen evidence read failed; coverage unavailable'));
        else finish(null, m.rows);
      });
      child.once('error', () => finish(Error('Screen evidence reader unavailable')));
      child.once('exit', () => finish(Error('Screen evidence reader exited before returning coverage')));
      child.send({ file: db.file, subjects }, (e) => {
        if (e) finish(Error('Screen evidence reader unavailable'));
      });
    });
  }
  stop() {
    this.active?.reject(Error('Screen evidence read stopped'));
  }
}
