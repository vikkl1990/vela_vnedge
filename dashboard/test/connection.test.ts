import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  feedState,
  isChunkLoadError,
  requestTimeoutMs,
  shortcutsOn,
  shouldReloadForChunk,
  streamNote,
  timeoutMessage,
} from '../src/lib/connection.ts'

test('a missing page chunk is recognised, an ordinary error is not', () => {
  assert.ok(
    isChunkLoadError('Failed to fetch dynamically imported module: https://x/assets/EthCockpit-abc.js'),
  )
  assert.ok(isChunkLoadError('Importing a module script failed.'))
  assert.ok(isChunkLoadError('Unable to preload CSS for /assets/cockpit-1.css'))
  assert.ok(!isChunkLoadError("Cannot read properties of undefined (reading 'rows')"))
  assert.ok(!isChunkLoadError(undefined))
})

test('a missing chunk reloads the page once, not in a loop', () => {
  const data = new Map<string, string>()
  const store = {
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => void data.set(k, v),
  }
  assert.equal(shouldReloadForChunk(store, 1_000_000), true)
  assert.equal(shouldReloadForChunk(store, 1_030_000), false, 'the reload did not fix it: show the error')
  assert.equal(shouldReloadForChunk(store, 1_061_000), true, 'a later deploy may reload again')
})

test('the feed is disconnected only when the engine says so', () => {
  const q = (o: object) => ({ isSuccess: false, isError: false, ...o })
  assert.equal(feedState(q({})), 'checking')
  assert.equal(feedState(q({ isSuccess: true, data: { feed: { connected: true } } })), 'connected')
  assert.equal(feedState(q({ isSuccess: true, data: { feed: { connected: false } } })), 'disconnected')
  assert.equal(feedState(q({ isError: true })), 'unknown')
  // A failed refresh keeps the last good answer; it is no longer evidence either way.
  assert.equal(feedState(q({ isError: true, data: { feed: { connected: true } } })), 'unknown')
})

test('the event stream is mentioned only when it is not live', () => {
  assert.equal(streamNote('connected'), null)
  assert.equal(streamNote('connecting'), null)
  assert.equal(streamNote('reconnecting'), 'Reconnecting live updates')
  assert.equal(streamNote('offline'), 'Live updates off · refreshing every 10 s')
})

test('reads time out sooner than writes, and a timed-out write says it may have landed', () => {
  assert.equal(requestTimeoutMs(undefined), 15_000)
  assert.equal(requestTimeoutMs('get'), 15_000)
  assert.equal(requestTimeoutMs('POST'), 30_000)
  assert.equal(timeoutMessage('GET'), 'No response in 15 s')
  assert.match(timeoutMessage('POST'), /may still have been received/)
})

test('page shortcuts are on unless they were switched off', () => {
  assert.equal(shortcutsOn({ getItem: () => null }), true)
  assert.equal(shortcutsOn({ getItem: () => 'on' }), true)
  assert.equal(shortcutsOn({ getItem: () => 'off' }), false)
})
