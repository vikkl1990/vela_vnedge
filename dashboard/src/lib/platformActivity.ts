import type { Desk } from '../../../shared/meme'
import type { EthDeskView, SolanaView } from '../../../shared/paperDesks'
import type { Position } from '../api/types'
import { willyContract } from '../../../shared/willyContracts'
import { ethLink } from './ethWorkspace'
import { fmtRecordedPrice as px, fmtUsd as usd, fmtNum } from './format'

export type Account = 'ETH' | 'Meme' | 'Solana' | 'Trend'
export type Activity = {
  key: string
  at: number
  desk: Account
  symbol: string
  tf: string
  scanner: string
  side: string
  status: string
  value: string
  notes: string[]
  path: string
  trade?: string
}
const when = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Kolkata',
  day: '2-digit',
  month: 'short',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
})
export const clock = (t: number) => when.format(t)
export const usdc = (atoms: number) => fmtNum(atoms / 1e6, 4) + ' USDC'
const memeLink = (x: { symbol: string; tf: string }) =>
  '/desks/meme?' + new URLSearchParams({ symbol: x.symbol, tf: x.tf })
const fee = (v: number | null, waived: boolean | null) =>
  v == null ? 'Fee pending' : 'Fee ' + usd(v, 5) + (waived ? ' · waiver applied' : '')
const ethTrade = (tf: string, scanner: string, id: number) =>
  ethLink('journal', tf, scanner) + '&status=all&trade=' + id

