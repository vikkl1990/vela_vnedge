import { createHmac } from 'node:crypto';
import { productFees, type ProductFees } from '../paper/productFees.ts';
import { logger } from '../log.ts';
import { registerProductSpecs } from '../markets/classes.ts';

const log = logger.scoped('delta.rest');

export const DELTA_INDIA_PROD = 'https://api.india.delta.exchange';
export const DELTA_INDIA_TESTNET = 'https://cdn-ind.testnet.deltaex.org';

/** Only an explicit business rejection proves an order was not accepted. */
export class DeltaRequestError extends Error {
  readonly definitive: boolean;
  readonly status: number;
  readonly code: string | null;
  constructor(message: string, status: number, code: string | null) {
    super(message);
    this.name = 'DeltaRequestError';
    this.status = status;
    this.code = code;
    this.definitive =
      status >= 400 &&
      status < 500 &&
      ![408, 429].includes(status) &&
      !!code &&
      !['bad_json', 'offset_by_reduce_only'].includes(code);
  }
}

export interface DeltaCandle {
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}
export interface DeltaProduct {
  id: number;
  symbol: string;
  description: string;
  contract_type: string;
  state: string;
  tick_size: string;
  contract_value: string;
  underlying_asset?: { symbol: string };
  quoting_asset?: { symbol: string };
  /** Percent of notional: initial margin sets the maximum leverage (100 / initial), maintenance sets the liquidation distance. */
  trading_status?: string;
  initial_margin?: string;
  maintenance_margin?: string;
  max_leverage_notional?: string;
  taker_commission_rate?: string;
  maker_commission_rate?: string;
  /** Delta's own market tags (`meme`, `ai`, `defi`, `layer_1`, `xStock`, `metal`…) and `top_tag` (`tradfi`): the asset classes read them. */
  product_specs?: { tags?: string[] | null; top_tag?: string | null } | null;
}

/**
 * The market facts sizing needs, from a product record. Delta India's margins differ by market:
 * 0.25% maintenance and 200× on BTC/ETH, 1% and 50× on FIL, 2.5% and 20× on most alts. A flat
 * 0.5% and 50× (the config's fallback) put an alt's modelled liquidation two percent further from
 * the entry than the exchange's, which is most of the buffer between the stop and liquidation.
 */
export function marketSpec(p: DeltaProduct | undefined): {
  contractValue: number;
  tickSize: number;
  maintenanceMarginPct?: number;
  maxLeverage?: number;
  productFees?: ProductFees;
} {
  const maint = Number(p?.maintenance_margin),
    init = Number(p?.initial_margin),
    fees = productFees(p);
  return {
    contractValue: Number(p?.contract_value ?? 0.001),
    tickSize: Number(p?.tick_size ?? 0.5),
    ...(Number.isFinite(maint) && maint > 0 ? { maintenanceMarginPct: maint } : {}),
    ...(Number.isFinite(init) && init > 0 ? { maxLeverage: Math.floor(100 / init) } : {}),
    ...(fees ? { productFees: fees } : {}),
  };
}
export interface DeltaTicker {
  symbol: string;
  product_id: number;
  close: number;
  mark_price: string;
  spot_price?: string;
  open?: number;
  high?: number;
  low?: number;
  volume?: number;
  turnover_usd?: number;
  mark_change_24h?: string;
  tick_size?: string;
  contract_value?: string;
  description?: string;
  timestamp?: number;
  contract_type?: string;
  /** Open interest in USD, its six-hour change, and the current funding rate (percent per interval). */
  oi_value_usd?: string;
  oi_change_usd_6h?: string;
  funding_rate?: string;
}

export interface DeltaRestOptions {
  baseUrl?: string;
  apiKey?: string;
  apiSecret?: string;
  userAgent?: string;
  timeoutMs?: number;
}

/** Thin, dependency-free Delta Exchange (India) REST client. Public endpoints need no keys. */
export class DeltaRest {
  readonly baseUrl: string;
  private apiKey?: string;
  private apiSecret?: string;
  private ua: string;
  private timeoutMs: number;
  private productCache: Map<string, DeltaProduct> | null = null;
  private productCacheAt = 0;
  private productLoad: Promise<Map<string, DeltaProduct>> | null = null;

  constructor(opts: DeltaRestOptions = {}) {
    this.baseUrl = (opts.baseUrl || DELTA_INDIA_PROD).replace(/\/$/, '');
    this.apiKey = opts.apiKey;
    this.apiSecret = opts.apiSecret;
    this.ua = opts.userAgent || 'vnedge-bot/0.1';
    this.timeoutMs = opts.timeoutMs ?? 15_000;
  }

