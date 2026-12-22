import { expect, test } from "@playwright/test";

test.describe("Shadow DOM guard and integration panel", () => {
  test("mirrors AMap dynamic styles and disables pointer events on resize iframe inside nested ShadowRoot", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1024, height: 700 });
    await page.goto("/tests/e2e/harness.html?layout=panel&theme=dark&shadow=1", {
      waitUntil: "domcontentloaded",
    });
    await page.waitForFunction(() => {
      const win = window as unknown as { __HARNESS__?: { ready?: boolean } };
      return Boolean(win.__HARNESS__?.ready);
    });
    await page.waitForTimeout(200);

    const result = await page.evaluate(() => {
      const wrapper = document.getElementById("ha-shadow-wrapper");
      const shadow = wrapper?.shadowRoot;
      const card = shadow?.querySelector("ha-amap-card");
      const mirrored = card?.querySelector("style[data-ha-amap-dynamic-style]");
      const iframe = card?.querySelector(".amap-light-host iframe");
      const logo = card?.querySelector(".amap-logo");
      const hit = shadow?.elementFromPoint(650, 350);
      const iframePe = iframe ? getComputedStyle(iframe).pointerEvents : null;
      const logoRect = logo?.getBoundingClientRect();
      return {
        mirrorText: mirrored?.textContent ?? "",
        iframePe,
        hitTag: hit?.tagName ?? "",
        logoVisibleInViewport: Boolean(
          logoRect && logoRect.bottom > 0 && logoRect.bottom <= window.innerHeight && logoRect.left >= 0,
        ),
      };
    });

    expect(result.mirrorText).toContain(".amap-dynamic-marker");
    expect(result.iframePe).toBe("none");
    expect(result.hitTag.toLowerCase()).not.toBe("iframe");
    expect(result.logoVisibleInViewport).toBe(true);
  });

  test("renders ha-amap-panel with hydrated integration config on desktop and narrow mobile", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto("/tests/e2e/harness.html?mode=panel&theme=dark", {
      waitUntil: "domcontentloaded",
    });
    await page.waitForFunction(() => {
      const win = window as unknown as { __HARNESS__?: { ready?: boolean } };
      return Boolean(win.__HARNESS__?.ready);
    });

    await expect(page.locator("ha-amap-panel")).toBeVisible();
    await expect(page.locator("ha-amap-panel ha-amap-card")).toBeVisible();
    await expect(page.locator("ha-amap-panel ha-amap-card .amap-container")).toBeVisible();

    const desktopBoxes = await page.evaluate(() => {
      const panel = document.querySelector("ha-amap-panel");
      const card = panel?.shadowRoot?.querySelector("ha-amap-card");
      const map = card?.querySelector(".amap-container");
      return {
        panelH: panel?.getBoundingClientRect().height ?? 0,
        cardH: card?.getBoundingClientRect().height ?? 0,
        mapH: map?.getBoundingClientRect().height ?? 0,
      };
    });
    expect(Math.abs(desktopBoxes.panelH - 900)).toBeLessThanOrEqual(1);
    expect(Math.abs(desktopBoxes.cardH - 844)).toBeLessThanOrEqual(1);
    expect(Math.abs(desktopBoxes.mapH - 844)).toBeLessThanOrEqual(1);

    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/tests/e2e/harness.html?mode=panel&theme=dark&safeTop=47&safeBottom=34", {
      waitUntil: "domcontentloaded",
    });
    await page.waitForFunction(() => {
      const win = window as unknown as { __HARNESS__?: { ready?: boolean } };
      return Boolean(win.__HARNESS__?.ready);
    });

    await expect(page.locator("ha-amap-panel")).toBeVisible();
    await expect(page.locator("ha-amap-panel .header-title")).toHaveText("地图 · 高德");
    await expect(page.locator('ha-amap-panel button[data-action="toggle-menu"]')).toBeVisible();
    await expect(page.locator("ha-amap-panel ha-amap-card")).toBeVisible();
    await expect(page.locator("ha-amap-panel ha-amap-card .amap-container")).toBeVisible();

    const mobileBoxes = await page.evaluate(() => {
      const sim = document.querySelector(".ha-panel-custom-sim");
      const panel = document.querySelector("ha-amap-panel");
      const card = panel?.shadowRoot?.querySelector("ha-amap-card");
      const overview = card?.shadowRoot?.querySelector("amap-overview");
      const sheet = overview?.shadowRoot?.querySelector("amap-bottom-sheet");
      return {
        simH: sim?.getBoundingClientRect().height ?? 0,
        panelH: panel?.getBoundingClientRect().height ?? 0,
        cardH: card?.getBoundingClientRect().height ?? 0,
        panelBottom: panel?.getBoundingClientRect().bottom ?? 0,
        cardBottom: card?.getBoundingClientRect().bottom ?? 0,
        sheetBottom: sheet?.getBoundingClientRect().bottom ?? 0,
      };
    });
    expect(Math.abs(mobileBoxes.simH - 844)).toBeLessThanOrEqual(1);
    expect(Math.abs(mobileBoxes.panelH - 797)).toBeLessThanOrEqual(1);
    expect(Math.abs(mobileBoxes.cardH - 741)).toBeLessThanOrEqual(1);
    expect(Math.abs(mobileBoxes.panelBottom - 844)).toBeLessThanOrEqual(1);
    expect(Math.abs(mobileBoxes.cardBottom - 844)).toBeLessThanOrEqual(1);
    expect(Math.abs(mobileBoxes.sheetBottom - 844)).toBeLessThanOrEqual(1);

    const collapsedBoxes = await page.evaluate(async () => {
      const panel = document.querySelector("ha-amap-panel");
      const card = panel?.shadowRoot?.querySelector("ha-amap-card");
      const overview = card?.shadowRoot?.querySelector("amap-overview");
      const sheet = overview?.shadowRoot?.querySelector("amap-bottom-sheet") as
        | (HTMLElement & { snapTo: (d: string, a?: boolean) => void; updateComplete: Promise<boolean> })
        | null;
      if (!sheet) {
        return null;
      }
      sheet.snapTo("collapsed", false);
      await sheet.updateComplete;
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const peek = sheet.shadowRoot?.querySelector(".peek");
      const scrollBody = sheet.shadowRoot?.querySelector(".scroll-body");
      return {
        peekBottom: peek?.getBoundingClientRect().bottom ?? 0,
        scrollOpacity: scrollBody ? getComputedStyle(scrollBody).opacity : "",
        sheetBottom: sheet.getBoundingClientRect().bottom,
      };
    });
    expect(collapsedBoxes).not.toBeNull();
    expect(collapsedBoxes!.peekBottom).toBeLessThanOrEqual(811);
    expect(collapsedBoxes!.scrollOpacity).toBe("0");
    expect(Math.abs(collapsedBoxes!.sheetBottom - 844)).toBeLessThanOrEqual(1);
  });
});
