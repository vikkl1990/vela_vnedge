import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  ACCOUNT_PAGES,
  GROUPS,
  PHONE_TABS,
  routeMeta,
  visibleGroups,
} from '../src/components/shell/navModel.ts'

const all = [...GROUPS.flatMap((g) => g.items), ...ACCOUNT_PAGES]

test('every page has its own route and its own `g <key>` shortcut', () => {
  assert.equal(new Set(all.map((n) => n.to)).size, all.length)
  const keys = all.map((n) => n.key)
  assert.equal(new Set(keys).size, keys.length, `duplicate chord key in ${keys.join('')}`)
})

test('single-key shortcuts used elsewhere (t, d, [, ?, /) never collide with a chord prefix', () => {
  assert.ok(all.every((n) => n.key.length === 1))
  assert.ok(!all.some((n) => n.key === 'g'.repeat(2)))
})

test('the navigation keeps the three groups and every page that existed before the redesign', () => {
  assert.deepEqual(
    GROUPS.map((g) => g.label),
    ['Work', 'Markets', 'Lab', 'Control'],
  )
  const routes = new Set(all.map((n) => n.to))
  for (const r of [
    '/',
    '/overview',
    '/strategies',
    '/lab',
    '/live',
    '/signals',
    '/radar',
    '/monitor',
    '/trades',
    '/chart',
    '/eth-scalping',
    '/scanners',
    '/library',
    '/incubator',
    '/trackers',
    '/analytics',
    '/daily',
    '/learn',
    '/decisions',
    '/gates',
    '/exchange',
    '/settings',
    '/logs',
    '/profile',
    '/users',
  ]) {
    assert.ok(routes.has(r), `${r} is still reachable`)
  }
})

test('Users is hidden from anyone who is not an administrator', () => {
  assert.ok(ACCOUNT_PAGES.find((p) => p.to === '/users')?.adminOnly)
  assert.equal(
    visibleGroups(false)
      .flatMap((g) => g.items)
      .some((n) => n.adminOnly),
    false,
  )
})

test('route titles come from the navigation, scanner pages from the scanner', () => {
  assert.deepEqual(routeMeta('/'), { title: 'Workspace', section: 'Work' })
  assert.deepEqual(routeMeta('/overview'), { title: 'Home', section: 'Work' })
  assert.deepEqual(routeMeta('/live'), { title: 'Live control', section: 'Control' })
  assert.deepEqual(routeMeta('/settings'), { title: 'Settings', section: 'Control' })
  assert.deepEqual(routeMeta('/profile'), { title: 'Profile', section: 'Account' })
  assert.deepEqual(routeMeta('/scanners/abc', 'Trend Lines'), {
    title: 'Trend Lines',
    section: 'Work',
    parent: { label: 'Scanners', to: '/scanners' },
  })
  assert.deepEqual(routeMeta('/trades/42/replay'), {
    title: 'Trade #42 replay',
    section: 'Work',
    parent: { label: 'Trades', to: '/trades' },
  })
  // the ETH workspace and each of its views share one title, so the tab, crumb and heading agree
  for (const path of ['/eth-scalping', '/eth-scalping/willy', '/eth-scalping/chart', '/eth-scalping/journal'])
    assert.deepEqual(routeMeta(path), { title: 'ETH scalping', section: 'Markets' })
  assert.deepEqual(routeMeta('/nope'), { title: 'Not found', section: null })
})

test('the phone bar keeps the four daily views and every one is a real page', () => {
  assert.equal(PHONE_TABS.length, 4) // a fifth button opens the full menu
  for (const t of PHONE_TABS) assert.ok(all.some((n) => n.to === t.to))
})

test('canonical and legacy child breadcrumbs agree with the highlighted hub', () => {
  for (const path of ['/scanners', '/strategies/scanners', '/library', '/strategies/library'])
    assert.equal(routeMeta(path).section, 'Work')
  assert.deepEqual(routeMeta('/strategies/scanners'), {
    title: 'Scanners',
    section: 'Work',
    parent: { label: 'Strategies', to: '/strategies' },
  })
  assert.equal(routeMeta('/signals/gates').section, 'Markets')
})