  get hasAuth(): boolean {
    return Boolean(this.apiKey && this.apiSecret);
  }

  private sign(method: string, path: string, query: string, body: string, ts: string): string {
    const prehash = method + ts + path + query + body;
    return createHmac('sha256', this.apiSecret!).update(prehash).digest('hex');
  }

  async request<T = any>(
    method: 'GET' | 'POST' | 'PUT' | 'DELETE',
    path: string,
    opts: {
      query?: Record<string, any>;
      body?: any;
      auth?: boolean;
      retries?: number;
      timeoutMs?: number;
      raw?: boolean;
    } = {},
  ): Promise<T> {
    const qs = opts.query
      ? '?' +
        new URLSearchParams(
          Object.entries(opts.query)
            .filter(([, v]) => v !== undefined && v !== null)
            .map(([k, v]) => [k, String(v)]),
        ).toString()
      : '';
    const bodyStr = opts.body ? JSON.stringify(opts.body) : '';
    const headers: Record<string, string> = {
      'User-Agent': this.ua,
      'Content-Type': 'application/json',
      Accept: 'application/json',
    };
    const retries = opts.retries ?? (method === 'GET' ? 2 : 0);
    let lastErr: unknown;
    for (let attempt = 0; attempt <= retries; attempt++) {
      if (opts.auth) {
        if (!this.hasAuth) throw new Error('Delta API key/secret not configured');
        const ts = String(Math.floor(Date.now() / 1000));
        headers['api-key'] = this.apiKey!;
        headers['timestamp'] = ts;
        headers['signature'] = this.sign(method, path, qs, bodyStr, ts);
      }
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), opts.timeoutMs ?? this.timeoutMs);
      try {
        const res = await fetch(this.baseUrl + path + qs, {
          method,
          headers,
          body: bodyStr || undefined,
          signal: ctrl.signal,
          redirect: 'error',
        });
        const text = await res.text();
        let json: any;
        try {
          json = JSON.parse(text);
        } catch {
          json = { success: false, error: { code: 'bad_json', message: text.slice(0, 200) } };
        }
        if (res.status === 429) {
          lastErr = new DeltaRequestError('Delta rate limited', 429, 'rate_limit');
          if (attempt >= retries) throw lastErr;
          const header = res.headers.get('X-RATE-LIMIT-RESET');
          const resetMs = header === null ? NaN : Number(header);
          await sleep(Number.isFinite(resetMs) && resetMs >= 0 ? resetMs : 1000 * (attempt + 1));
          continue;
        }
        if (!res.ok || json?.success === false) {
          const msg = `Delta ${method} ${path} → ${res.status} ${JSON.stringify(json?.error ?? json).slice(0, 300)}`;
          if (res.status >= 500 && attempt < retries) {
            lastErr = new Error(msg);
            await sleep(500 * (attempt + 1));
            continue;
          }
          throw new DeltaRequestError(
            msg,
            res.status,
            typeof json?.error?.code === 'string' ? json.error.code : null,
          );
        }
        return (opts.raw ? json : (json.result ?? json)) as T;
      } catch (e: any) {
        lastErr = e;
        if (e?.name === 'AbortError' || /fetch failed|ECONNRESET|ETIMEDOUT/.test(String(e?.message))) {
          if (attempt < retries) {
            await sleep(500 * (attempt + 1));
            continue;
          }
        }
        throw e;
      } finally {
        clearTimeout(timer);
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
  }

  // ---- public market data ----

  /** Last public catalogue observation; synchronous policy resolution never performs network IO. */
  cachedProduct(symbol: string): DeltaProduct | undefined {
    return this.productCache?.get(symbol);
  }

  /** Perpetual futures products (cached 10 min). */
  async products(force = false): Promise<Map<string, DeltaProduct>> {
    if (!force && this.productCache && Date.now() - this.productCacheAt < 600_000) return this.productCache;
    if (this.productLoad) return this.productLoad;
    const pending = this.loadProducts().finally(() => {
      if (this.productLoad === pending) this.productLoad = null;
    });
    this.productLoad = pending;
    return pending;
  }

  /** A recovery must not join a catalogue request started before its barrier. */
  async revalidateProducts(): Promise<Map<string, DeltaProduct>> {
    if (this.productLoad) {
      try {
        await this.productLoad;
      } catch {
        /* start a new observation */
      }
    }
    return this.products(true);
  }

