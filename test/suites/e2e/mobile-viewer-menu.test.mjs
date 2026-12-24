/**
 * Per-viewer side menu and the bottom bar below the phone breakpoint, plus
 * hiding a side panel from the View menu at any width.
 *
 * Pinned here: a panel the user hid stays hidden (the bottom bar re-applies the
 * menu on every touch and used to un-hide it), panel titles on a phone are
 * headers rather than dead tabs, and "Viewer N" leads to the slide while the
 * caret beside it opens the selection.
 */
import { test, expect, ensureSyntheticSlide } from "@xopat/test-harness";

const slide = ensureSyntheticSlide();
const TAGS = { tag: ["@synthetic", "@e2e"] };
const PHONE = { width: 390, height: 844 };
const DESKTOP = { width: 1280, height: 800 };

const session = (viewers = 1) => ({
    data: [slide.dataId],
    background: Array.from({ length: viewers }, (_, i) => ({
        id: `synthetic-${i}`, dataReference: 0, name: `Synthetic ${i + 1}`,
    })),
    params: {
        activeBackgroundIndex: Array.from({ length: viewers }, (_, i) => i),
        bypassCookies: true,
        bypassCache: true,
        disablePluginsAutoload: true,
        debugMode: false,
    },
});

const VIEWER = "#mobile-bottom-bar-viewer";
const SELECT = "#mobile-bottom-bar-viewer-select";
const PICKER = "#mobile-bottom-bar-viewer-picker";
const VIEWER_MENU = "#mobile-bottom-bar-viewer-menu";
const GLOBAL_MENU = "#mobile-bottom-bar-global-menu";

async function launch(xopat, size, viewers = 1) {
    await xopat.page.setViewportSize(size);
    await xopat.launch(session(viewers));
    await xopat.waitForViewer();
    await xopat.page.waitForFunction(n => window.VIEWER_MANAGER.viewers.length === n, viewers);
    return xopat.page;
}

const panel = (page, id) => page.locator(`.right-side-menu [data-tab-id="${id}"]`).first();
const header = (page, id) => page.locator(`[id$="-right-menu-menu-b-opened-${id}"]`).first();
const control = (page, name, id) => page.locator(`[id$="-right-menu-menu-b-${name}${id}"]`).first();

/** Toggle a side panel through the real View > Viewer Side Menus rows. */
async function toggleFromViewMenu(page, id) {
    const parent = page.locator('[data-item-id="viewer-sidebars"]').first();
    if (!await parent.isVisible()) await page.locator("#visual-menu-b-view").click();
    const row = page.locator(`.dropdown-submenu [data-item-id="${id}"]`);
    if (!await row.isVisible()) await parent.hover({ force: true }); // on a phone the submenu opens over its own row
    if (!await row.isVisible()) await parent.click();
    await row.click();
    await page.keyboard.press("Escape");
}

for (const [name, size] of [["desktop", DESKTOP], ["phone", PHONE]]) {
    for (const expanded of [false, true]) {
        test(`${name}: the Data panel (${expanded ? "expanded" : "collapsed"}) hides from the View menu`,
            TAGS, async ({ xopat }) => {
                const page = await launch(xopat, size);
                if (size === PHONE) await page.locator(VIEWER_MENU).click();
                if (expanded) {
                    await page.evaluate(() => window.VIEWER_MANAGER.getMenu(window.VIEWER).openTab("data"));
                }
                const data = panel(page, "data");
                await expect(data).toBeVisible();

                await toggleFromViewMenu(page, "data");
                await expect(data).toBeHidden();

                // Every press and focus change re-syncs the bottom bar.
                await page.locator("#top-side").dispatchEvent("pointerdown", { bubbles: true });
                await page.evaluate(() => window.dispatchEvent(new FocusEvent("focusin")));
                await page.waitForTimeout(200);
                await expect(data).toBeHidden();
                await expect(panel(page, "shaders")).toBeVisible();

                await toggleFromViewMenu(page, "data");
                await expect(data).toBeVisible();
            });
    }
}