// Keep receipt identities and currencies local to the originating book.
export function activity(
  eth: EthDeskView | null,
  positions: Position[] | null,
  m: Desk | null,
  s: SolanaView | null,
) {
  const signals: Activity[] = [],
    open: Activity[] = [],
    journal: Activity[] = []
  const seen = new Set<number>()
  for (const r of eth?.rows ?? []) {
    const shared = {
      desk: 'ETH' as const,
      symbol: 'ETHUSD',
      tf: r.tf,
      side: r.side,
      scanner: willyContract(r.scanner)?.name ?? r.scanner,
      path: ethLink('chart', r.tf, r.scanner),
      trade: r.position ? ethTrade(r.tf, r.scanner, r.position) : undefined,
    }
    const fills = r.stage === 'unverified' ? [] : r.fills
    const notes = [
      'Signal #' + r.id + ' · ' + r.action,
      'Signal price ' + px(r.price) + ' · Stop ' + px(r.stop),
      ...fills.map(
        (f) =>
          clock(f.at) +
          ' · ' +
          f.reason +
          ' #' +
          f.id +
          ' · ' +
          f.qty +
          ' @ ' +
          px(f.price) +
          ' · ' +
          fee(f.fee, f.waived) +
          ' · ' +
          f.source,
      ),
    ]
    if (!fills.length) notes.push('No verified fill')
    signals.push({ ...shared, key: 'eth-s' + r.id, at: r.at, status: r.stage, value: r.action, notes })
    for (const f of fills) {
      if (seen.has(f.id)) continue
      seen.add(f.id)
      const net = f === fills.at(-1) && r.stage === 'closed' && r.net != null ? ' · Net ' + usd(r.net, 4) : ''
      journal.push({
        ...shared,
        key: 'eth-f' + f.id,
        at: f.at,
        status: f.reason,
        value: f.qty + ' @ ' + px(f.price) + ' · ' + fee(f.fee, f.waived) + net,
        notes,
      })
    }
  }
  for (const p of positions ?? []) {
    open.push({
      desk: 'ETH',
      symbol: p.symbol,
      tf: p.tf,
      scanner: p.scannerName || p.scannerId,
      side: p.side,
      key: 'eth-p' + p.id,
      at: p.entryAt,
      status: 'Open',
      value: p.qtyOpen + ' @ ' + px(p.entryPrice) + ' · SL ' + px(p.sl),
      notes: ['Trade #' + p.id + ' · Margin ' + usd(p.margin) + ' · Mark ' + px(p.markPrice)],
      path: ethLink('chart', p.tf, p.scannerId),
      trade: ethTrade(p.tf, p.scannerId, p.id),
    })
  }
  if (m) {
    const history = new Map<string, string[]>()
    for (const f of m.fills) {
      const line =
        clock(f.time) +
        ' · ' +
        f.reason +
        ' · ' +
        f.qty +
        ' @ ' +
        px(f.price) +
        ' · ' +
        fee(f.fee, f.waived) +
        ' · ' +
        f.levels +
        ' depth levels'
      history.set(f.id, [line, ...(history.get(f.id) ?? [])])
    }
    const ref = (r: { symbol: string; tf: string; id: string; scanner: string; side: string }) => ({
      desk: 'Meme' as const,
      symbol: r.symbol,
      tf: r.tf,
      side: r.side,
      scanner: r.scanner,
      path: memeLink(r),
      notes: ['Signal ' + r.id, ...(history.get(r.id) ?? ['No receipt in recent fills'])],
    })
    for (const r of m.signals)
      signals.push({
        ...ref(r),
        key: 'meme-s' + r.id,
        at: r.at,
        status: r.status,
        value: 'Score ' + fmtNum(r.score, 1),
      })
    for (const p of m.positions)
      open.push({
        ...ref(p),
        key: 'meme-p' + p.id,
        at: p.time,
        status: p.intent?.reason ?? 'Open',
        value: p.qty + ' @ ' + px(p.entry) + ' · SL ' + px(p.stop) + ' · TP ' + px(p.target),
      })
    for (const f of m.fills) {
      const row = ref(f)
      journal.push({
        ...row,
        key: 'meme-f' + f.order,
        at: f.time,
        status: f.reason,
        value:
          f.qty +
          ' @ ' +
          px(f.price) +
          ' · ' +
          fee(f.fee, f.waived) +
          (f.net == null ? '' : ' · Net ' + usd(f.net, 4)),
        notes: [
          ...row.notes,
          'Margin ' + usd(f.margin) + ' · ' + f.leverage + '× · Depth ' + clock(f.exchange),
        ],
      })
    }
  }
  if (s?.mode === 'paper' && s.paper) {
    const p = s.paper
    const ref = (id: string, mint: string) => ({
      desk: 'Solana' as const,
      symbol: s.rows.find((x) => x.id === id && x.mint === mint)?.name ?? mint.slice(0, 7),
      tf: 'Spot',
      side: 'buy',
      scanner: 'Reserve inflow',
      path: '/desks/solana',
      notes: ['Pool ' + id, 'Mint ' + mint],
    })
    for (const r of p.signals ?? []) {
      const item = ref(r.id, r.mint)
      const fill = p.receipts.find(
        (f) =>
          f.slot === r.fillSlot &&
          f.sourceSlot === r.slot &&
          f.mint === r.mint &&
          f.id === r.id &&
          f.side === 'buy',
      )
      signals.push({
        ...item,
        key: 'sol-i' + r.slot + '-' + r.id,
        at: r.at,
        symbol: r.name,
        status: r.outcome,
        value: 'Inflow +' + fmtNum(r.inflow, 2) + ' USDC',
        notes: [
          ...item.notes,
          'Signal slot ' + r.slot + ' · ' + r.gate + (r.fillSlot ? ' → Fill slot ' + r.fillSlot : ''),
          ...(fill ? [usdc(fill.usdc) + ' · ' + fill.qty + ' token base units · ' + fill.hash] : []),
          'Signal observation ' + r.hash,
        ],
      })
    }
    for (const r of s.rows) {
      if (p.signals?.some((x) => x.slot === s.slot && x.id === r.id)) continue
      const item = ref(r.id, r.mint)
      const pending = p.pendingPool === r.id ? p.pending : null
      signals.push({
        ...item,
        key: 'sol-s' + r.id,
        side: pending ? (p.entry ? 'sell' : 'buy') : r.gate === 'Candidate' ? 'buy' : 'scan',
        at: s.at,
        status: pending ? 'Pending · ' + pending : r.gate,
        value: r.buyers + ' buyers · LP burned ' + fmtNum(r.lpBurn, 2) + '%',
        notes: [
          ...item.notes,
          'Pool observation · Slot ' + s.slot + ' · ' + usdc(Number(r.usd)) + ' reserve',
          r.gate +
            ' · ' +
            (r.pressure ? 'Inflow trigger' : 'Monitoring') +
            ' · ' +
            (p.paused
              ? 'Entries paused'
              : p.entry
                ? 'Holding one position'
                : p.pending
                  ? 'Order pending'
                  : 'Screening'),
        ],
      })
    }
    if (p.entry) {
      const r = p.entry
      open.push({
        ...ref(r.id, r.mint),
        key: 'sol-p' + r.slot,
        at: r.at,
        status: p.pending ?? 'Holding',
        value: p.residual + ' token units' + (p.unpriced ? ' · Unpriced' : ''),
        notes: ['Entry slot ' + r.slot + ' · ' + usdc(r.usdc), 'Mint ' + r.mint, 'Observation ' + r.hash],
      })
    }
    for (const f of p.receipts) {
      const item = ref(f.id, f.mint)
      journal.push({
        ...item,
        key: 'sol-f' + f.slot,
        at: f.at,
        side: f.side,
        status: f.reason,
        value: usdc(f.usdc) + (f.net == null ? '' : ' · Net ' + usdc(f.net)),
        notes: [
          ...item.notes,
          'Slot ' +
            f.sourceSlot +
            ' → ' +
            f.slot +
            ' · ' +
            f.qty +
            ' token units · Pool fee ' +
            f.poolFee +
            ' ' +
            (f.side === 'buy' ? 'USDC' : 'token') +
            ' base units · Network ' +
            usdc(f.network),
          'Observation ' + f.hash,
        ],
      })
    }
  }
  const recent = (a: Activity, b: Activity) => b.at - a.at
  return { Signals: signals.sort(recent), Positions: open.sort(recent), Journal: journal.sort(recent) }
}
