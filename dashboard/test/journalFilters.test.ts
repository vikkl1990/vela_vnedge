import assert from 'node:assert/strict'
import { test } from 'node:test'
import { journalFilters, shownJournalBook, updateJournalFilters } from '../src/lib/journalFilters.ts'

const now = Date.parse('2026-10-31T20:00:00Z') // 1 Nov in India: still 31 Oct in Daily.
test('UTC closing windows agree with Daily across local midnight and month boundaries', () => {
  for (const [period, from, to] of [
    ['today', '2026-10-31', '2026-11-01'],
    ['yesterday', '2026-10-30', '2026-10-31'],
    ['7d', '2026-10-25', '2026-11-01'],
    ['30d', '2026-10-02', '2026-11-01'],
  ]) {
    const f = journalFilters(new URLSearchParams({ period }), now)
    assert.equal(f.query.from, Date.parse(`${from}T00:00:00Z`))
    assert.equal(f.query.to, Date.parse(`${to}T00:00:00Z`))
  }
  assert.equal(
    journalFilters(new URLSearchParams({ period: 'today' }), Date.parse('2026-11-01T00:00:00Z')).query.from,
    Date.parse('2026-11-01T00:00:00Z'),
  )
})
test('custom ranges include the whole end date and reject invalid or reversed dates', () => {
  const p = new URLSearchParams('period=custom&start=2024-02-29&end=2024-02-29')
  assert.equal(journalFilters(p, now).query.to, Date.parse('2024-03-01T00:00:00Z'))
  for (const [start, end] of [
    ['2026-02-29', '2026-03-01'],
    ['2026-10-31', '2026-10-30'],
    ['', '2026-10-31'],
  ]) {
    assert.ok(journalFilters(new URLSearchParams({ period: 'custom', start, end }), now).error)
  }
})
test('bookmark filters are applied before paging and updates reset paging without losing context', () => {
  const p = new URLSearchParams('scanner=abc&symbol=ETHUSD&tf=1h&side=short&reason=sl&period=today&page=2')
  const f = journalFilters(p, now)
  assert.equal(f.query.offset, 100)
  assert.equal(f.query.limit, 50)
  assert.deepEqual(
    [f.query.scanner, f.query.symbol, f.query.tf, f.query.side, f.query.reason],
    ['abc', 'ETHUSD', '1h', 'short', 'sl'],
  )
  const next = updateJournalFilters(p, { tf: '4h' })
  assert.equal(next.get('page'), null)
  assert.equal(next.get('symbol'), 'ETHUSD')
  assert.equal(p.get('tf'), '1h', 'never mutate the router parameters')
  assert.equal(journalFilters(new URLSearchParams('page=-1'), now).page, 0)
  assert.ok(journalFilters(new URLSearchParams('period=nonsense'), now).error)
})
test('asset class and sector filters reach the query, are cleared by updates, and unknown values are refused', () => {
  const f = journalFilters(new URLSearchParams('group=meme&sector=ai'), now)
  assert.equal(f.group, 'meme')
  assert.equal(f.query.group, 'meme')
  assert.equal(f.query.sector, 'ai')
  assert.equal(f.error, null)
  assert.equal(journalFilters(new URLSearchParams(), now).query.group, undefined)
  assert.match(journalFilters(new URLSearchParams('group=bluechip'), now).error ?? '', /asset class/)
  assert.match(journalFilters(new URLSearchParams('sector=nope'), now).error ?? '', /sector/)
  const next = updateJournalFilters(new URLSearchParams('group=meme&page=3'), { group: '' })
  assert.equal(next.has('group'), false)
  assert.equal(next.has('page'), false)
})

test('bounded journal pages keep history, filters and date scope across the single pager', () => {
  const params = new URLSearchParams('page=3&history=all&scanner=abc&period=7d&symbol=ETHUSD')
  const f = journalFilters(params, now, 10)
  assert.equal(f.query.limit, 10)
  assert.equal(f.query.offset, 30)
  assert.equal(f.query.scanner, 'abc')
  assert.equal(f.query.symbol, 'ETHUSD')
  assert.equal(f.query.from, Date.parse('2026-10-25T00:00:00Z'))
  const next = updateJournalFilters(params, { page: '4' })
  assert.equal(next.get('history'), 'all')
  assert.equal(next.get('scanner'), 'abc')
  assert.equal(journalFilters(next, now, 10).query.offset, 40)
})

test('an embedded journal is labelled with the book it actually shows', () => {
  const none = new URLSearchParams()
  assert.equal(shownJournalBook(none, 'all'), 'paper')
  assert.equal(shownJournalBook(none, 'shadow'), 'shadow')
  assert.equal(shownJournalBook(new URLSearchParams({ book: 'shadow' }), 'all'), 'shadow')
  assert.equal(shownJournalBook(new URLSearchParams({ book: 'shadow' }), 'paper'), 'paper')
  assert.equal(shownJournalBook(new URLSearchParams({ book: 'live' }), 'backtest'), 'paper')
  // A pinned journal ignores the dashboard scope; only its own book parameter moves it.
  assert.equal(shownJournalBook(none, 'shadow', 'paper'), 'paper')
  assert.equal(shownJournalBook(new URLSearchParams({ book: 'shadow' }), 'paper', 'paper'), 'shadow')
  assert.equal(shownJournalBook(new URLSearchParams({ book: 'live' }), 'shadow', 'paper'), 'paper')
})

test('ETH Today and custom ranges use IST boundaries including the full end date', () => {
  for (const [period, start] of [
    ['today', '2026-11-01'],
    ['yesterday', '2026-10-31'],
    ['7d', '2026-10-26'],
    ['30d', '2026-10-03'],
    ['custom', '2026-10-29'],
  ]) {
    const f = journalFilters(new URLSearchParams({ period, start, end: '2026-11-01' }), now, 50, 'IST')
    assert.equal(f.query.from, Date.parse(start + 'T00:00:00+05:30'))
    assert.equal(
      f.query.to,
      Date.parse((period === 'yesterday' ? '2026-11-01' : '2026-11-02') + 'T00:00:00+05:30'),
    )
  }
})
