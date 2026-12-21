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

  test("shows occupancy log without playback controls on zone detail and widens desktop sidebar only in detail/edit", async ({
    page,
  }) => {
    const guards = await setupPageGuards(page);
    await openHarness(page, "layout=panel&theme=dark&withDevices=0");
    await waitForMapReady(page);

    const sidebar = page.locator("amap-overview aside.desktop-sidebar");
    const listBox = await sidebar.boundingBox();
    // 300px content width + 1px border on each side.
    expect(Math.round(listBox?.width ?? 0)).toBe(302);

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
    // 396px content width + 1px border on each side.
    expect(Math.round(detailBox?.width ?? 0)).toBe(398);

    await page.locator('amap-overview button[data-action="back"]').click();
    await page.waitForTimeout(260);
    const backBox = await sidebar.boundingBox();
    expect(Math.round(backBox?.width ?? 0)).toBe(302);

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
