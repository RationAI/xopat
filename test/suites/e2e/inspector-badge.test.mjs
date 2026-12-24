/**
 * The visualization inspector hides or shows overlays around the pointer. The
 * badge beside the pointer is what tells the user that this, not the data, is
 * why a mask disappeared; it must track the mode and go away with the inspector.
 */
import { test, expect, ensureSyntheticSlide } from "@xopat/test-harness";

const slide = ensureSyntheticSlide();

test("inspector badge follows the pointer, names the mode and leaves with the inspector",
    { tag: ["@synthetic", "@e2e"] }, async ({ xopat }) => {
        await xopat.launch({
            data: [slide.dataId],
            background: [{ dataReference: 0, name: "Synthetic" }],
            params: { bypassCookies: true, bypassCache: true, disablePluginsAutoload: true },
        });
        await xopat.waitForViewer();
        const page = xopat.page;
        const badge = page.locator(".xopat-inspector-badge");
        const box = await page.evaluate(() => {
            const r = window.VIEWER.container.getBoundingClientRect();
            return { x: r.x, y: r.y, width: r.width, height: r.height };
        });
        const at = { x: box.x + box.width * 0.3, y: box.y + box.height * 0.5 };

        await page.mouse.move(at.x, at.y);
        await expect(badge).toHaveCount(0);

        await page.evaluate(() => window.UTILITIES.toggleVisualizationInspector(true));
        await page.mouse.move(at.x + 5, at.y + 5);
        await expect(badge).toBeVisible();
        await expect(badge).toHaveAttribute("data-mode", "reveal-inside");
        const placed = await badge.boundingBox();
        expect(Math.abs(placed.x - at.x)).toBeLessThan(40);
        expect(Math.abs(placed.y - at.y)).toBeLessThan(40);

        // A mode change shows without waiting for the pointer to move.
        await page.evaluate(() => window.UTILITIES.setVisualizationInspectorMode("reveal-outside"));
        await expect(badge).toHaveAttribute("data-mode", "reveal-outside");
        await expect(badge.locator("i")).toHaveClass(/ph-eye-slash/);

        await page.evaluate(() => window.UTILITIES.toggleVisualizationInspector(false));
        await expect(badge).toBeHidden();
    });
