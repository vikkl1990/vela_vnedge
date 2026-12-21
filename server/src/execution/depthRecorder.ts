import type { Db } from '../db.ts';
import { toMs, type WsTrade } from '../delta/ws.ts';
const MAX_LEVELS = 10000,
  MAX_BYTES = 128 * 1024;
export function crc32(s: string): number {
  let c = 0xffffffff;
  for (const v of Buffer.from(s)) {
    c ^= v;
    for (let j = 0; j < 8; j++) c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
  }
  return (c ^ 0xffffffff) >>> 0;
}
type Book = {
  at: number;
  exchangeAt: number;
  seq: number;
  asks: Map<number, [string, string]>;
  bids: Map<number, [string, string]>;
  order?: { asks: Array<[number, [string, string]]>; bids: Array<[number, [string, string]]> };
  sorted?: { asks: Array<{ price: number; size: number }>; bids: Array<{ price: number; size: number }> };
};
export type DepthCapture = (symbol: string, kind: string, payload: unknown, receivedAt: number) => void;
export type DepthRow = [number, string, string, string, number];
export interface DepthSink {
  writeBatch(batch: DepthRow[], now: number, committed: () => void): Promise<void>;
}
/** Bounded diagnostic ring, independent of the execution path. A replay must start at a retained snapshot. */
export class DepthRecorder {
  private books = new Map<string, Book>();
  private queue: DepthRow[] = [];
  private dropped = 0;
  private flushing: Promise<void> | undefined;
  private failures = 0;
  private lastRetry = new Map<string, number>();
  private db: Db;
  readonly symbols: string[];
  private retry: (symbol: string) => void;
  private raw: boolean;
  private capture?: DepthCapture;
  private observers = new Set<DepthCapture>();
  addCapture(observer: DepthCapture): () => void {
    this.observers.add(observer);
    return () => this.observers.delete(observer);
  }
  private checkpointAt = new Map<string, number>();
  private tapeRequested = new Set<string>();
  constructor(
    db: Db,
    symbols = ['BTCUSD', 'ETHUSD', 'SOLUSD'],
    retry: (symbol: string) => void = () => {},
    raw = true,
  ) {
    this.db = db;
    this.symbols = [...symbols];
    this.retry = retry;
    this.raw = raw;
    db.db.exec(
      `CREATE TABLE IF NOT EXISTS depth_tape(id INTEGER PRIMARY KEY AUTOINCREMENT,received_at INTEGER NOT NULL,symbol TEXT NOT NULL,kind TEXT NOT NULL,payload TEXT NOT NULL,bytes INTEGER NOT NULL);CREATE INDEX IF NOT EXISTS depth_tape_at ON depth_tape(received_at);CREATE INDEX IF NOT EXISTS depth_tape_metadata ON depth_tape(id,bytes);CREATE INDEX IF NOT EXISTS depth_tape_expiry_metadata ON depth_tape(received_at,id,bytes);`,
    );
  }
  setCapture(capture: DepthCapture) {
    this.capture = capture;
    this.checkpointAt.clear();
  }
  /** Capture a newly selected stream from its next verified update, without refreshing
   * an old book or forcing an execution-feed resubscription. */
  requestCheckpoint(symbol: string) {
    this.checkpointAt.delete(symbol);
  }
  /** Schedule a replay start in the local diagnostic ring. Never touch the
   * live subscription or publish another execution observation. */
  requestTapeSnapshot(symbol: string) {
    if (this.raw && this.symbols.includes(symbol)) this.tapeRequested.add(symbol);
  }
  private record(symbol: string, kind: string, value: unknown, now: number) {
    // Research capture must never throw into the price/execution feed.
    try {
      this.capture?.(symbol, kind, value, now);
      for (const observer of this.observers) observer(symbol, kind, value, now);
    } catch {
      this.failures++;
    }
    this.enqueue(symbol, kind, value, now);
  }
  private enqueue(symbol: string, kind: string, value: unknown, now: number) {
    if (!this.raw) return;
    const payload = JSON.stringify(value),
      bytes = Buffer.byteLength(payload);
    if (bytes > MAX_BYTES || this.queue.length >= 2000) {
      this.dropped++;
      return;
    }
    this.queue.push([now, symbol, kind, payload, bytes]);
  }
  setSymbols(symbols: string[]) {
    const wanted = new Set(symbols);
    for (const s of this.symbols)
      if (!wanted.has(s)) {
        this.books.delete(s);
        this.tapeRequested.delete(s);
        this.lastRetry.delete(s);
      }
    this.symbols.splice(0, this.symbols.length, ...wanted);
  }
  invalidateSymbols(symbols: string[], now = Date.now()) {
    for (const s of symbols) {
      this.books.delete(s);
      this.record(s, 'gap', { why: 'connection unavailable' }, now);
    }
  }
  observedAt(symbol: string) {
    return this.books.get(symbol)?.at ?? null;
  }
  private invalid(symbol: string, why: string, now: number) {
    this.books.delete(symbol);
    this.failures++;
    this.record(symbol, 'gap', { why }, now);
    if (now - (this.lastRetry.get(symbol) ?? 0) >= 5000) {
      this.lastRetry.set(symbol, now);
      this.retry(symbol);
    }
  }
  disconnect(now = Date.now()) {
    for (const s of this.symbols) {
      this.books.delete(s);
      this.record(s, 'gap', { why: 'disconnect or restart' }, now);
    }
  }
  onDepth(m: any, now = Date.now()) {
    const symbol = String(m.sy ?? m.symbol ?? '');
    if (!this.symbols.includes(symbol)) return;
    if (m.action === 'error') {
      this.invalid(symbol, 'exchange snapshot error', now);
      return;
    }
    if (
      !['snapshot', 'update'].includes(m.action) ||
      !Number.isSafeInteger(m.seq) ||
      !Number.isInteger(m.cs) ||
      !Array.isArray(m.a) ||
      !Array.isArray(m.b)
    ) {
      this.invalid(symbol, 'invalid envelope', now);
      return;
    }
    const old = this.books.get(symbol);
    if (m.action === 'update' && (!old || m.seq !== old.seq + 1)) {
      this.invalid(symbol, 'sequence gap', now);
      return;
    }
    const book: Book =
      m.action === 'snapshot'
        ? { at: now, exchangeAt: toMs(m.ts, 0), seq: m.seq, asks: new Map(), bids: new Map() }
        : old!;
    for (const [rows, side] of [
      [m.a, book.asks],
      [m.b, book.bids],
    ] as const)
      for (const pair of rows) {
        if (
          !Array.isArray(pair) ||
          pair.length !== 2 ||
          !Number.isFinite(Number(pair[0])) ||
          !(Number(pair[0]) > 0) ||
          !Number.isFinite(Number(pair[1])) ||
          Number(pair[1]) < 0
        ) {
          this.invalid(symbol, 'invalid level', now);
          return;
        }
        const [p, q] = pair.map(String);
        if (Number(q) === 0) side.delete(Number(p));
        else side.set(Number(p), [p, q]);
        if (side.size > MAX_LEVELS) {
          this.invalid(symbol, 'depth exceeds memory cap', now);
          return;
        }
      }
    const asks = [...book.asks.entries()].sort((a, b) => a[0] - b[0]),
      bids = [...book.bids.entries()].sort((a, b) => b[0] - a[0]);
    const encode = (v: typeof asks) =>
      v
        .slice(0, 10)
        .map(([, x]) => x.join(':'))
        .join(',');
    if (
      (asks.length && bids.length && asks[0][0] <= bids[0][0]) ||
      crc32(encode(asks) + '|' + encode(bids)) !== m.cs >>> 0
    ) {
      this.invalid(symbol, 'checksum or crossed book', now);
      return;
    }
    if (!toMs(m.ts, 0) || Math.abs(now - toMs(m.ts, 0)) > 10000) {
      this.invalid(symbol, 'stale depth', now);
      return;
    }
    book.seq = m.seq;
    book.at = now;
    book.exchangeAt = toMs(m.ts, 0);
    // Reuse the exact ordering already validated by the checksum. Readers still
    // receive independent copies and apply both observation clocks every time.
    book.order = { asks, bids };
    book.sorted = undefined;
    this.books.set(symbol, book);
    this.record(symbol, m.action, m, now);
    // The next validated update has the original exchange clock and checksum.
    // A real snapshot already gives the tape a restart point.
    if (this.tapeRequested.delete(symbol) && m.action === 'update') {
      this.enqueue(
        symbol,
        'snapshot',
        {
          sy: symbol,
          action: 'snapshot',
          seq: book.seq,
          ts: m.ts,
          cs: m.cs,
          a: asks.map(([, v]) => v),
          b: bids.map(([, v]) => v),
          diagnosticCheckpoint: true,
        },
        now,
      );
    }
    if (this.capture && (m.action === 'snapshot' || now - (this.checkpointAt.get(symbol) ?? 0) >= 60000)) {
      // A checkpoint is the verified book AFTER this event; never assign it an earlier receipt time.
      try {
        const checkpoint = (symbol: string, kind: string, payload: unknown, at: number) => {
          this.capture?.(symbol, kind, payload, at);
          for (const observer of this.observers) observer(symbol, kind, payload, at);
        };
        checkpoint(
          symbol,
          'checkpoint',
          {
            sy: symbol,
            action: 'snapshot',
            seq: book.seq,
            ts: book.exchangeAt * 1000,
            a: asks.map(([, v]) => v),
            b: bids.map(([, v]) => v),
            cs: m.cs,
          },
          now,
        );
        this.checkpointAt.set(symbol, now);
      } catch {
        this.failures++;
      }
    }
  }
  private freshBook(symbol: string, now: number, maxAgeMs: number) {
    const book = this.books.get(symbol);
    if (
      !book ||
      !Number.isFinite(now) ||
      !(maxAgeMs > 0) ||
      !Number.isFinite(maxAgeMs) ||
      [book.at, book.exchangeAt].some((t) => !Number.isFinite(t) || t <= 0 || t > now || now - t > maxAgeMs)
    )
      return null;
    return book;
  }
  /** Small public display snapshot. Read the already validated ordering without cloning the full book. */
  displayedLevels(symbol: string, now: number) {
    const b = this.freshBook(symbol, now, 5000);
    if (!b?.order || !b.order.bids.length || !b.order.asks.length) return null;
    const top = (side: NonNullable<Book['order']>['bids']) =>
      side.slice(0, 20).map(([price, size]) => ({ price, size: Number(size[1]) }));
    return { receivedAt: b.at, exchangeAt: b.exchangeAt, bids: top(b.order.bids), asks: top(b.order.asks) };
  }
  /** Causal, detached research view. No book is backdated across a gap or an observation. */
  bookAt(symbol: string, now: number, maxAgeMs = 1000, limit?: number) {
    const b = this.freshBook(symbol, now, maxAgeMs);
    if (!b) return null;
    // The ETH observer consumes ten levels. Never populate the execution cache with a truncated book.
    if (limit !== undefined) {
      if (!Number.isSafeInteger(limit) || limit < 1 || !b.order) return null;
      const top = (side: NonNullable<Book['order']>['bids']) =>
        side.slice(0, limit).map(([price, v]) => ({ price, size: Number(v[1]) }));
      return {
        receivedAt: b.at,
        exchangeAt: b.exchangeAt,
        seq: b.seq,
        bids: top(b.order.bids),
        asks: top(b.order.asks),
      };
    }
    b.sorted ??= {
      asks: b.order!.asks.map(([price, v]) => ({ price, size: Number(v[1]) })),
      bids: b.order!.bids.map(([price, v]) => ({ price, size: Number(v[1]) })),
    };
    const levels = (side: Array<{ price: number; size: number }>) => side.map((v) => ({ ...v }));
    return {
      receivedAt: b.at,
      exchangeAt: b.exchangeAt,
      seq: b.seq,
      bids: levels(b.sorted!.bids),
      asks: levels(b.sorted!.asks),
    };
  }
  onTrade(t: WsTrade, now = Date.now()) {
    if (this.symbols.includes(t.symbol)) this.record(t.symbol, 'trade', t, now);
  }
  flush(now = Date.now()) {
    if (this.flushing) throw new Error('await depth drain before synchronous flush');
    if (this.dropped) {
      this.queue.unshift([now, '*', 'gap', JSON.stringify({ dropped: this.dropped }), 64]);
      this.dropped = 0;
    }
    const batch = this.queue;
    this.queue = [];
    try {
      this.db.transaction(() => {
        for (const row of batch)
          this.db.run(
            'INSERT INTO depth_tape(received_at,symbol,kind,payload,bytes) VALUES(?,?,?,?,?)',
            ...row,
          );
        this.db.run(
          'DELETE FROM depth_tape WHERE received_at<? OR id<=(SELECT max(id)-50000 FROM depth_tape)',
          now - 86400000,
        );
        const size = this.db.get<any>('SELECT coalesce(sum(bytes),0) n FROM depth_tape')!.n;
        if (size > 32 * 1024 * 1024) {
          const rows = this.db.all<any>('SELECT id,bytes FROM depth_tape ORDER BY id');
          let left = size,
            cut = 0;
          for (const r of rows) {
            if (left <= 24 * 1024 * 1024) break;
            left -= r.bytes;
            cut = r.id;
          }
          if (cut) this.db.run('DELETE FROM depth_tape WHERE id<=?', cut);
        }
      });
    } catch (e) {
      this.dropped += batch.length;
      throw e;
    }
  }
  /** Same retained rows as flush(), but release the writer lock and event loop between
   * bounded diagnostic-only batches. No transaction remains open across a yield. */
  flushCooperative(now = Date.now(), sink: DepthSink = this): Promise<void> {
    if (this.flushing) return this.flushing;
    this.flushing = this.flushSteps(now, sink).finally(() => {
      this.flushing = undefined;
    });
    return this.flushing;
  }
  async drained(): Promise<void> {
    await this.flushing;
  }
  private async flushSteps(now: number, sink: DepthSink) {
    const dropped = this.dropped,
      accepted = this.queue.length;
    if (this.dropped) {
      this.queue.unshift([now, '*', 'gap', JSON.stringify({ dropped: this.dropped }), 64]);
      this.dropped = 0;
    }
    const batch = this.queue;
    this.queue = [];
    let committed = false;
    try {
      await sink.writeBatch(batch, now, () => {
        committed = true;
      });
    } catch (e) {
      if (!committed) this.dropped += dropped + accepted;
      throw e;
    }
  }
  async writeBatch(
    batch: DepthRow[],
    now: number,
    committed: () => void,
    betweenDeletes?: () => Promise<void>,
  ) {
    const turn = () => new Promise<void>((resolve) => setImmediate(resolve));
    // Only a confirmed insert can distinguish failed retention from a lost batch.
    if (batch.length)
      this.db.transaction(() => {
        for (const row of batch)
          this.db.run(
            'INSERT INTO depth_tape(received_at,symbol,kind,payload,bytes) VALUES(?,?,?,?,?)',
            ...row,
          );
      });
    committed();
    await turn();
    const max = this.db.get<{ n: number | null }>('SELECT max(id) n FROM depth_tape')!.n;
    if (max !== null) {
      const expired = this.db.all<{ id: number; bytes: number }>(
        'SELECT id,bytes FROM depth_tape INDEXED BY depth_tape_expiry_metadata WHERE received_at<? UNION SELECT id,bytes FROM depth_tape WHERE id<=? ORDER BY id',
        now - 86400000,
        max - 50000,
      );
      await this.deleteChunks(expired, betweenDeletes ?? turn);
    }
    const size = this.db.get<{ n: number }>('SELECT coalesce(sum(bytes),0) n FROM depth_tape')!.n;
    if (size > 32 * 1024 * 1024) {
      const rows = this.db.all<{ id: number; bytes: number }>('SELECT id,bytes FROM depth_tape ORDER BY id');
      let left = size;
      const expired = [];
      for (const row of rows) {
        if (left <= 24 * 1024 * 1024) break;
        left -= row.bytes;
        expired.push(row);
      }
      await this.deleteChunks(expired, betweenDeletes ?? turn);
    }
  }
  private async deleteChunks(rows: Array<{ id: number; bytes: number }>, turn: () => Promise<void>) {
    let ids: number[] = [],
      bytes = 0;
    const remove = () => {
      this.db.run('DELETE FROM depth_tape WHERE id IN (' + ids.map(() => '?').join(',') + ')', ...ids);
      ids = [];
      bytes = 0;
    };
    for (const row of rows) {
      if (ids.length && (bytes + row.bytes > 256 * 1024 || ids.length >= 64)) {
        remove();
        await turn();
      }
      ids.push(row.id);
      bytes += row.bytes;
    }
    if (ids.length) {
      remove();
      await turn();
    }
  }
  summary(now = Date.now()) {
    return {
      books: this.symbols.map((symbol) => ({
        symbol,
        at: this.books.get(symbol)?.at ?? null,
        valid: this.books.has(symbol),
        fresh: this.books.has(symbol) && now - this.books.get(symbol)!.at <= 10000,
      })),
      gaps: this.db.all<any>(
        "SELECT symbol,count(*) n,max(received_at) lastAt FROM depth_tape WHERE kind='gap' GROUP BY symbol",
      ),
      symbols: this.symbols,
      validBooks: [...this.books.keys()],
      failures: this.failures,
      queued: this.queue.length,
      droppedPending: this.dropped,
      retention: '24h / 50k events / 32MiB payload ring; replay starts at first retained snapshot',
      stored: this.db.get<any>(
        'SELECT count(*) n,min(received_at) oldest,max(received_at) newest,sum(bytes) bytes FROM depth_tape',
      ),
    };
  }
}
