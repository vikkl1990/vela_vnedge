import { test } from 'node:test'
import assert from 'node:assert/strict'
import { triggerDetail } from '../src/lib/ethTrigger.ts'

const scannerId = 'strat-trap-vwap-engine-author-native'
const notice = { scannerId, kind: 'info' as const, label: 'Author context: STRAT', action: 'ignored' }
const msg = { ind: 'STRAT', v: '1.9.0', action: 'trigger_bear', pattern: '1-2-2', stop: 100 }
function explain(data: Record<string, unknown>) {
  return triggerDetail({ ...notice, message: JSON.stringify({ ...msg, ...data }) })
}
test('recorded reasons distinguish script filters, active trades, setups and legacy context', () => {
  assert.match(
    explain({ ethReason: 'volume continuity regime' }),
    /Bear trigger blocked.*Volume.*Higher timeframes.*regime/,
  )
  assert.match(explain({ ethReason: 'active' }), /already tracks/)
  assert.match(explain({ ethReason: 'trap_only' }), /Trap Bar/)
  assert.match(explain({ ethReason: 'trap_priority' }), /priority/)
  assert.match(explain({ ethReason: 'risk_distance' }), /risk limit/)
  assert.match(explain({ ethReason: 'risk_history' }), /warm-up/)
  assert.match(explain({ action: 'setup_bull' }), /waiting for trigger/)
  assert.match(explain({}), /without an entry plan/)
  assert.match(explain({ ethReason: 'unrecognized' }), /without an entry plan/)
  assert.equal(explain({ entry: 99, ethReason: 'active' }), 'STRAT')
  assert.equal(triggerDetail({ ...notice, message: 'bad JSON' }), 'STRAT')
  assert.equal(triggerDetail({ ...notice, scannerId: 'other', message: JSON.stringify(msg) }), 'STRAT')
})
test('Paper decisions retain exact gate details and label ETH structural stops', () => {
  const entry = {
    ...notice,
    kind: 'entry' as const,
    scannerId: 'phantom-trend-cloud',
    action: 'opened',
    message: 'SHORT ETH Paper cloud edge',
  }
  assert.match(triggerDetail(entry), /opposite cloud edge/)
  assert.equal(triggerDetail({ ...entry, action: 'rejected: risk cap: full' }), 'risk cap: full')
  assert.match(
    triggerDetail({
      ...entry,
      scannerId: 'adaptive-squeeze-momentum-pro',
      message: 'LONG ETH Paper momentum range',
    }),
    /momentum range/,
  )
  assert.match(
    triggerDetail({ ...notice, message: 'ETH Paper cloud edge blocked | invalid structural stop' }),
    /Blocked/,
  )
})
