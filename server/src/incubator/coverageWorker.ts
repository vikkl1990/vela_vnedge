import { DatabaseSync } from 'node:sqlite';
import { setPriority } from 'node:os';
import { COVERAGE_SQL, type CoverageSubject } from './coverageRead.ts';
// This process imports no App, feed, broker credentials or execution loops.
process.once('message', (input: { file: string; subjects: CoverageSubject[] }) => {
  let db: DatabaseSync | undefined;
  try {
    try {
      setPriority(0, 10);
    } catch {
      /* Best-effort research CPU priority. */
    }
    db = new DatabaseSync(input.file, { readOnly: true });
    db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=250');
    const rows = db.prepare(COVERAGE_SQL).all(JSON.stringify(input.subjects));
    process.send?.({ rows });
  } catch {
    process.send?.({ error: true });
  } finally {
    db?.close();
    process.disconnect?.();
  }
});
