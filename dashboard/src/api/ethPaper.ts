import type { Candle, Order, Side, Signal } from './types'

export interface EthLiveCell {
  scannerId: string
  source: 'live' | 'warm' | 'recovered' | 'superseded' | 'expired' | 'overload' | 'failed' | null
  completedAt: number | null
  quiet?: string | null
  decisions: Signal[]
  contexts?: Signal[]
  lastFill:
    | (Pick<Order, 'id' | 'at' | 'scannerId' | 'positionId' | 'price' | 'qty' | 'reason'> & {
        fee: number | null
      })
    | null
}

export interface EthLiveBoard {
  at: number
  tf: string
  closeAt: number
  rows: EthLiveCell[]
}

export interface EthPaperQuery {
  date: string
  tf?: string
  scanner?: string
}

export interface EthReportPage<T> {
  rows: T[]
  truncated: boolean
}

export interface EthGateReceipt {
  id: number
  at: number
  scannerId: string
  tf: string
  side: Side
  stage: string
  reason: string
  signalId: number | null
}

export interface EthPaperFill extends Order {
  scannerName: string
  tf: string
  positionStatus: string
  entryEvidence: string | null
  role: string | null
  accountingPending: 0 | 1
  notional: number
  feeBeforeOffer: number | null
  feeDiscount: number | null
  feeWaived: boolean | null
}

export interface EthMarketFrames {
  at: number
  frames: { tf: string; bars: Candle[] }[]
}
export interface EthDisplayDepth {
  at: number
  book: {
    receivedAt: number
    exchangeAt: number
    bids: { price: number; size: number }[]
    asks: { price: number; size: number }[]
  } | null
}
export interface EthPaperAllocation {
  scannerId: string
  name: string
  tf: string
  scheduled: boolean
  held: string | null
  paused: boolean
}

export interface EthFeeSchedule {
  source: 'delta-product' | 'configured-fallback'
  makerPct: number
  takerPct: number
  taxPct: number
  makerWithTaxPct: number
  takerWithTaxPct: number
  liquidationPct: number | null
  liquidationWithTaxPct: number | null
  offer: 'disabled' | 'enrollment-recorded' | 'exchange-verified' | 'unverified-full-fees'
  offerEffectiveFrom: number | null
  windowMinutes: number | null
}
