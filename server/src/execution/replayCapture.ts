import type { EventEmitter } from 'node:events';
import type { DepthRecorder } from './depthRecorder.ts';
import type { FocusedReplay } from '../research/focusedReplay.ts';

/** Capture the actual execution recorder, including its provenance and invalidations.
 * The independent advisory socket never substitutes for an execution book. */
export function wireExecutionReplay({
  feed,
  candles,
  depth,
  replay,
}: {
  feed: EventEmitter;
  candles: EventEmitter;
  depth: DepthRecorder;
  replay: Pick<FocusedReplay, 'record' | 'captures' | 'captureVersion'>;
}): () => void {
  let executionEpoch = 0;
  const captured = new Map<string, number>();
  const connection = ({ connected }: { connected: boolean }) => {
    if (connected) executionEpoch++;
    captured.clear();
    replay.record('*', 'connection', { connected, executionEpoch }, Date.now(), 'execution-feed');
  };
  feed.on('status', connection);
  depth.setCapture((symbol, kind, payload, at) => {
    if (!replay.captures(symbol)) {
      captured.delete(symbol);
      return;
    }
    if (captured.get(symbol) !== replay.captureVersion) {
      depth.requestCheckpoint(symbol);
      captured.set(symbol, replay.captureVersion);
    }
    replay.record(
      symbol,
      kind,
      { ...(payload as Record<string, unknown>), executionEpoch },
      at,
      'maker-execution-depth',
    );
  });
  const listeners = (['observation', 'revision', 'closed'] as const).map((kind) => {
    const listener = (event: { symbol: string; receivedAt?: number }) =>
      replay.record(
        event.symbol,
        `candle_${kind}`,
        event,
        event.receivedAt ?? Date.now(),
        'execution-candles',
      );
    candles.on(kind, listener);
    return { kind, listener };
  });
  return () => {
    feed.off('status', connection);
    for (const { kind, listener } of listeners) candles.off(kind, listener);
    depth.setCapture(() => {});
  };
}
