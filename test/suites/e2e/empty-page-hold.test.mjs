/**
 * `VIEWER_MANAGER.holdEmptyPage`: an element that is about to open content keeps
 * the fullscreen loader up and empty viewers off the landing page.
 *
 * The case that motivated it: an EMPAIA app UI boots with an empty session and
 * opens its slide only after the workbench handshake, so the user used to read
 * "No Slide Loaded" for seconds before the slide appeared. The hold uses the
 * loader every open already shows, so the wait and the open read as one
 * loading, not two.
 *
 * The hold is driven by hand here against an empty session — the same
 * `toggleDemoPage(true)` call the open pipeline makes when nothing opened.
 */
import { test, expect } from "@xopat/test-harness";

const TAGS = ["@e2e"];

const emptySession = {
    data: [],
    background: [],
    params: { bypassCookies: true, bypassCache: true, disablePluginsAutoload: true, debugMode: false },
};

/** Text of the viewer's empty-page card, or null when none is mounted. */
const cardText = (page) => page.evaluate(() =>
    document.getElementById("demo-ad-" + window.VIEWER.id)?.textContent ?? null);

const loaderUp = (page) => page.evaluate(() => window.USER_INTERFACE.Loading.isVisible());

const translate = (page, key) => page.evaluate((k) => window.$.t(k), key);

async function bootEmpty(xopat) {
    await xopat.launch(emptySession);
    await xopat.page.waitForFunction(() => Boolean(window.VIEWER
        && document.getElementById("demo-ad-" + window.VIEWER.id)
        && !window.USER_INTERFACE.Loading.isVisible()), null, { timeout: 60_000 });
    // Count landing-page announcements from here on.
    await xopat.page.evaluate(() => {
        window.__demoEvents = 0;
        window.VIEWER_MANAGER.broadcastHandler("show-demo-page", () => { window.__demoEvents++; });
    });
}

test.describe("empty-page hold", () => {
    test("a hold replaces the landing page with the loader and gives it back on release", { tag: TAGS }, async ({ xopat }) => {
        await bootEmpty(xopat);
        const page = xopat.page;

        await page.evaluate(() => { window.__release = window.VIEWER_MANAGER.holdEmptyPage("test"); });
        expect(await cardText(page), "the landing page is taken down").toBeNull();
        expect(await loaderUp(page)).toBe(true);
        expect(await page.evaluate(() => window.VIEWER_MANAGER.emptyPageHeld)).toBe(true);

        // An empty open while held: no page, nobody is told "nothing here", and
        // the open's own hide of the loader does not drop the hold's.
        await page.evaluate(() => {
            window.VIEWER.toggleDemoPage(true);
            window.USER_INTERFACE.Loading.show(false);
        });
        expect(await cardText(page)).toBeNull();
        expect(await loaderUp(page)).toBe(true);
        expect(await page.evaluate(() => window.__demoEvents)).toBe(0);

        await page.evaluate(() => { window.__release(); window.__release(); });
        expect(await page.evaluate(() => window.__demoEvents), "release raises the page once").toBe(1);
        expect(await cardText(page)).not.toBeNull();
        expect(await loaderUp(page)).toBe(false);
        expect(await page.evaluate(() => window.VIEWER_MANAGER.emptyPageHeld)).toBe(false);
    });

    test("the page waits for the last of several holds", { tag: TAGS }, async ({ xopat }) => {
        await bootEmpty(xopat);
        const page = xopat.page;

        await page.evaluate(() => {
            window.__a = window.VIEWER_MANAGER.holdEmptyPage("a");
            window.__b = window.VIEWER_MANAGER.holdEmptyPage("b");
            window.__a();
        });
        expect(await cardText(page)).toBeNull();
        expect(await loaderUp(page)).toBe(true);
        expect(await page.evaluate(() => window.__demoEvents)).toBe(0);
        await page.evaluate(() => window.__b());
        expect(await page.evaluate(() => window.__demoEvents)).toBe(1);
        expect(await loaderUp(page)).toBe(false);
    });

    test("a failure page is never held", { tag: TAGS }, async ({ xopat }) => {
        await bootEmpty(xopat);
        const page = xopat.page;

        await page.evaluate(() => {
            window.__release = window.VIEWER_MANAGER.holdEmptyPage("test");
            window.VIEWER.toggleDemoPage(true, "failed");
        });
        expect(await cardText(page)).toContain(await translate(page, "error.demoPage.failureTitle"));
        // Release leaves the failure report alone: only waiting viewers are re-shown.
        const before = await page.evaluate(() => window.__demoEvents);
        await page.evaluate(() => window.__release());
        expect(await page.evaluate(() => window.__demoEvents)).toBe(before);
        expect(await cardText(page)).toContain(await translate(page, "error.demoPage.failureTitle"));
    });

    test("a hold nobody releases times out into the ordinary page", { tag: TAGS }, async ({ xopat }) => {
        await bootEmpty(xopat);
        const page = xopat.page;

        await page.evaluate(() => { window.VIEWER_MANAGER.holdEmptyPage("stuck", { timeoutMs: 300 }); });
        expect(await loaderUp(page)).toBe(true);
        await page.waitForFunction(() => window.__demoEvents === 1, null, { timeout: 5_000 });
        expect(await loaderUp(page)).toBe(false);
        expect(await page.evaluate(() => window.VIEWER_MANAGER.emptyPageHeld)).toBe(false);
    });
});