test("phone: panel titles are headers, with reorder but no close or pin", TAGS, async ({ xopat }) => {
    const page = await launch(xopat, PHONE);
    await page.locator(VIEWER_MENU).click();

    const title = header(page, "shaders");
    await expect(title).toBeVisible();
    expect(await title.evaluate(el => getComputedStyle(el).writingMode)).toBe("horizontal-tb");
    expect(await title.evaluate(el => getComputedStyle(el).pointerEvents)).toBe("none");
    const titleBox = await title.boundingBox();
    const bodyBox = await page.locator('[id$="-right-menu-menu-opendiv-shaders"]').first().boundingBox();
    expect(titleBox.y + titleBox.height).toBeLessThanOrEqual(bodyBox.y + 1);
    expect(titleBox.width).toBeGreaterThan(titleBox.height);
    // The title row must not swallow the panel: the body keeps the full width.
    const panelBox = await panel(page, "shaders").boundingBox();
    expect(titleBox.height).toBeLessThan(50);
    expect(bodyBox.width).toBeGreaterThan(panelBox.width * 0.9);
    expect(bodyBox.height).toBeGreaterThan(0);

    await expect(control(page, "close", "shaders")).toBeHidden();
    await expect(control(page, "pin-", "shaders")).toBeHidden();

    const order = () => page.locator(".right-side-menu [data-tab-id]").evaluateAll(
        nodes => nodes.map(n => n.dataset.tabId));
    const before = await order();
    expect(before.indexOf("navigator")).toBeLessThan(before.indexOf("shaders"));
    await control(page, "move-down-", "navigator").click();
    const after = await order();
    expect(after.indexOf("navigator")).toBeGreaterThan(after.indexOf("shaders"));
});

test("phone: reorder steps over a hidden panel", TAGS, async ({ xopat }) => {
    const page = await launch(xopat, PHONE);
    await page.locator(VIEWER_MENU).click();
    const visible = () => page.locator(".right-side-menu [data-tab-id]").evaluateAll(
        nodes => nodes.filter(n => n.getClientRects().length).map(n => n.dataset.tabId));
    await page.evaluate(() => window.VIEWER_MANAGER.getMenu(window.VIEWER).menu.tabs.shaders.visibilityManager.set(false));
    await expect.poll(visible).toEqual(["navigator", "data"]);
    await control(page, "move-down-", "navigator").click();
    await expect.poll(visible).toEqual(["data", "navigator"]);
});

test("phone, one viewer: Viewer leads to the slide and offers no selection", TAGS, async ({ xopat }) => {
    const page = await launch(xopat, PHONE);
    await expect(page.locator(SELECT)).toBeHidden();
    await expect(page.locator(VIEWER)).toHaveAttribute("aria-pressed", "true");

    await page.locator(VIEWER_MENU).click();
    await expect(panel(page, "shaders")).toBeVisible();
    await page.locator(VIEWER).click();
    await expect(panel(page, "shaders")).toBeHidden();
    await expect(page.locator(PICKER)).toHaveCount(0);

    await page.locator(GLOBAL_MENU).click();
    await expect.poll(() => page.evaluate(() => window.LAYOUT.isOpened())).toBe(true);
    await page.locator(VIEWER).click();
    await expect.poll(() => page.evaluate(() => window.LAYOUT.isOpened())).toBe(false);
    await expect(page.locator(VIEWER)).toHaveAttribute("aria-pressed", "true");
});

test("phone, two viewers: the caret selects, the button goes to the slide", TAGS, async ({ xopat }) => {
    const page = await launch(xopat, PHONE, 2);
    const select = page.locator(SELECT);
    const picker = page.locator(PICKER);
    await page.evaluate(() => window.VIEWER_MANAGER.setActive(window.VIEWER_MANAGER.viewers[0]));

    await page.locator(VIEWER_MENU).click();
    await page.locator(VIEWER).click();
    await expect(picker).toHaveCount(0);

    await page.locator(VIEWER_MENU).click();
    await select.click();
    await expect(picker).toBeVisible();
    await expect(select).toHaveAttribute("aria-expanded", "true");
    await select.click();
    await expect(picker).toHaveCount(0);
    await expect(select).toHaveAttribute("aria-expanded", "false");

    await select.click();
    await picker.locator("button").nth(1).click();
    await expect(picker).toHaveCount(0);
    expect(await page.evaluate(() => window.VIEWER_MANAGER.viewers.indexOf(window.VIEWER_MANAGER.get()))).toBe(1);
    await expect(page.locator(VIEWER)).toContainText("2");
});

test("leaving the phone width restores the vertical strip", TAGS, async ({ xopat }) => {
    const page = await launch(xopat, PHONE);
    await page.locator(VIEWER_MENU).click();
    await page.evaluate(() => window.VIEWER_MANAGER.getMenu(window.VIEWER).menu.tabs.data.visibilityManager.set(false));
    await page.setViewportSize(DESKTOP);

    const title = header(page, "shaders");
    await expect(title).toBeVisible();
    await expect.poll(() => title.evaluate(el => getComputedStyle(el).writingMode)).not.toBe("horizontal-tb");
    await title.hover();
    await expect(control(page, "close", "shaders")).toBeVisible();
    await expect(control(page, "pin-", "shaders")).toBeVisible();
    await expect(panel(page, "data")).toBeHidden();
});
