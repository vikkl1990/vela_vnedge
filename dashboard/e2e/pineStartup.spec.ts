import { test, expect } from '@playwright/test'
test('Pine startup retries in the browser and detaches timers on chart teardown', async ({ page }) => {
  // Imports a source module from the dev server, which a production build does not serve.
  test.skip(!!process.env.VNEDGE_E2E_BUILD, 'needs the dev server')
  await page.route('**/pine-startup-test', (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: '<html><body>Owned chart startup fixture</body></html>',
    }),
  )
  await page.goto('/pine-startup-test')
  const result = await page.evaluate(async () => {
    const modulePath = '/src/chart/pineStartup.ts'
    const { pineStartup } = (await import(modulePath)) as typeof import('../src/chart/pineStartup')
    let calls = 0,
      failures = 0
    const controller = pineStartup(
      async () => {
        if (++calls === 1) throw Error('temporary engine import failure')
      },
      {
        active: () => true,
        failed: () => {
          failures++
        },
        delays: [5],
      },
    )
    await controller.run()
    await new Promise((r) => setTimeout(r, 40))
    await controller.run()
    controller.stop()
    let stopped = 0
    const removed = pineStartup(
      async () => {
        stopped++
        throw Error('unmounted')
      },
      { active: () => true, failed: () => {}, delays: [10] },
    )
    await removed.run()
    removed.stop()
    await new Promise((r) => setTimeout(r, 40))
    return { calls, failures, stopped }
  })
  expect(result).toEqual({ calls: 2, failures: 1, stopped: 1 })
})
