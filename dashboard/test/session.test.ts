import { test } from 'node:test'
import assert from 'node:assert/strict'
import { checkSession, currentSession, observeSession, signedIn } from '../src/api/session.ts'

test('Only a current, protected 401 tears down the session, once', () => {
  const first = currentSession()
  let changes = 0
  const stop = observeSession(() => {
    changes++
  })
  for (const code of [403, 503, 429]) checkSession(first, '/config', code)
  for (const path of ['/auth/password', '/auth/login', '/auth/setup', '/auth/status'])
    checkSession(first, path, 401)
  assert.equal(changes, 0)
  checkSession(first, '/journal/export', 401)
  checkSession(first, '/auth/me', 401)
  assert.equal(currentSession().expired, true)
  assert.equal(changes, 1)
  signedIn()
  checkSession(first, '/journal', 401)
  assert.equal(currentSession().expired, false)
  assert.equal(changes, 2)
  stop()
})
