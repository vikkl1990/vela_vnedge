import { test } from 'node:test'
import assert from 'node:assert/strict'
import { entryModel } from '../src/lib/fillSource.ts'

test('a recorded fill source is shown in words, and a model is named as a model', () => {
  assert.equal(entryModel('limit-tape-model'), 'Tape model · queue unverified')
  assert.equal(entryModel('depth'), 'Depth model')
  assert.equal(entryModel('exchange'), 'Exchange receipt')
  assert.equal(entryModel('something-new'), 'Recorded source: something-new')
  assert.equal(entryModel(null), 'Fill source unknown')
})
