import http from 'node:http';
import { setImmediate as yieldToTransport, setTimeout as delay } from 'node:timers/promises';
import type { EngineFrame } from './protocol.ts';
import { FRAME_BYTES, MIRROR_STALE_MS } from './protocol.ts';

export const unavailable = (
  message = 'Execution state unavailable; retry after the reporting mirror reconnects',
) => Object.assign(new Error(message), { status: 503 });
/** Private, bounded transport. Operator commands are never automatically retried. */
export class EngineClient {
  private socket: string;
  private request: http.ClientRequest | null = null;
  private retry: ReturnType<typeof setTimeout> | null = null;
  private closed = false;
  private controls = 0;
  private generation = '';
  private sequence = 0;
  state: any = null;
  lastStateAt = 0;
  onFrame: (frame: EngineFrame) => void = () => {};
  constructor(socket: string) {
    this.socket = socket;
  }
  get fresh() {
    return !!this.state?.ready && Date.now() - this.lastStateAt < MIRROR_STALE_MS;
  }
  assertFresh() {
    if (!this.fresh) throw unavailable();
  }
  /** A long report may have queued fresh frames behind its CPU work. Drain real
   * transport input before judging freshness; never renew a frame's source clock. */
  async waitFresh(timeoutMs = 2000) {
    await yieldToTransport();
    const deadline = Date.now() + timeoutMs;
    while (!this.fresh && !this.closed && Date.now() < deadline) await delay(20);
    this.assertFresh();
  }
  async get(path: string, limit = 8 * 1024 * 1024): Promise<any> {
    const result = await this.send('GET', path, {}, undefined, 5000, limit);
    if (result.status !== 200) throw unavailable(`Execution mirror input unavailable (${result.status})`);
    return JSON.parse(result.body.toString('utf8'));
  }
  /** Startup only. The engine and this API are restarted together, so the control socket may not
   * be listening yet (or may answer 503 while execution recovers). Wait for it within a bound;
   * exiting here only made systemd restart the dashboard until execution was up. */
  async getWhenReady(path: string, timeoutMs = 120_000, intervalMs = 1000): Promise<any> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      try {
        return await this.get(path);
      } catch (error) {
        if (this.closed || Date.now() + intervalMs > deadline) throw error;
      }
      await delay(intervalMs);
    }
  }
  private send(
    method: string,
    path: string,
    headers: http.OutgoingHttpHeaders,
    body: Buffer | undefined,
    timeout: number,
    limit: number,
  ): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }> {
    return new Promise((resolve, reject) => {
      const req = http.request({ socketPath: this.socket, path, method, headers }, (res) => {
        let bytes = 0;
        const parts: Buffer[] = [];
        res.on('data', (chunk) => {
          bytes += chunk.length;
          if (bytes > limit) req.destroy(unavailable('Execution response exceeds reporting bound'));
          else parts.push(chunk);
        });
        res.on('end', () =>
          resolve({ status: res.statusCode ?? 502, headers: res.headers, body: Buffer.concat(parts) }),
        );
        res.on('error', reject);
      });
      req.on('error', () =>
        reject(unavailable('Execution command unavailable; check its journal before repeating it')),
      );
      req.setTimeout(timeout, () => req.destroy(unavailable()));
      req.end(body);
    });
  }
  async forward(req: http.IncomingMessage, res: http.ServerResponse, url: URL, body: unknown): Promise<void> {
    this.assertFresh();
    if (this.controls >= 4) throw unavailable('Execution control queue is full');
    const payload = req.method === 'GET' ? undefined : Buffer.from(JSON.stringify(body ?? {}));
    if (payload && payload.length > 1024 * 1024)
      throw Object.assign(new Error('command too large'), { status: 413 });
    this.controls++;
    try {
      const r = await this.send(
        req.method ?? 'GET',
        url.pathname + url.search,
        {
          cookie: req.headers.cookie ?? '',
          'content-type': 'application/json',
          ...(payload ? { 'content-length': payload.length } : {}),
        },
        payload,
        30000,
        8 * 1024 * 1024,
      );
      res.writeHead(r.status, {
        'Content-Type': String(r.headers['content-type'] ?? 'application/json'),
        'Cache-Control': 'no-store',
      });
      res.end(r.body);
    } finally {
      this.controls--;
    }
  }
  start() {
    this.closed = false;
    this.connect();
  }
  private connect() {
    if (this.closed) return;
    const req = http.get({ socketPath: this.socket, path: '/internal/stream' }, (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        req.destroy();
        return;
      }
      let carry = Buffer.alloc(0);
      res.on('data', (chunk: Buffer) => {
        carry = Buffer.concat([carry, chunk]);
        let end: number;
        while ((end = carry.indexOf(10)) >= 0) {
          if (end > FRAME_BYTES) {
            req.destroy();
            return;
          }
          const line = carry.subarray(0, end);
          carry = carry.subarray(end + 1);
          try {
            const frame: EngineFrame = JSON.parse(line.toString('utf8'));
            if (frame.version !== 1 || !Number.isSafeInteger(frame.sequence)) throw Error('bad envelope');
            if (frame.generation !== this.generation) {
              this.generation = frame.generation;
              this.sequence = 0;
              this.state = null;
              this.lastStateAt = 0;
            }
            if (frame.sequence <= this.sequence) throw Error('out of order mirror');
            this.sequence = frame.sequence;
            if (frame.kind === 'state') {
              this.state = frame.data;
              this.lastStateAt = frame.at;
            }
            this.onFrame(frame);
          } catch {
            req.destroy();
            return;
          }
        }
        if (carry.length > FRAME_BYTES) req.destroy();
      });
      res.on('error', () => req.destroy());
      res.on('end', () => req.destroy());
    });
    this.request = req;
    req.on('error', () => {});
    req.on('close', () => {
      if (this.request !== req) return;
      this.request = null;
      this.lastStateAt = 0;
      if (!this.closed) {
        this.retry = setTimeout(() => this.connect(), 1000);
        this.retry.unref();
      }
    });
  }
  close() {
    this.closed = true;
    if (this.retry) clearTimeout(this.retry);
    this.request?.destroy();
    this.request = null;
    this.lastStateAt = 0;
  }
}
