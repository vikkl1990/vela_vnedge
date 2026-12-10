import type { ChartObservation } from '../../../shared/chartVerification'
import type { ScriptRun, TimelineMark } from '@luxalgo/vela'
import { useState, type ReactNode } from 'react'
import { ChipSelect } from '../components/kit'
import { DELTA_TIMEFRAMES } from '../lib/timeframes'
import { useFrameSync } from './useFrameSync'
import type { AuthorLedger } from './tradeComparison'
import { VelaChart, type ChartScript } from './VelaChart'
import type { PositionOverlay } from './positionOverlay'
import type { ScriptLifecycleOverlay } from './scriptLifecycle'

/**
 * One market on several timeframes at once, every frame drawing the same scripts, so a scanner's
 * drawing can be read across the frames it is traded on. Each frame is its own Vela instance
 * (its own data and its own Pine run). The user can select every supported timeframe.
 */
export function ChartFrames({
  symbol,
  tfs,
  scripts,
  positionOverlay,
  scriptLifecycleByFrame,
  tickSize,
  onScriptError,
  onScriptReady,
  onScriptRun,
  captureLedger,
  onAuthorLedger,
  onSignalCheck,
  marksByFrame,
  height = '100%',
  marks,
  positionBadge,
}: {
  symbol: string
  tfs: string[]
  scripts: ChartScript[]
  positionOverlay?: PositionOverlay | null
  /** Each frame draws the script lifecycle replayed on its own timeframe. */
  scriptLifecycleByFrame?: Record<string, ScriptLifecycleOverlay>
  tickSize?: number
  height?: number | string
  marks?: TimelineMark[]
  marksByFrame?: Record<string, TimelineMark[]>
  captureLedger?: boolean
  onSignalCheck?: (observation: ChartObservation) => void
  onAuthorLedger?: (ledger: AuthorLedger) => void
  positionBadge?: ReactNode
  onScriptError?: (id: string, err: Error) => void
  onScriptReady?: (id: string) => void
  onScriptRun?: (tf: string, run: ScriptRun) => void
}) {
  const { register, controls } = useFrameSync(tfs)
  const cols = tfs.length <= 1 ? 1 : 2
  return (
    <div style={{ height, display: 'flex', flexDirection: 'column', minHeight: 0 }}>
      {controls}
      <div
        className="chart-frames"
        style={{ gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))`, flex: 1, minHeight: 0 }}
      >
        {tfs.map((tf) => (
          <div key={tf} className="chart-frame" style={{ position: 'relative' }}>
            {positionBadge}
            <span className="chart-frame-tag mono">
              {symbol} · {tf}
            </span>
            <VelaChart
              onSignalCheck={onSignalCheck}
              marks={marksByFrame?.[tf] ?? marks}
              captureLedger={captureLedger}
              onAuthorLedger={onAuthorLedger}
              symbol={symbol}
              tf={tf}
              height="100%"
              scripts={scripts}
              positionOverlay={positionOverlay}
              scriptLifecycle={scriptLifecycleByFrame?.[tf]}
              tickSize={tickSize}
              onScriptError={onScriptError}
              onScriptReady={onScriptReady}
              onChartReady={(c) => register(tf, c)}
              onScriptRun={(r) => onScriptRun?.(tf, r)}
            />
          </div>
        ))}
      </div>
    </div>
  )
}

/** Any non-empty selection of supported timeframes, in chart order. */
export function FramePicker({ value, onChange }: { value: string[]; onChange: (tfs: string[]) => void }) {
  const [warn, setWarn] = useState('')
  return (
    <span className="row gap">
      <ChipSelect
        label="Frames"
        options={[...DELTA_TIMEFRAMES]}
        value={value}
        onChange={(v) => {
          const ordered = DELTA_TIMEFRAMES.filter((t) => v.includes(t))
          if (ordered.length < 1) {
            setWarn('keep one frame')
            return
          }
          setWarn('')
          onChange(ordered)
        }}
        emptyLabel="no frames"
      />
      {warn && <span className="muted small">{warn}</span>}
    </span>
  )
}
