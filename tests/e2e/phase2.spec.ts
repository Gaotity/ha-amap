import { expect, test, type Page } from "@playwright/test";
import type { HaAmapCardConfig } from "../../src/types/config";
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
  await page.waitForTimeout(140);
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

test.describe("HA AMap Card Phase 2 E2E", () => {
  test.use({ viewport: { width: 1280, height: 840 } });

  test("24h history trajectory, gradient polylines, timeline playback, and hours_to_show=0 disable", async ({
    page,
  }) => {
    const guards = await setupPageGuards(page);
    await openHarness(page, "layout=panel&theme=dark");
    await waitForMapReady(page);

    // Select an unzoned person to load 24h history trajectory.
    await page.locator('amap-overview button.entity-row[data-entity-id="person.suqing"]').click();
    await expect(
      page.locator('amap-overview .detail-body[data-detail-entity="person.suqing"]'),
    ).toBeVisible();

    const timeline = page.locator("amap-timeline");
    await expect(timeline).toBeVisible();
    await expect(timeline.locator('[data-timeline-status="ready"]')).toBeVisible();

    // Make sure that the WebSocket payload flags are false.
    const wsCalls = await getWsCalls(page);
    const histCall = wsCalls.find((c) => c.type === "history/history_during_period");
    expect(histCall).toBeTruthy();
    expect(histCall?.entity_ids).toEqual(["person.suqing"]);
    expect(histCall?.minimal_response).toBe(false);
    expect(histCall?.no_attributes).toBe(false);
    expect(histCall?.significant_changes_only).toBe(false);

    // Make sure that 16 to 24 polyline segments use showDir: true.
    const telemetry = await getTelemetry(page);
    expect(telemetry.polylineCount).toBeGreaterThanOrEqual(16);
    expect(telemetry.polylineCount).toBeLessThanOrEqual(24);
    for (const seg of telemetry.polylineSegments) {
      expect(seg.showDir).toBe(true);
    }
    await expect(page.locator('ha-amap-card svg.amap-vectors polyline[data-mock-polyline="true"]')).toHaveCount(
      telemetry.polylineCount,
    );

    // Make sure that zoneActivity rows render.
    expect(await timeline.locator(".act-row[data-activity-key]").count()).toBeGreaterThanOrEqual(2);

    // Scrub slider to create playback marker and read its position.
    const slider = timeline.locator('input[data-control="timeline-slider"]');
    await slider.fill("200");
    await slider.dispatchEvent("input");

    const playbackMarker = page.locator('ha-amap-card .amap-marker[data-entity-id="track:playback"]');
    await expect(playbackMarker).toBeVisible();
    const posAfterScrub = await playbackMarker.evaluate((el) => ({
      left: el.style.left,
      top: el.style.top,
    }));

    // Start playback and make sure that the playback marker moves.
    await timeline.locator('button[data-action="timeline-play"]').click();
    await page.waitForTimeout(350);
    const posAfterPlay = await playbackMarker.evaluate((el) => ({
      left: el.style.left,
      top: el.style.top,
    }));
    expect(posAfterPlay.left !== posAfterScrub.left || posAfterPlay.top !== posAfterScrub.top).toBe(true);

    // Back to list clears track polylines and playback marker.
    await page.locator('amap-overview button[data-action="back"]').click();
    await page.waitForTimeout(100);
    expect((await getTelemetry(page)).polylineCount).toBe(0);
    await expect(playbackMarker).toHaveCount(0);

    // hoursToShow=0 skips WS calls and hides timeline.
    await openHarness(page, "layout=panel&theme=dark&hoursToShow=0");
    await waitForMapReady(page);
    await page.locator('amap-overview button.entity-row[data-entity-id="person.suqing"]').click();
    await expect(
      page.locator('amap-overview .detail-body[data-detail-entity="person.suqing"]'),
    ).toBeVisible();
    await expect(page.locator("amap-timeline")).toHaveCount(0);
    expect((await getWsCalls(page)).filter((c) => c.type === "history/history_during_period")).toHaveLength(0);
    expect((await getTelemetry(page)).polylineCount).toBe(0);

    expect(guards.blockedAmapUrls).toEqual([]);
    expect(guards.pageErrors).toEqual([]);
  });

  test("4-level reverse geocoder: default off, zone short-circuit, localStorage cache across reload, and 10003 daily lock fallback", async ({
    page,
  }) => {
    const guards = await setupPageGuards(page);

    // 1. Default off: 0 plugin loads and 0 geocoder calls.
    await openHarness(page, "layout=panel&theme=dark&enableGeocoder=0");
    await waitForMapReady(page);
    const offTelemetry = await getTelemetry(page);
    expect(offTelemetry.loadedPlugins).not.toContain("AMap.Geocoder");
    expect(offTelemetry.geocoderCalls).toHaveLength(0);
    await expect(
      page.locator('amap-overview button.entity-row[data-entity-id="person.suqing"] .row-subtitle'),
    ).toContainText("离家");

    // 2. Enabled: unzoned entities geocode while zoned entities short-circuit.
    await openHarness(page, "layout=panel&theme=dark&enableGeocoder=1");
    await waitForMapReady(page);
    await expect(
      page.locator('amap-overview button.entity-row[data-entity-id="person.suqing"] .row-subtitle'),
    ).toContainText("北京市海淀区中关村大街1号", { timeout: 6000 });
    await expect(
      page.locator('amap-overview button.entity-row[data-entity-id="person.zhaoyang"] .row-subtitle'),
    ).toContainText("北京市海淀区中关村大街1号", { timeout: 6000 });

    const enabledTelemetry = await getTelemetry(page);
    expect(enabledTelemetry.loadedPlugins).toContain("AMap.Geocoder");
    // Only unzoned located entities (person.suqing and person.zhaoyang) call geocoder; zoned people short-circuit.
    expect(enabledTelemetry.geocoderCalls).toHaveLength(2);
    await expect(
      page.locator('amap-overview button.entity-row[data-entity-id="person.linxi"] .row-subtitle'),
    ).toContainText("家");

    // 3. Reload preserves localStorage cache -> 0 plugin loads and 0 geocoder calls.
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => {
      const win = window as unknown as { __HARNESS__?: { ready?: boolean } };
      return Boolean(win.__HARNESS__?.ready);
    });
    await waitForMapReady(page);
    await expect(
      page.locator('amap-overview button.entity-row[data-entity-id="person.suqing"] .row-subtitle'),
    ).toContainText("北京市海淀区中关村大街1号");
    await expect(
      page.locator('amap-overview button.entity-row[data-entity-id="person.zhaoyang"] .row-subtitle'),
    ).toContainText("北京市海淀区中关村大街1号");
    const reloadTelemetry = await getTelemetry(page);
    expect(reloadTelemetry.loadedPlugins).not.toContain("AMap.Geocoder");
    expect(reloadTelemetry.geocoderCalls).toHaveLength(0);

    // 4. Clear cache and trigger 10003 daily lock -> coordinate fallback + hint in detail meta.
    await page.evaluate(() => {
      localStorage.clear();
      const win = window as unknown as {
        __HARNESS__: {
          mockControl: { resetTelemetry: () => void };
          setGeocoderErrorCode: (code: string | null) => void;
          mountCard: (opts?: Record<string, unknown>) => void;
        };
      };
      win.__HARNESS__.mockControl.resetTelemetry();
      win.__HARNESS__.setGeocoderErrorCode("10003");
      win.__HARNESS__.mountCard({ enableGeocoder: true });
    });
    await waitForMapReady(page);
    await expect(
      page.locator('amap-overview button.entity-row[data-entity-id="person.suqing"] .row-subtitle'),
    ).toContainText(/\d{2}\.\d{4}, \d{3}\.\d{4}/, { timeout: 6000 });

    await page.locator('amap-overview button.entity-row[data-entity-id="person.suqing"]').click();
    const detail = page.locator('amap-overview .detail-body[data-detail-entity="person.suqing"]');
    await expect(detail).toBeVisible();
    await expect(detail.locator('[data-geocoder-fallback="locked"]')).toContainText(
      "逆地理已降级（今日配额保护）",
    );

    expect(guards.blockedAmapUrls).toEqual([]);
    expect(guards.pageErrors).toEqual([]);
  });

  test("visual editor getConfigElement(): native fallback, per-entity coord_type config-changed, and connectivity diagnostics", async ({
    page,
  }) => {
    const guards = await setupPageGuards(page);

    let nextDiagPayload: Record<string, unknown> = { status: "1", infocode: "10000", info: "OK" };
    const diagRequestUrls: string[] = [];
    await page.route("**/__mock_amap_diag/**", async (route) => {
      diagRequestUrls.push(route.request().url());
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(nextDiagPayload),
      });
    });

    await openHarness(page, "mode=editor");
    const editor = page.locator("ha-amap-card-editor");
    await expect(editor).toBeVisible();
    await expect(editor.locator('[data-editor-mode="fallback"]')).toBeVisible();

    // Update service_host through the standard fallback input to send config-changed.
    const hostInput = editor.locator('input[data-field="service_host"]');
    await hostInput.fill("/__mock_amap_diag");
    await hostInput.dispatchEvent("change");

    let events = await page.evaluate(() => {
      const win = window as unknown as { __HARNESS__: { editorConfigEvents: HaAmapCardConfig[] } };
      return win.__HARNESS__.editorConfigEvents;
    });
    expect(events.at(-1)?.service_host).toBe("/__mock_amap_diag");

    // Add and update per-entity coord_type override.
    await editor.locator('select[data-control="entity-select"]').selectOption("person.suqing");
    await editor.locator('select[data-control="new-coord-type"]').selectOption("wgs84");
    await editor.locator('button[data-action="add-entity-override"]').click();

    await editor.locator('select[data-entity-coord="person.suqing"]').selectOption("gcj02");
    events = await page.evaluate(() => {
      const win = window as unknown as { __HARNESS__: { editorConfigEvents: HaAmapCardConfig[] } };
      return win.__HARNESS__.editorConfigEvents;
    });
    expect(events.at(-1)?.entities).toEqual([{ entity: "person.suqing", coord_type: "gcj02" }]);

    // Click the diagnostic button for 10006, 10008, 10009, and 200 OK with /__mock_amap_diag.
    const diagBtn = editor.locator('button[data-action="test-amap"]');
    const statusBox = editor.locator("[data-diagnostic-status]");

    for (const [code, info, snippet] of [
      ["10006", "INVALID_USER_DOMAIN", "白名单"],
      ["10008", "INVALID_USER_SCODE", "securityJsCode"],
      ["10009", "USERKEY_PLAT_NOMATCH", "Web端(JS API)"],
    ] as const) {
      nextDiagPayload = { status: "0", infocode: code, info };
      await diagBtn.click();
      await expect(statusBox).toHaveAttribute("data-diagnostic-status", "error");
      await expect(statusBox).toHaveAttribute("data-diagnostic-code", code);
      await expect(statusBox).toContainText(snippet);
    }

    nextDiagPayload = { status: "1", infocode: "10000", info: "OK" };
    await diagBtn.click();
    await expect(statusBox).toHaveAttribute("data-diagnostic-status", "ok");
    await expect(statusBox).toHaveAttribute("data-diagnostic-code", "10000");

    expect(diagRequestUrls).toHaveLength(4);
    expect(guards.blockedAmapUrls).toEqual([]);
    expect(guards.pageErrors).toEqual([]);
  });
});
