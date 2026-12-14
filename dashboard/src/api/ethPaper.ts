import type { Candle, Order, Side } from './types'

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