  private async loadProducts(): Promise<Map<string, DeltaProduct>> {
    const map = new Map<string, DeltaProduct>();
    const cursors = new Set<string>();
    let after: string | undefined;
    // `meta.after` only exists on the raw envelope, so page with `raw: true` until it runs out.
    for (let page = 0; page < 20; page++) {
      const env = await this.request<any>('GET', '/v2/products', {
        query: { contract_types: 'perpetual_futures', states: 'live', page_size: 200, after },
        raw: true,
      });
      const list: DeltaProduct[] = env?.result;
      if (!Array.isArray(list) || list.some((p) => !p || typeof p.symbol !== 'string' || !p.symbol))
        throw new Error('Delta products: invalid response');
      for (const p of list) map.set(p.symbol, p);
      after = env?.meta?.after ?? undefined;
      if (!after) {
        log.debug(`products: ${map.size} live perpetuals`);
        this.productCache = map;
        this.productCacheAt = Date.now();
        registerProductSpecs(map.values());
        return map;
      }
      if (!list.length) throw new Error('Delta products: empty page with continuation cursor');
      if (cursors.has(after)) throw new Error('Delta products: repeated pagination cursor');
      cursors.add(after);
    }
    throw new Error('Delta products: pagination limit exceeded');
  }

  async product(symbol: string): Promise<DeltaProduct | undefined> {
    const m = await this.products();
    if (m.has(symbol)) return m.get(symbol);
    try {
      return await this.request<DeltaProduct>('GET', `/v2/products/${symbol}`);
    } catch {
      return undefined;
    }
  }

  async tickers(contractTypes = 'perpetual_futures'): Promise<DeltaTicker[]> {
    return this.request<DeltaTicker[]>('GET', '/v2/tickers', { query: { contract_types: contractTypes } });
  }

  /** Level-2 order book, `depth` levels a side; prices and sizes (in contracts) come back as strings. */
  async orderbook(
    symbol: string,
    depth = 25,
    options: { retries?: number; timeoutMs?: number } = {},
  ): Promise<{
    timestamp?: number | string;
    last_updated_at?: number | string;
    buy: Array<{ price: string; size: string | number }>;
    sell: Array<{ price: string; size: string | number }>;
  }> {
    return this.request<any>('GET', `/v2/l2orderbook/${symbol}`, { query: { depth }, ...options });
  }

  async ticker(symbol: string): Promise<DeltaTicker> {
    return this.request<DeltaTicker>('GET', `/v2/tickers/${symbol}`);
  }

  /**
   * Historical candles, ascending by time. `start`/`end` in epoch **seconds**.
   * Delta documents at most 2000 candles per call and newest-first; this pages backwards until `start`.
   */
  async candles(
    symbol: string,
    resolution: string,
    startSec: number,
    endSec: number,
    maxBars = 20_000,
    options: { retries?: number } = {},
  ): Promise<DeltaCandle[]> {
    const out: DeltaCandle[] = [];
    let end = endSec;
    for (let i = 0; i < 20 && end > startSec; i++) {
      const res = await this.request<DeltaCandle[]>('GET', '/v2/history/candles', {
        query: { symbol, resolution, start: startSec, end },
        retries: options.retries,
      });
      if (!Array.isArray(res) || res.length === 0) break;
      out.push(...res);
      const oldest = Math.min(...res.map((c) => c.time));
      if (oldest <= startSec || oldest >= end || out.length >= maxBars) break;
      end = oldest - 1;
    }
    const seen = new Set<number>();
    const nowSec = Math.floor(Date.now() / 1000);
    const list = out
      .filter(
        (c) =>
          c.time >= startSec &&
          c.time <= Math.min(endSec, nowSec) &&
          (seen.has(c.time) ? false : (seen.add(c.time), true)),
      )
      .sort((a, b) => a.time - b.time);
    log.debug(`candles ${symbol} ${resolution}: ${list.length} bars`);
    return list;
  }

  /** Fetch the most recent `bars` candles for a resolution. */
  async recentCandles(
    symbol: string,
    resolution: string,
    bars: number,
    tfSeconds: number,
  ): Promise<DeltaCandle[]> {
    // NOTE: a window that extends past "now" makes Delta return an empty placeholder candle for the
    // next period, so the window always ends at the current second and future bars are dropped.
    const end = Math.floor(Date.now() / 1000);
    const start = end - tfSeconds * (bars + 5);
    const list = await this.candles(symbol, resolution, start, end, bars + 10);
    return list.filter((c) => c.time <= end).slice(-bars);
  }

  // ---- authenticated (only used by the optional testnet executor) ----

