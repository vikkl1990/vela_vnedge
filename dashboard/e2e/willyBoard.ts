import { WILLY_CONTRACTS } from '../../shared/willyContracts'
import type { WillyBoard, WillyBoardScript, WillyBoardSignal } from '../src/api/types'

/** A mocked GET /api/chart/willy-board answer: every publication, the named ones with the given state. */
export function willyBoard(
  tf: string,
  named: Record<string, Partial<WillyBoardScript>>,
  queue = { running: false, waiting: 0 },
): WillyBoard {
  for (const name of Object.keys(named))
    if (!WILLY_CONTRACTS.some((c) => c.name === name)) throw new Error(`No Willy contract named ${name}`)
  return {
    symbol: 'ETHUSD',
    tf,
    at: Date.now(),
    queue,
    scripts: [...WILLY_CONTRACTS]
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((c) => ({
        publication: c.publication,
        name: c.name,
        role: c.role,
        scannerId: null,
        reader: null,
        state: 'unsupported' as const,
        reason: 'No runnable registered source.',
        through: null,
        bars: 0,
        entries: 0,
        latest: null,
        ...(named[c.name]
          ? { scannerId: c.scannerIds[0], reader: 'configured' as const, reason: null, ...named[c.name] }
          : {}),
      })),
  }
}

export const boardSignal = (
  side: 'long' | 'short',
  minutesAgo: number,
  patch: Partial<WillyBoardSignal> = {},
): WillyBoardSignal => ({
  side,
  // Half a minute inside the minute, so the age shown does not tip over while the test runs.
  time: Date.now() - minutesAgo * 60_000 - 30_000,
  price: 3401.5,
  stop: 3390.25,
  targets: [3411, 3421, 3431],
  score: null,
  label: '',
  outcome: null,
  ...patch,
})
