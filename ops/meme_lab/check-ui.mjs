import { chromium } from "playwright";
import { pathToFileURL } from "node:url";
import assert from "node:assert/strict";
const b = await chromium.launch({ headless: true });
try {
  for (const width of [390, 768, 1360]) {
    const p = await b.newPage({ viewport: { width, height: 840 } }),
      errors = [];
    p.on("pageerror", (e) => errors.push(e.message));
    await p.goto(pathToFileURL(process.argv[2]).href);
    const check = async () => {
      assert.deepEqual(errors, []);
      assert.ok(
        await p.evaluate(
          () => document.documentElement.scrollWidth <= window.innerWidth,
        ),
      );
    };
    await check();
    assert.equal(await p.locator("#detail tbody tr").count(), 40);
    await p.locator("#filters button").first().click();
    assert.equal(await p.locator("#detail tbody tr").count(), 1);
    await p.locator("#filters button").last().click();
    for (const market of ["BTC", "Meme"]) {
      await p.selectOption("#market", market);
      for (const scenario of ["normal", "stress", "shock"]) {
        await p.selectOption("#case", scenario);
        const n = await p.locator("#window option").count();
        assert.equal(n, market === "BTC" ? 3 : 2);
        for (let j = 1; j <= n; j++) {
          await p.selectOption("#window", String(j));
          await check();
          assert.equal(await p.locator("#curve polyline").count(), 2);
          assert.equal(await p.locator("#detail tbody tr").count(), 40);
        }
      }
    }
    await p.click("[data-view=paper]");
    await p.locator("#accountFilters button").first().click();
    assert.equal(await p.locator("#actual tbody tr").count(), 1);
    await check();
    await p.click("[data-view=flow]");
    await check();
    assert.ok((await p.locator("#orders tbody tr").count()) > 1);
    console.log(width, "OK");
    await p.close();
  }
} finally {
  await b.close();
}