  /** Complete bounded windows only. A truncated/repeating page must never advance reconciliation. */
  async accountHistory(kind: 'fills' | 'wallet', startMs: number, endMs: number): Promise<any[]> {
    if (
      !Number.isSafeInteger(startMs) ||
      !Number.isSafeInteger(endMs) ||
      startMs < 0 ||
      endMs <= startMs ||
      endMs - startMs > 86400000
    )
      throw Error('history window must be positive and at most one day');
    const path = kind === 'fills' ? '/v2/fills' : '/v2/wallet/transactions';
    const out: any[] = [],
      seen = new Set<string>(),
      cursors = new Set<string>();
    let after: string | undefined;
    for (let page = 0; page < 100; page++) {
      const env = await this.request<any>('GET', path, {
        auth: true,
        raw: true,
        query: { start_time: startMs * 1000, end_time: endMs * 1000, page_size: 50, after },
      });
      if (!Array.isArray(env?.result)) throw Error('invalid history response');
      for (const row of env.result) {
        if (row?.id === undefined || row.id === null) throw Error('history row missing id');
        const key = String(row.id);
        if (!seen.has(key)) {
          seen.add(key);
          out.push(row);
        }
      }
      const next = env.meta?.after;
      if (!next) return out;
      if (cursors.has(String(next))) throw Error('repeated history cursor');
      cursors.add(String(next));
      after = String(next);
    }
    throw Error('history pagination limit exceeded; shorten the window');
  }

  async wallet(): Promise<any> {
    return this.request('GET', '/v2/wallet/balances', { auth: true });
  }
  async positions(): Promise<any> {
    return this.request('GET', '/v2/positions/margined', { auth: true });
  }
  /** Real-time quantity for one product; the margined inventory can lag a fill. */
  async position(product_id: number): Promise<any> {
    if (!Number.isSafeInteger(product_id) || product_id <= 0) throw new Error('invalid position product_id');
    return this.request('GET', '/v2/positions', { auth: true, query: { product_id } });
  }
  async placeOrder(order: {
    product_id: number;
    size: number;
    side: 'buy' | 'sell';
    order_type: 'market_order' | 'limit_order';
    limit_price?: string;
    reduce_only?: boolean;
    client_order_id?: string;
    stop_order_type?: string;
    stop_price?: string;
    time_in_force?: string;
    post_only?: boolean;
  }): Promise<any> {
    return this.request('POST', '/v2/orders', { auth: true, body: order, retries: 0 });
  }
  async cancelAll(product_id: number): Promise<any> {
    return this.request('DELETE', '/v2/orders/all', { auth: true, body: { product_id }, retries: 0 });
  }
  /** Open (resting / untriggered) orders, optionally for one product. */
  async openOrders(product_id?: number): Promise<any[]> {
    const orders: any[] = [],
      cursors = new Set<string>();
    let after: string | undefined;
    for (let page = 0; page < 100; page++) {
      const env = await this.request<any>('GET', '/v2/orders', {
        auth: true,
        raw: true,
        query: { states: 'open,pending', product_ids: product_id, page_size: 200, after },
      });
      if (!Array.isArray(env?.result)) throw new Error('Delta open orders: invalid response');
      orders.push(...env.result);
      const next = env.meta?.after;
      if (!next) return orders;
      if (cursors.has(String(next))) throw new Error('Delta open orders: repeated pagination cursor');
      cursors.add(String(next));
      after = String(next);
    }
    throw new Error('Delta open orders: pagination limit exceeded');
  }
  async cancelOrder(id: number | string, product_id: number): Promise<any> {
    return this.request('DELETE', '/v2/orders', { auth: true, body: { id, product_id }, retries: 0 });
  }
  /** One order by exchange id — its state, unfilled size, average fill price and paid commission. */
  async order(id: number | string): Promise<any> {
    return this.request('GET', `/v2/orders/${id}`, { auth: true });
  }
  /** One order by the client order id this bot stamped on it: how an order sent before a crash is found again. */
  async orderByClientId(clientOrderId: string): Promise<any> {
    return this.request('GET', `/v2/orders/client_order_id/${encodeURIComponent(clientOrderId)}`, {
      auth: true,
    });
  }
  /** Decision 165: the order leverage of one product, which sets the margin and liquidation price of the next order on it. */
  async setLeverage(product_id: number, leverage: number): Promise<any> {
    return this.request('POST', `/v2/products/${product_id}/orders/leverage`, {
      auth: true,
      body: { leverage: String(leverage) },
      retries: 0,
    });
  }
  /** Edit a resting order in place (stop price, limit price, size) — no unprotected window between a cancel and a new order. */
  async editOrder(body: {
    id: number | string;
    product_id: number;
    stop_price?: string;
    limit_price?: string;
    size?: number;
  }): Promise<any> {
    return this.request('PUT', '/v2/orders', { auth: true, body, retries: 0 });
  }
}

function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}
