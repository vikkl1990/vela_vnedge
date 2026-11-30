import fs from 'node:fs';
import path from 'node:path';
import { Db } from '../db.ts';
import { AuthStore } from '../auth/store.ts';

/** Authentication is a control-plane store, never a second financial journal.
 * Copy existing identities and cookie hashes once; a missing migrated store fails closed. */
export function authDatabase(journal: Db, dataDir: string): string {
  const file = path.join(dataDir, 'auth.db'),
    marker = path.join(dataDir, 'auth-migration.json');
  if (fs.existsSync(marker)) {
    if (!fs.existsSync(file)) throw Error('migrated authentication store missing; restore its backup');
    let receipt;
    try {
      receipt = JSON.parse(fs.readFileSync(marker, 'utf8'));
    } catch {
      throw Error('authentication migration receipt invalid');
    }
    if (receipt.version !== 1) throw Error('authentication migration receipt version invalid');
    const check = new Db(file, { readOnly: true });
    try {
      for (const table of ['users', 'sessions', 'share_links'])
        if (!check.get('SELECT name FROM sqlite_master WHERE type=? AND name=?', 'table', table))
          throw Error('migrated authentication schema incomplete');
      if (check.get<any>('PRAGMA quick_check')?.quick_check !== 'ok')
        throw Error('migrated authentication integrity failed');
    } finally {
      check.db.close();
    }
    return file;
  }
  if (fs.existsSync(file))
    throw Error('unfinished authentication migration; verify the control store before retrying');
  const auth = new Db(file, { schema: false });
  try {
    new AuthStore(auth);
    const tables = ['users', 'sessions', 'share_links'] as const;
    auth.transaction(() => {
      for (const table of tables) {
        if (!journal.get('SELECT name FROM sqlite_master WHERE type=? AND name=?', 'table', table)) continue;
        const columns = journal.all<{ name: string }>(`PRAGMA table_info(${table})`).map((r) => r.name);
        const rows = journal.all<Record<string, unknown>>(`SELECT * FROM ${table}`);
        const statement = auth.db.prepare(
          `INSERT OR IGNORE INTO ${table} (${columns.join(',')}) VALUES (${columns.map(() => '?').join(',')})`,
        );
        for (const row of rows) statement.run(...columns.map((c) => row[c] as any));
      }
    });
    new AuthStore(auth); // legacy cookie hashing, if an old installation needs it
    auth.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    const fd = fs.openSync(file, 'r');
    try {
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.writeFileSync(
      marker + '.part',
      JSON.stringify({
        version: 1,
        at: Date.now(),
        users: auth.get<{ n: number }>('SELECT count(*) n FROM users')!.n,
      }),
      { mode: 0o600 },
    );
    const receiptFd = fs.openSync(marker + '.part', 'r');
    try {
      fs.fsyncSync(receiptFd);
    } finally {
      fs.closeSync(receiptFd);
    }
    fs.renameSync(marker + '.part', marker);
    const dir = fs.openSync(dataDir, 'r');
    try {
      fs.fsyncSync(dir);
    } finally {
      fs.closeSync(dir);
    }
  } finally {
    auth.db.close();
  }
  return file;
}
