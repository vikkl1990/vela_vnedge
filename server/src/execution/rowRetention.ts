import type { Db } from '../db.ts';

const TABLES = {
  advisory_flow_minutes: ['open_time', 'advisory_flow_time'],
  advisory_market_samples: ['bucket', 'advisory_market_time'],
} as const;
type RetainedTable = keyof typeof TABLES;

/** Seed before execution starts. INSERT/IGNORE, UPSERT updates and DELETE keep
 * the exact count in the same SQLite transaction as the observations. */
export function initRowRetention(db: Db, table: RetainedTable): void {
  if (!Object.hasOwn(TABLES, table)) throw Error('Unknown retention table');
  if (db.readOnly) return;
  db.transaction(() => {
    db.db.exec(
      `CREATE TABLE IF NOT EXISTS maintenance_row_counts(name TEXT PRIMARY KEY,n INTEGER NOT NULL CHECK(n>=0));`,
    );
    const n = db.get<{ n: number }>(`SELECT count(*) n FROM ${table}`)!.n;
    db.run(
      'INSERT INTO maintenance_row_counts VALUES(?,?) ON CONFLICT(name) DO UPDATE SET n=excluded.n',
      table,
      n,
    );
    db.db.exec(`CREATE TRIGGER IF NOT EXISTS ${table}_count_insert AFTER INSERT ON ${table}
      BEGIN UPDATE maintenance_row_counts SET n=n+1 WHERE name='${table}'; END;
      CREATE TRIGGER IF NOT EXISTS ${table}_count_delete AFTER DELETE ON ${table}
      BEGIN UPDATE maintenance_row_counts SET n=n-1 WHERE name='${table}'; END;`);
  });
}

/** Same retained rowids as the previous DESC/OFFSET scan, including tied times.
 * Count and deletion share the producer transaction; no stale async count. */
export function retainNewestRows(db: Db, table: RetainedTable, limit: number): void {
  if (!Object.hasOwn(TABLES, table)) throw Error('Unknown retention table');
  if (!db.inTransaction) throw Error('Retention requires the producer transaction');
  const n = db.get<{ n: number }>('SELECT n FROM maintenance_row_counts WHERE name=?', table)?.n;
  if (!Number.isSafeInteger(n) || n! < 0) throw Error('Retention row count unavailable');
  if (!Number.isSafeInteger(limit) || limit < 0) throw Error('Invalid retention limit');
  if (n! <= limit) return;
  const [time, index] = TABLES[table];
  db.run(
    `DELETE FROM ${table} WHERE rowid IN (SELECT rowid FROM ${table} INDEXED BY ${index} ORDER BY ${time} ASC,rowid ASC LIMIT ?)`,
    n! - limit,
  );
}
