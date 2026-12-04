import { DatabaseSync } from 'node:sqlite';
import { setPriority } from 'node:os';
import { COVERAGE_SQL, type CoverageSubject } from './coverageRead.ts';
// This process imports no App, feed, broker credentials or execution loops.
process.once('message', (input: { file: string; subjects: CoverageSubject[] }) => {
  let db: DatabaseSync | undefined;
  // A large response may still be queued after send returns. Keep IPC open until
  // its completion callback; disconnecting immediately can silently lose rows.
  const reply = (message: { rows?: unknown[]; error?: boolean }) => {
    process.send?.(message, () => process.disconnect?.());
  };
  try {
    try {
      setPriority(0, 10);
    } catch {
      /* Best-effort research CPU priority. */
    }
    db = new DatabaseSync(input.file, { readOnly: true });
    db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=250');
    const rows = db.prepare(COVERAGE_SQL).all(JSON.stringify(input.subjects));
    reply({ rows });
  } catch {
    reply({ error: true });
  } finally {
    db?.close();
  }
});
