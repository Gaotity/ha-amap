import { expect, test, type Page } from "@playwright/test";
import type { MockAmapTelemetry } from "./mock-amap";

const HARNESS_PATH = "/tests/e2e/harness.html";

async function setupPageGuards(page: Page): Promise<{
  blockedAmapUrls: string[];
  pageErrors: string[];
}> {
  const blockedAmapUrls: string[] = [];
  const pageErrors: string[] = [];

  await page.route("**/*.amap.com/**", async (route) => {
    blockedAmapUrls.push(route.request().url());
    await route.abort();
  });

  page.on("pageerror", (error) => {
    pageErrors.push(error.message);
  });

  return { blockedAmapUrls, pageErrors };
}

async function openHarness(page: Page, query = ""): Promise<void> {
  const url = query ? `${HARNESS_PATH}?${query}` : HARNESS_PATH;
  await page.goto(url, { waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => {
    const win = window as unknown as { __HARNESS__?: { ready?: boolean } };
    return Boolean(win.__HARNESS__?.ready);
  });
}

async function waitForMapReady(page: Page): Promise<void> {
  await expect(page.locator("ha-amap-card")).toBeVisible();
  await expect(page.locator("ha-amap-card .amap-container")).toBeVisible();
  await page.waitForTimeout(160);
}

async function getTelemetry(page: Page): Promise<MockAmapTelemetry> {
  return page.evaluate(() => {
    const win = window as unknown as { __AMAP_TELEMETRY__: MockAmapTelemetry };
    return JSON.parse(JSON.stringify(win.__AMAP_TELEMETRY__)) as MockAmapTelemetry;
  });
}

async function getWsCalls(page: Page): Promise<Array<Record<string, unknown>>> {
  return page.evaluate(() => {
    const win = window as unknown as {
      __HARNESS__: { wsCalls: Array<Record<string, unknown>> };
    };
    return JSON.parse(JSON.stringify(win.__HARNESS__.wsCalls)) as Array<Record<string, unknown>>;
  });
}

test.describe("HA AMap Phase 3 visual zone editor and timeline polish", () => {
  test.use({ viewport: { width: 1280, height: 840 } });

  test("blocks edit UI and never loads AMap.CircleEditor for non-admins or disabled cards", async ({
    page,
  }) => {
    const guards = await setupPageGuards(page);

    await openHarness(page, "layout=panel&theme=dark&isAdmin=0&enableZoneEdit=1");
    await waitForMapReady(page);
    await page.locator('amap-overview button[data-tab="zones"]').click();
    await expect(page.locator('amap-overview button[data-action="zone-create"]')).toHaveCount(0);

    await page.locator('amap-overview button.entity-row[data-entity-id="zone.home"]').click();
    await expect(page.locator('amap-overview button[data-action="zone-edit"]')).toHaveCount(0);
    expect((await getTelemetry(page)).loadedPlugins).not.toContain("AMap.CircleEditor");

    await openHarness(page, "layout=panel&theme=dark&isAdmin=1&enableZoneEdit=0");
    await waitForMapReady(page);
    await page.locator('amap-overview button[data-tab="zones"]').click();
    await expect(page.locator('amap-overview button[data-action="zone-create"]')).toHaveCount(0);
    expect((await getTelemetry(page)).loadedPlugins).not.toContain("AMap.CircleEditor");

    expect(guards.blockedAmapUrls).toEqual([]);
    expect(guards.pageErrors).toEqual([]);
  });

  test("shows occupancy log without playback controls on zone detail and adapts desktop sidebar size", async ({
    page,
  }) => {
    const guards = await setupPageGuards(page);
    await openHarness(page, "layout=panel&theme=dark&withDevices=0");
    await waitForMapReady(page);

    const card = page.locator("ha-amap-card");
    await expect(card).toHaveAttribute("data-device-tier", "desktop");

    const cardBox = await card.boundingBox();
    const maxRailHeight = Math.round((cardBox?.height ?? 0) - 24);
    expect(maxRailHeight).toBe(760);
    const sidebar = page.locator("amap-overview aside.desktop-sidebar");
    const listBox = await sidebar.boundingBox();
    // 304px content width + 1px border on each side.
    expect(Math.round(listBox?.width ?? 0)).toBe(306);
    expect(Math.round(listBox?.height ?? 0)).toBeLessThan(420);

    await page.locator('amap-overview button[data-tab="zones"]').click();
    await page.locator('amap-overview button.entity-row[data-entity-id="zone.home"]').click();

    await expect(page.locator("amap-timeline .t")).toContainText("驻留记录");
    await expect(page.locator("amap-timeline .c")).toHaveCount(0);
    const activityRows = page.locator("amap-timeline .act-row");
    expect(await activityRows.count()).toBeGreaterThanOrEqual(6);

    const listMaxHeight = await page.locator("amap-timeline .al").evaluate((el) => getComputedStyle(el).maxHeight);
    expect(listMaxHeight).toBe("none");

    await page.waitForTimeout(260);
    const detailBox = await sidebar.boundingBox();
    // 372px content width + 1px border on each side.
    expect(Math.round(detailBox?.width ?? 0)).toBe(374);
    expect(Math.round(detailBox?.height ?? 0)).toBeLessThanOrEqual(maxRailHeight);

    await page.locator('amap-overview button[data-action="back"]').click();
    await page.waitForTimeout(260);
    const backBox = await sidebar.boundingBox();
    expect(Math.round(backBox?.width ?? 0)).toBe(306);
    expect(Math.round(backBox?.height ?? 0)).toBeLessThan(420);

    // Inject many occupancy rows in desktop detail view and verify header/meta/nav stay pinned while .al scrolls.
    await page.locator('amap-overview button.entity-row[data-entity-id="zone.home"]').click();
    await page.evaluate(async () => {
      const cardEl = document.querySelector("ha-amap-card");
      const overview = cardEl?.shadowRoot?.querySelector("amap-overview");
      const tl = overview?.shadowRoot?.querySelector("amap-timeline") as (HTMLElement & {
        zoneActivity: Array<Record<string, unknown>>;
        updateComplete: Promise<boolean>;
      }) | null;
      if (!tl) throw new Error("Missing amap-timeline");
      const base = Date.now() - 25 * 600_000;
      tl.zoneActivity = Array.from({ length: 28 }, (_, i) => ({
        key: `synth:${i}`,
        zoneId: "zone.home",
        label: i % 2 === 0 ? `2 人（林夕、陈默） #${i}` : `此地无人 #${i}`,
        zoneColor: "#03a9f4",
        startMs: base + i * 600_000,
        endMs: base + (i + 1) * 600_000,
        durationMs: 600_000,
        isCurrent: i === 0,
        gcjLng: 116.31,
        gcjLat: 39.98,
      }));
      await tl.updateComplete;
    });
    await page.waitForTimeout(260);
    const alLoc = page.locator("amap-timeline .al");
    expect(await alLoc.evaluate((el) => getComputedStyle(el).maxHeight)).toBe("none");
    const overflow = await alLoc.evaluate((el) => ({ sh: el.scrollHeight, ch: el.clientHeight }));
    expect(overflow.sh).toBeGreaterThan(overflow.ch + 80);

    const metaY0 = (await page.locator("amap-overview .detail-meta-list").boundingBox())?.y ?? -1;
    const navY0 = (await page.locator("amap-overview .nav-actions").boundingBox())?.y ?? -1;
    const tlHeadY0 = (await page.locator("amap-timeline .h").boundingBox())?.y ?? -1;
    const scrolledTop = await alLoc.evaluate((el) => {
      el.scrollTop = 240;
      return el.scrollTop;
    });
    expect(scrolledTop).toBeGreaterThan(0);
    expect((await page.locator("amap-overview .detail-meta-list").boundingBox())?.y).toBe(metaY0);
    expect((await page.locator("amap-overview .nav-actions").boundingBox())?.y).toBe(navY0);
    expect((await page.locator("amap-timeline .h").boundingBox())?.y).toBe(tlHeadY0);
    // content-box max-height (calc(100% - 24px)) plus 1px border on top and bottom.
    expect(Math.round((await sidebar.boundingBox())?.height ?? 0)).toBeLessThanOrEqual(maxRailHeight + 2);

    expect(guards.blockedAmapUrls).toEqual([]);
    expect(guards.pageErrors).toEqual([]);
  });

  test("searches global places, aligns toolbar, toggles custom MDI input, pins footer, and relocates editor center", async ({
    page,
  }) => {
    const guards = await setupPageGuards(page);
    await openHarness(page, "mode=panel&theme=dark&isAdmin=1&enableZoneEdit=1");
    await waitForMapReady(page);

    const sidebar = page.locator("amap-overview aside.desktop-sidebar");
    const globalInput = page.locator('amap-overview input[data-place-search="global"]');

    // Check unified single-row toolbar alignment on zones tab.
    await page.locator('amap-overview button[data-tab="zones"]').click();
    const createBtn = page.locator('amap-overview button[data-action="zone-create"]');
    await expect(createBtn).toBeVisible();
    const sBox = await globalInput.boundingBox();
    const cBox = await createBtn.boundingBox();
    expect(sBox).not.toBeNull();
    expect(cBox).not.toBeNull();
    expect(Math.abs((sBox?.y ?? 0) - (cBox?.y ?? 0))).toBeLessThanOrEqual(4);

    await globalInput.fill("咖啡");
    const coffeeOption = page.locator('amap-overview [data-place-results="global"] button[data-place-result-id="mock-poi-coffee-1"]');
    await expect(coffeeOption).toBeVisible();
    await coffeeOption.click();

    await expect(page.locator('ha-amap-card [data-picked-place-marker="true"]')).toBeVisible();
    await expect(page.locator("amap-overview [data-picked-place-card]")).toBeVisible();
    await expect(page.locator("amap-overview [data-picked-place-card]")).toContainText("星河精品咖啡");

    await page.locator('amap-overview button[data-action="zone-create-at-place"]').click();
    await expect(page.locator('amap-overview [data-zone-editor="create"]')).toBeVisible();
    await expect(page.locator('amap-overview input[data-zone-field="name"]')).toHaveValue("星河精品咖啡");
    await expect(page.locator('ha-amap-card [data-picked-place-marker="true"]')).toHaveCount(0);

    // Custom MDI input starts hidden for preset icon and toggles cleanly.
    const iconInput = page.locator('amap-overview input[data-zone-field="icon"]');
    const iconToggle = page.locator('amap-overview button[data-action="toggle-custom-icon"]');
    await expect(iconInput).toHaveCount(0);
    await iconToggle.click();
    await expect(iconInput).toBeVisible();
    await iconToggle.click();
    await expect(iconInput).toHaveCount(0);

    await page.waitForTimeout(260);
    const cardBox = await page.locator("ha-amap-card").boundingBox();
    const maxRailHeight = Math.round((cardBox?.height ?? 0) - 24);
    expect(maxRailHeight).toBe(760);
    const editBox = await sidebar.boundingBox();
    // 336px content width + 1px border on each side.
    expect(Math.round(editBox?.width ?? 0)).toBe(338);
    expect(Math.round(editBox?.height ?? 0)).toBeLessThanOrEqual(maxRailHeight);
    const footerOutsideScroll = await sidebar.evaluate((el) => {
      const footer = el.querySelector(".zone-footer");
      const scroll = el.querySelector(".desktop-scroll");
      return Boolean(footer && scroll && footer.parentElement === el && !scroll.contains(footer));
    });
    expect(footerOutsideScroll).toBe(true);

    const wgsBefore = await page.locator("amap-overview [data-zone-wgs84]").textContent();
    await page.locator('amap-overview input[data-place-search="zone"]').fill("科技园");
    const parkOption = page.locator('amap-overview [data-place-results="zone"] button[data-place-result-id="mock-poi-park-1"]');
    await expect(parkOption).toBeVisible();
    await parkOption.click();

    await expect(page.locator('amap-overview input[data-zone-field="name"]')).toHaveValue("中关村软件园");
    await expect(page.locator("amap-overview [data-zone-wgs84]")).not.toHaveText(wgsBefore ?? "");

    expect(guards.blockedAmapUrls).toEqual([]);
    expect(guards.pageErrors).toEqual([]);
  });

  test("creates, drags/resizes, edits, guards YAML zone, and deletes storage zones in panel mode", async ({
    page,
  }) => {
    const guards = await setupPageGuards(page);
    await openHarness(page, "mode=panel&theme=dark&isAdmin=1&withReadonlyZone=1");
    await waitForMapReady(page);

    await page.locator('amap-overview button[data-tab="zones"]').click();
    await expect(page.locator('amap-overview button[data-action="zone-create"]')).toBeVisible();

    // Open create editor and verify first-party drag handles mount without loading AMap.CircleEditor.
    await page.locator('amap-overview button[data-action="zone-create"]').click();
    await expect(page.locator('amap-overview [data-zone-editor="create"]')).toBeVisible();
    const centerHandle = page.locator('ha-amap-card [data-circle-handle="center"]');
    const radiusHandle = page.locator('ha-amap-card [data-circle-handle="radius"]');
    await expect(centerHandle).toBeVisible();
    await expect(radiusHandle).toBeVisible();
    const radiusPill = page.locator("ha-amap-card [data-zone-radius-pill]");
    await expect(radiusPill).toBeVisible();
    await expect(radiusPill).toHaveText("150 m");
    const pillBg = await radiusPill.evaluate((el) => getComputedStyle(el).backgroundColor);
    expect(pillBg).not.toBe("rgb(255, 255, 255)");

    const openTelemetry = await getTelemetry(page);
    expect(openTelemetry.loadedPlugins).not.toContain("AMap.CircleEditor");
    expect(openTelemetry.circleEditorOpenCount).toBe(0);

    // Drag radius handle outward and verify pill and sidebar input both update live.
    const radiusInput = page.locator('amap-overview input[data-zone-field="radius-number"]');
    await expect(radiusInput).toHaveValue("150");
    const rBox = await radiusHandle.boundingBox();
    expect(rBox).not.toBeNull();
    if (rBox) {
      await page.mouse.move(rBox.x + rBox.width / 2, rBox.y + rBox.height / 2);
      await page.mouse.down();
      await page.mouse.move(rBox.x + rBox.width / 2 + 55, rBox.y + rBox.height / 2);
      await page.mouse.up();
    }
    await expect(radiusPill).not.toHaveText("150 m");
    await expect(radiusInput).not.toHaveValue("150");

    // Drag center handle and verify WGS-84 display updates live.
    const wgsBeforeDrag = await page.locator("amap-overview [data-zone-wgs84]").textContent();
    const cBox = await centerHandle.boundingBox();
    expect(cBox).not.toBeNull();
    if (cBox) {
      await page.mouse.move(cBox.x + cBox.width / 2, cBox.y + cBox.height / 2);
      await page.mouse.down();
      await page.mouse.move(cBox.x + cBox.width / 2 + 45, cBox.y + cBox.height / 2 - 30);
      await page.mouse.up();
    }
    await page.waitForTimeout(80);
    const wgsAfterDrag = await page.locator("amap-overview [data-zone-wgs84]").textContent();
    expect(wgsAfterDrag).not.toBe(wgsBeforeDrag);

    // Click map container and verify draft center moves again.
    await page.locator("ha-amap-card .amap-container").click({ position: { x: 760, y: 420 } });
    await page.waitForTimeout(100);
    const wgsAfterClick = await page.locator("amap-overview [data-zone-wgs84]").textContent();
    expect(wgsAfterClick).not.toBe(wgsAfterDrag);

    await page.locator('amap-overview input[data-zone-field="name"]').fill("测试咖啡店");
    await page.locator('amap-overview button[data-zone-icon="mdi:cart"]').click();
    await page.locator('amap-overview input[data-zone-field="radius-number"]').fill("220");
    await expect(radiusPill).toHaveText("220 m");
    await page.locator('amap-overview input[data-zone-field="passive"]').check();
    await page.locator('amap-overview button[data-action="zone-save"]').click();

    await expect(page.locator('amap-overview [data-zone-editor]')).toHaveCount(0);
    await expect(page.locator('amap-overview .detail-body[data-detail-entity="zone.custom_5"]')).toBeVisible();

    let wsCalls = await getWsCalls(page);
    const createCall = wsCalls.find((c) => c.type === "zone/create");
    expect(createCall).toBeTruthy();
    expect(createCall?.name).toBe("测试咖啡店");
    expect(createCall?.icon).toBe("mdi:cart");
    expect(createCall?.radius).toBe(220);
    expect(createCall?.passive).toBe(true);
    expect(Number.isInteger(createCall?.radius)).toBe(true);

    // Edit zone.work and verify entity registry unique_id resolution.
    await page.locator('amap-overview button[data-action="back"]').click();
    await page.locator('amap-overview button.entity-row[data-entity-id="zone.work"]').click();
    await page.locator('amap-overview button[data-action="zone-edit"]').click();
    await expect(page.locator('amap-overview [data-zone-editor="edit"]')).toBeVisible();
    await page.locator('amap-overview input[data-zone-field="name"]').fill("总部办公室");
    await page.locator('amap-overview input[data-zone-field="radius-number"]').fill("320");
    await page.locator('amap-overview button[data-action="zone-save"]').click();
    await expect(page.locator('amap-overview [data-zone-editor]')).toHaveCount(0);

    wsCalls = await getWsCalls(page);
    const updateCall = wsCalls.find((c) => c.type === "zone/update");
    expect(updateCall).toMatchObject({
      type: "zone/update",
      zone_id: "storage_work_01",
      name: "总部办公室",
      radius: 320,
    });

    // Verify read-only YAML zone shows read-only tag and hides edit button.
    await page.locator('amap-overview button[data-action="back"]').click();
    await page.locator('amap-overview button.entity-row[data-entity-id="zone.yaml_readonly"]').click();
    await expect(page.locator('amap-overview [data-zone-readonly="yaml"]')).toBeVisible();
    await expect(page.locator('amap-overview button[data-action="zone-edit"]')).toHaveCount(0);

    // Delete created storage zone through two-step confirmation.
    await page.locator('amap-overview button[data-action="back"]').click();
    await page.locator('amap-overview button.entity-row[data-entity-id="zone.custom_5"]').click();
    await page.locator('amap-overview button[data-action="zone-edit"]').click();
    await page.locator('amap-overview button[data-action="zone-delete-prompt"]').click();
    await page.locator('amap-overview button[data-action="zone-delete-confirm"]').click();
    await expect(page.locator('amap-overview [data-zone-editor]')).toHaveCount(0);

    wsCalls = await getWsCalls(page);
    expect(wsCalls.find((c) => c.type === "zone/delete")).toMatchObject({
      type: "zone/delete",
      zone_id: "custom_5",
    });

    expect(guards.blockedAmapUrls).toEqual([]);
    expect(guards.pageErrors).toEqual([]);
  });

  test("edits zone.home through config/core/update with integer radius and no delete control", async ({
    page,
  }) => {
    const guards = await setupPageGuards(page);
    await openHarness(page, "mode=panel&theme=dark&isAdmin=1");
    await waitForMapReady(page);

    await page.locator('amap-overview button[data-tab="zones"]').click();
    await page.locator('amap-overview button.entity-row[data-entity-id="zone.home"]').click();
    await page.locator('amap-overview button[data-action="zone-edit"]').click();

    await expect(page.locator('amap-overview [data-zone-editor="edit"]')).toBeVisible();
    await expect(page.locator('amap-overview button[data-action="zone-delete-prompt"]')).toHaveCount(0);
    await expect(page.locator('amap-overview input[data-zone-field="passive"]')).toHaveCount(0);

    await page.locator('amap-overview input[data-zone-field="name"]').fill("我的家");
    await page.locator('amap-overview input[data-zone-field="radius-number"]').fill("180");
    await page.locator('amap-overview button[data-action="zone-save"]').click();
    await expect(page.locator('amap-overview [data-zone-editor]')).toHaveCount(0);

    const wsCalls = await getWsCalls(page);
    const coreUpdate = wsCalls.find((c) => c.type === "config/core/update");
    expect(coreUpdate).toBeTruthy();
    expect(coreUpdate?.location_name).toBe("我的家");
    expect(coreUpdate?.radius).toBe(180);
    expect(Number.isInteger(coreUpdate?.radius)).toBe(true);

    expect(guards.blockedAmapUrls).toEqual([]);
    expect(guards.pageErrors).toEqual([]);
  });
});

test.describe("Responsive 3-tier sizing and mobile keyboard-safe search", () => {
  test("tablet 768x1024 uses tablet tier card dimensions and 40px touch controls", async ({
    page,
  }) => {
    const guards = await setupPageGuards(page);
    await page.setViewportSize({ width: 768, height: 1024 });
    await openHarness(page, "layout=panel&theme=dark");
    await waitForMapReady(page);

    const card = page.locator("ha-amap-card");
    await expect(card).toHaveAttribute("data-device-tier", "tablet");
    const listBox = await page.locator("amap-overview aside.desktop-sidebar").boundingBox();
    // 288px content width + 1px border on each side.
    expect(Math.round(listBox?.width ?? 0)).toBe(290);
    expect(Math.round(listBox?.height ?? 0)).toBeLessThan(420);

    const ctrlBox = await page.locator('amap-controls button[data-control="zoom-in"]').boundingBox();
    expect(Math.round(ctrlBox?.width ?? 0)).toBe(40);
    expect(Math.round(ctrlBox?.height ?? 0)).toBe(40);

    expect(guards.blockedAmapUrls).toEqual([]);
    expect(guards.pageErrors).toEqual([]);
  });

  test("mobile 390x844 uses 40px controls, 16px search font, and snaps detent on focus and select", async ({
    page,
  }) => {
    const guards = await setupPageGuards(page);
    await page.setViewportSize({ width: 390, height: 844 });
    await openHarness(page, "layout=panel&theme=dark&snap=half");
    await waitForMapReady(page);

    const card = page.locator("ha-amap-card");
    await expect(card).toHaveAttribute("data-device-tier", "mobile");

    const ctrlBox = await page.locator('amap-controls button[data-control="zoom-in"]').boundingBox();
    expect(Math.round(ctrlBox?.width ?? 0)).toBe(40);
    expect(Math.round(ctrlBox?.height ?? 0)).toBe(40);

    const globalInput = page.locator('amap-overview input[data-place-search="global"]');
    const fontSize = await globalInput.evaluate((el) => getComputedStyle(el).fontSize);
    expect(fontSize).toBe("16px");

    await globalInput.focus();
    await expect(card).toHaveAttribute("data-detent", "full");

    await globalInput.fill("咖啡");
    const coffeeOption = page.locator('amap-overview [data-place-results="global"] button[data-place-result-id="mock-poi-coffee-1"]');
    await expect(coffeeOption).toBeVisible();
    await coffeeOption.click();
    await expect(card).toHaveAttribute("data-detent", "half");

    expect(guards.blockedAmapUrls).toEqual([]);
    expect(guards.pageErrors).toEqual([]);
  });
});
