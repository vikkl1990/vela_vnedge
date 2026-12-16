import { deflateRawSync, inflateRawSync } from 'node:zlib';
import type { EthWatchSnapshot } from '../../../shared/ethSetupWatch.ts';

// Keep optional diagnostics within the existing 256 KiB state frame. The
// flat list contains many repeated timestamps, prices and scanner names.
// Pack once per mirror heartbeat, never in a trade listener.
type Packet = Omit<EthWatchSnapshot, 'willy'> & { priceWatches?: string };
const maxBytes = 1024 * 1024;
export function packSetups(s: EthWatchSnapshot | undefined): Packet | undefined {
  if (!s) return;
  const { willy, ...state } = s;
  if (!willy) return state;
  try {
    const json = JSON.stringify(willy);
    if (Buffer.byteLength(json) > maxBytes) return state;
    const wire = deflateRawSync(json, { level: 1 });
    if (wire.length <= 48000) return { ...state, priceWatches: wire.toString('base64') };
  } catch {
    /* An optional view cannot disconnect the trading mirror. */
  }
  return state;
}
export function unpackSetups(packet: Packet | undefined): EthWatchSnapshot | undefined {
  if (!packet) return;
  const { priceWatches, ...state } = packet;
  if (priceWatches && priceWatches.length <= 64000)
    try {
      const willy = JSON.parse(
        inflateRawSync(Buffer.from(priceWatches, 'base64'), { maxOutputLength: maxBytes }).toString(),
      );
      if (Array.isArray(willy.cells) && Array.isArray(willy.recent)) return { ...state, willy };
    } catch {
      /* Wait for the next complete snapshot. */
    }
  return state;
}
