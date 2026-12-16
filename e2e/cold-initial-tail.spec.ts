import { expect, test } from '@playwright/test'

test('cold sessions request a small latest page and keep older loads at 200', async ({ page }) => {
    await page.goto('/e2e-fixtures/history-load-fixture.html?coldInitial=1')
    const viewport = page.locator('.app-scroll-y')
    await expect(viewport).toBeVisible()

    await expect.poll(async () => await page.evaluate(() => window.__probe.requests.length)).toBeGreaterThan(0)
    await expect.poll(async () => await page.evaluate(() => ({
        direction: window.__probe.requests[0]?.direction ?? null,
        limit: window.__probe.requests[0]?.limit ?? null,
        childCount: document.querySelector('.happy-thread-messages')?.childElementCount ?? 0
    }))).toEqual({
        direction: 'latest',
        limit: 20,
        childCount: expect.any(Number)
    })

    await expect.poll(async () => await page.evaluate(() => window.__probe.windowState().messageCount)).toBe(20)
    await expect(page.getByText('Fixture message 1200', { exact: true })).toBeVisible()

    // Call the same loadMore callback that the top sentinel invokes. The
    // dedicated history-load suite covers pointer/scroll gesture detection;
    // this regression should isolate the page-size contract without relying
    // on IntersectionObserver timing.
    await page.evaluate(() => window.__probe.loadMore())

    await expect.poll(async () => await page.evaluate(() => {
        const older = window.__probe.requests.filter((request) => request.direction === 'before')
        return older[0]?.limit ?? null
    })).toBe(200)
})

test('prefetch leaves the viewport untouched and reuses the page on scroll', async ({ page }) => {
    await page.goto('/e2e-fixtures/history-load-fixture.html?prefetch=1')
    const viewport = page.locator('.app-scroll-y')
    await expect(viewport).toBeVisible()
    const cursors = () => page.evaluate(() => window.__probe.requests
        .filter(request => request.direction === 'before').map(request => request.beforeSeq))
    await expect.poll(cursors).toEqual([1001])
    await page.waitForTimeout(2100)
    const rows = page.locator('.happy-thread-messages > [id]')
    await expect(rows).toHaveCount(200)
    const original = await rows.first().getAttribute('id')
    await viewport.evaluate(el => { el.scrollTop = 0 })
    await expect(rows).toHaveCount(400)
    await expect.poll(cursors).toEqual([1001, 801])
    expect(await rows.nth(200).getAttribute('id')).toBe(original)
    expect(await viewport.evaluate(el => el.scrollTop)).toBeGreaterThan(1000)
})
