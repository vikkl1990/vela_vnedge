import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DESK_ZONE, fmtDateTime, fmtTime } from '../src/lib/format.ts'
import { istDate } from '../../shared/platformBook.ts'

test('clock times are shown in the desk zone whatever zone the process runs in', () => {
  assert.equal(DESK_ZONE, 'Asia/Kolkata')
  const at = Date.UTC(2026, 11, 26, 20, 15, 30) // 01:45:30 on the 27th in IST
  assert.equal(fmtTime(at), '01:45:30')
  assert.match(fmtDateTime(at), /^27 Dec,? 01:45$/)
  // The time a row shows and the trading day it is filed under agree.
  assert.equal(istDate(at), '2026-12-27')
})
