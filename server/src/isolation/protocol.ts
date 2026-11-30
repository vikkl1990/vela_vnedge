/** Private runtime mirror. It is never an order inbox, evidence source, or trading authority. */
export const FRAME_BYTES = 256 * 1024;
export const MIRROR_QUEUE_BYTES = 2 * 1024 * 1024;
export const MIRROR_STALE_MS = 5000;
export interface EngineFrame {
  version: 1;
  generation: string;
  sequence: number;
  at: number;
  kind: 'config' | 'state' | 'price' | 'quote' | 'funding' | 'candle' | 'depth' | 'invalidate' | 'event';
  data: any;
}
