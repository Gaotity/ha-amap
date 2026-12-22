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

    // Make sure that the CustomLayer canvas renders visible pixels and only invisible leg-bounds polylines exist.
    const trackCanvas = page.locator('ha-amap-card canvas[data-track-canvas="true"]');
    await expect(trackCanvas).toBeVisible();
    const canvasInfo = await trackCanvas.evaluate((el) => {
      const c = el as HTMLCanvasElement;
      const ctx = c.getContext("2d");
      if (!ctx || c.width === 0 || c.height === 0) return { w: c.width, h: c.height, hasOpaque: false };
      const data = ctx.getImageData(0, 0, c.width, c.height).data;
      let hasOpaque = false;
      for (let i = 3; i < data.length; i += 4) {
        if (data[i]! > 0) {
          hasOpaque = true;
          break;
        }
      }
      return { w: c.width, h: c.height, hasOpaque };
    });
    expect(canvasInfo.w).toBeGreaterThan(0);
    expect(canvasInfo.h).toBeGreaterThan(0);
    expect(canvasInfo.hasOpaque).toBe(true);

    const telemetry = await getTelemetry(page);
    expect(telemetry.customLayerRenderCount).toBeGreaterThan(0);
    expect(telemetry.polylineCount).toBeGreaterThanOrEqual(2);
    expect(telemetry.polylineSegments.every((seg) => seg.strokeOpacity === 0 && seg.strokeStyle !== "dashed")).toBe(true);
    expect(telemetry.polylineSegments.every((seg) => seg.extData === "track:leg-bounds")).toBe(true);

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
    const homeZoneMarker = page.locator('ha-amap-card .ha-amap-marker-zone[data-entity-id="zone.home"]');
    await timeline.locator('button[data-action="timeline-play"]').click();
    await expect(homeZoneMarker).toHaveAttribute("data-playback-dimmed", "playing");
    await expect(trackCanvas).toHaveCSS("z-index", "135");
    await page.waitForTimeout(350);
    const posAfterPlay = await playbackMarker.evaluate((el) => ({
      left: el.style.left,
      top: el.style.top,
    }));
    expect(posAfterPlay.left !== posAfterScrub.left || posAfterPlay.top !== posAfterScrub.top).toBe(true);

    // Verify inline speed bar exists without popover and does not overlap scrubber or status rows.
    const speedBar = timeline.locator("[data-speed-bar]");
    await expect(speedBar).toBeVisible();
    await expect(timeline.locator("[data-speed-menu]")).toHaveCount(0);

    const scrubberRowBox = await timeline.locator(".c").boundingBox();
    const speedBarBox = await speedBar.boundingBox();
    const statusRowBox = await timeline.locator(".sb").boundingBox();
    expect(scrubberRowBox).not.toBeNull();
    expect(speedBarBox).not.toBeNull();
    expect(statusRowBox).not.toBeNull();
    expect(scrubberRowBox!.y + scrubberRowBox!.height).toBeLessThanOrEqual(statusRowBox!.y + 1);
    expect(statusRowBox!.y + statusRowBox!.height).toBeLessThanOrEqual(speedBarBox!.y + 1);

    // Scrub speed slider to a non-preset value, enter custom 1.75×, then reset to 1× with double-click.
    const speedBtn = timeline.locator('button[data-action="timeline-speed"]');
    const speedSlider = timeline.locator('input[data-control="timeline-speed-slider"]');
    await speedSlider.fill("487");
    await speedSlider.dispatchEvent("input");
    await expect(speedBtn).toContainText("1.35×");

    await speedBtn.click();
    const speedInput = timeline.locator('input[data-control="timeline-speed-input"]');
    await expect(speedInput).toBeVisible();
    await speedInput.fill("1.75");
    await speedInput.press("Enter");
    await expect(speedInput).toHaveCount(0);
    await expect(speedBtn).toContainText("1.75×");

    await expect(speedBar.locator("button[data-speed]")).toHaveCount(0);
    await speedSlider.dblclick();
    await expect(speedBtn).toContainText("1×");

    // Back to list clears track bounds polylines, canvas, and playback marker.
    await page.locator('amap-overview button[data-action="back"]').click();
    await page.waitForTimeout(100);
    expect((await getTelemetry(page)).polylineCount).toBe(0);
    await expect(trackCanvas).toHaveCount(0);
    await expect(playbackMarker).toHaveCount(0);
    await expect(homeZoneMarker).not.toHaveAttribute("data-playback-dimmed");
    await expect(homeZoneMarker).toHaveCSS("opacity", "1");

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

  test("sparse 24h history renders soft-glow canvas ribbon with complete legend while dense corridor uses MockDriving, cache toggle, and leg solo", async ({
    page,
  }) => {
    const guards = await setupPageGuards(page);
    await openHarness(page, "layout=panel&theme=dark&enableRoadSnap=1");
    await waitForMapReady(page);

    // Sparse 24h history must route onto roads, render canvas ribbon, anchor dots, and a complete simulated legend.
    await page.locator('amap-overview button.entity-row[data-entity-id="person.suqing"]').click();
    const timeline = page.locator("amap-timeline");
    await expect(timeline.locator('[data-timeline-status="ready"]')).toBeVisible();
    const segGroup = timeline.locator('.seg[role="radiogroup"]');
    await expect(segGroup.locator("button[data-hours]")).toHaveCount(4);
    await expect(timeline.locator('button[data-action="timeline-road-snap"]')).toHaveCount(0);
    await expect(segGroup.locator('button[data-action="timeline-follow"]')).toHaveCount(0);
    const tgsGroup = timeline.locator(".tgs");
    await expect(tgsGroup.locator('button[data-action="timeline-road-snap"]')).toHaveCount(0);
    await expect(tgsGroup.locator('button[data-action="timeline-follow"]')).toHaveCount(1);
    await page.waitForFunction(() => {
      const win = window as unknown as { __AMAP_TELEMETRY__: MockAmapTelemetry };
      return win.__AMAP_TELEMETRY__.drivingCalls.length > 0;
    });
    const simStrip = timeline.locator('[data-timeline-confidence="simulated"]');
    await expect(simStrip).toBeVisible();
    await expect(simStrip).toContainText("高德导航拟合");
    await expect(simStrip).toContainText("时间 早→晚");
    await expect(simStrip).toContainText("实测");
    await expect(simStrip).toContainText("导航模拟");
    await expect(simStrip).toContainText("上报点");
    await expect(simStrip).toContainText("较早行程");
    await expect(simStrip).toContainText("模拟段非真实轨迹");
    const sparseCanvas = page.locator('ha-amap-card canvas[data-track-canvas="true"]');
    await expect(sparseCanvas).toBeVisible();
    const sparseCanvasOpaque = await sparseCanvas.evaluate((el) => {
      const c = el as HTMLCanvasElement;
      const ctx = c.getContext("2d");
      if (!ctx || c.width === 0 || c.height === 0) return false;
      const data = ctx.getImageData(0, 0, c.width, c.height).data;
      for (let i = 3; i < data.length; i += 4) {
        if (data[i]! > 0) return true;
      }
      return false;
    });
    expect(sparseCanvasOpaque).toBe(true);
    const sparseTelemetry = await getTelemetry(page);
    expect(sparseTelemetry.customLayerRenderCount).toBeGreaterThan(0);
    expect(sparseTelemetry.polylineCount).toBeGreaterThanOrEqual(2);
    expect(sparseTelemetry.drivingCalls.length).toBeGreaterThan(0);
    expect(sparseTelemetry.loadedPlugins).toContain("AMap.Driving");
    expect(
      sparseTelemetry.polylineSegments.every(
        (seg) => seg.strokeOpacity === 0 && seg.strokeStyle !== "dashed",
      ),
    ).toBe(true);
    const occludedAnchors = page.locator('ha-amap-card [data-track-anchor="true"][data-anchor-occluded="true"]');
    expect(await occludedAnchors.count()).toBeGreaterThanOrEqual(1);
    await expect(occludedAnchors.first()).toHaveCSS("opacity", "0");
    await expect(occludedAnchors.first()).toHaveCSS("pointer-events", "none");
    const anchorDots = page.locator('ha-amap-card [data-track-anchor="true"]:not([data-anchor-occluded="true"])');
    const visibleAnchorCount = await anchorDots.count();
    expect(visibleAnchorCount).toBeGreaterThanOrEqual(2);
    const sliderBeforeAnchor = await timeline.locator('input[data-control="timeline-slider"]').inputValue();
    await anchorDots.nth(Math.floor(visibleAnchorCount / 2)).click();
    await expect
      .poll(() => timeline.locator('input[data-control="timeline-slider"]').inputValue())
      .not.toBe(sliderBeforeAnchor);
    await expect(page.locator('ha-amap-card .amap-marker[data-entity-id="track:playback"]')).toBeVisible();
    const sparseDriveCount = sparseTelemetry.drivingCalls.length;

    // Put dense vehicle history (<=90 s and ~512 m per step) in the mock for Driving checks.
    await page.evaluate(() => {
      const win = window as unknown as {
        __HARNESS__: {
          card: { hass: { callWS?: (msg: Record<string, unknown>) => Promise<unknown>; [k: string]: unknown } };
        };
      };
      const baseHass = win.__HARNESS__.card.hass;
      const origCallWS = baseHass.callWS?.bind(baseHass);
      const t0 = Date.now() - 40 * 60_000;
      const mk = (offsetMs: number, state: string, lat: number, lng: number) => ({
        s: state,
        a: { latitude: lat, longitude: lng },
        lu: (t0 + offsetMs) / 1000,
      });
      const denseHistory = [
        mk(0, "home", 39.98412, 116.30749),
        mk(360_000, "home", 39.98412, 116.30749),
        // Leg 0: moves east past zone.home at 20 to 31 km/h.
        mk(480_000, "not_home", 39.984, 116.3195),
        mk(570_000, "not_home", 39.984, 116.3255),
        mk(660_000, "not_home", 39.984, 116.3315),
        mk(750_000, "not_home", 39.984, 116.3375),
        mk(840_000, "not_home", 39.984, 116.3435),
        // Gap > 10 min splits leg 0 and leg 1.
        mk(1_500_000, "not_home", 39.984, 116.3435),
        mk(1_590_000, "not_home", 39.984, 116.3495),
        mk(1_680_000, "not_home", 39.984, 116.3555),
        mk(1_770_000, "not_home", 39.984, 116.3615),
        mk(1_860_000, "not_home", 39.984, 116.3675),
        mk(1_950_000, "not_home", 39.984, 116.3735),
      ];
      win.__HARNESS__.card.hass = {
        ...baseHass,
        callWS: async (msg: Record<string, unknown>) => {
          if (msg.type === "history/history_during_period") {
            return { "person.suqing": denseHistory };
          }
          return origCallWS ? origCallWS(msg) : [];
        },
      };
    });

    await page.locator('amap-overview button[data-action="back"]').click();
    await page.locator('amap-overview button.entity-row[data-entity-id="person.suqing"]').click();
    await page.waitForFunction(
      (prevCount) => {
        const win = window as unknown as { __AMAP_TELEMETRY__: MockAmapTelemetry };
        return win.__AMAP_TELEMETRY__.drivingCalls.length > prevCount;
      },
      sparseDriveCount,
    );
    await expect(timeline.locator("[data-timeline-confidence]")).toBeVisible();

    const snappedTelemetry = await getTelemetry(page);
    const callCountAfterSnap = snappedTelemetry.drivingCalls.length;
    expect(callCountAfterSnap).toBeGreaterThan(sparseDriveCount);
    expect(snappedTelemetry.loadedPlugins).toContain("AMap.Driving");

    // Re-open the entity detail to verify cached road-snap reuse with zero new Driving calls.
    await page.locator('amap-overview button[data-action="back"]').click();
    await page.locator('amap-overview button.entity-row[data-entity-id="person.suqing"]').click();
    await expect(timeline.locator("[data-timeline-confidence]")).toBeVisible();
    await page.waitForTimeout(80);
    expect((await getTelemetry(page)).drivingCalls.length).toBe(callCountAfterSnap);

    // Select an away ("离家") activity row to solo that trip leg and fit the view.
    const beforeSolo = await getTelemetry(page);
    const awayRow = timeline.locator(".act-row", { hasText: "离家" }).first();
    await awayRow.click();
    await expect(awayRow).toHaveClass(/\bon\b/);
    await page.waitForTimeout(100);
    const afterSolo = await getTelemetry(page);
    expect(afterSolo.fitViewCalls.length).toBeGreaterThan(beforeSolo.fitViewCalls.length);
    expect(afterSolo.customLayerRenderCount).toBeGreaterThan(beforeSolo.customLayerRenderCount);

    expect(guards.blockedAmapUrls).toEqual([]);
    expect(guards.pageErrors).toEqual([]);
  });

  test("playback follow sets street-level zoom, preserves user zoom, pauses on dragstart, and resumes on follow click", async ({
    page,
  }) => {
    const guards = await setupPageGuards(page);
    await openHarness(page, "layout=panel&theme=dark");
    await waitForMapReady(page);

    await page.locator('amap-overview button.entity-row[data-entity-id="person.suqing"]').click();
    const timeline = page.locator("amap-timeline");
    await expect(timeline.locator('[data-timeline-status="ready"]')).toBeVisible();

    const followBtn = timeline.locator('button[data-action="timeline-follow"]');
    const playBtn = timeline.locator('button[data-action="timeline-play"]');
    await expect(followBtn).toHaveClass(/\bon\b/);

    const readMap = () =>
      page.evaluate(() => {
        const win = window as unknown as {
          __HARNESS__: {
            card: { _rn: { getMap: () => { getZoom: () => number; getCenter: () => { getLng: () => number; getLat: () => number } } } };
          };
        };
        const map = win.__HARNESS__.card._rn.getMap();
        const center = map.getCenter();
        return { zoom: map.getZoom(), lng: center.getLng(), lat: center.getLat() };
      });

    expect((await readMap()).zoom).toBe(15);

    await playBtn.click();
    await page.waitForTimeout(80);
    const startZoom = (await readMap()).zoom;
    expect(startZoom).toBeGreaterThanOrEqual(13.8);
    expect(startZoom).toBeLessThanOrEqual(15.0);

    // Wheel zoom keeps auto-follow active and marks user zoom preference.
    await page.locator("ha-amap-card .amap-light-host").dispatchEvent("wheel", { deltaY: -120, bubbles: true });
    await expect(followBtn).toHaveClass(/\bon\b/);
    await page.evaluate(() => {
      const win = window as unknown as {
        __HARNESS__: {
          card: { _rn: { getMap: () => { setZoom: (z: number) => void } } };
        };
      };
      win.__HARNESS__.card._rn.getMap().setZoom(16.6);
    });

    // Pause and play again preserves user zoom 16.6.
    await playBtn.click();
    await playBtn.click();
    await page.waitForTimeout(80);
    expect((await readMap()).zoom).toBeCloseTo(16.6, 2);

    // Drag pauses auto-follow immediately and preserves manual center.
    await page.evaluate(() => {
      const win = window as unknown as {
        __HARNESS__: {
          card: { _rn: { getMap: () => { emit: (name: string) => void; setCenter: (c: [number, number]) => void } } };
        };
      };
      const map = win.__HARNESS__.card._rn.getMap();
      map.emit("dragstart");
      map.setCenter([116.52, 39.84]);
    });
    await expect(followBtn).not.toHaveClass(/\bon\b/);

    const manualCenter = await readMap();
    await page.waitForTimeout(450);
    const afterWait = await readMap();
    expect(afterWait.lng).toBeCloseTo(manualCenter.lng, 5);
    expect(afterWait.lat).toBeCloseTo(manualCenter.lat, 5);

    // Click the follow button to restore auto-follow at the preserved zoom 16.6.
    await followBtn.click();
    await expect(followBtn).toHaveClass(/\bon\b/);
    const resumed = await readMap();
    expect(Math.abs(resumed.lng - manualCenter.lng) + Math.abs(resumed.lat - manualCenter.lat)).toBeGreaterThan(0.01);
    expect(resumed.zoom).toBeCloseTo(16.6, 2);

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

  test("aligns desktop entity detail header buttons and body margins", async ({ page }) => {
    const guards = await setupPageGuards(page);
    await page.setViewportSize({ width: 1440, height: 900 });
    await openHarness(page, "layout=panel&theme=dark");
    await waitForMapReady(page);

    await page.locator('amap-overview button.entity-row[data-entity-id="person.suqing"]').click();
    await expect(page.locator("amap-overview .desktop-header.detail")).toBeVisible();
    await expect(page.locator("amap-overview .detail-meta-list")).toBeVisible();

    // Wait until the sidebar width transition stops.
    await expect
      .poll(() =>
        page
          .locator("amap-overview .desktop-sidebar")
          .evaluate((el) => el.getBoundingClientRect().width >= 373 && el.getAnimations().length === 0),
      )
      .toBe(true);

    const backBtn = page.locator('amap-overview button[data-action="back"]');
    const collapseBtn = page.locator('amap-overview button[data-action="toggle-collapse"]');
    const backBox = await backBtn.boundingBox();
    const avatarBox = await page.locator("amap-overview .detail-header .avatar-box").boundingBox();
    const settingsBox = await page.locator('amap-overview button[data-action="entity-settings"]').boundingBox();
    const collapseBox = await collapseBtn.boundingBox();
    const metaBox = await page.locator("amap-overview .detail-meta-list").boundingBox();

    await expect(collapseBtn).toHaveClass(/\bcollapse-pill-btn\b/);
    const backPath = await backBtn.locator("svg path").getAttribute("d");
    const collapsePath = await collapseBtn.locator("svg path").getAttribute("d");
    expect(collapsePath).toContain("M5 4h14");
    expect(collapsePath).not.toBe(backPath);

    expect(backBox).not.toBeNull();
    expect(avatarBox).not.toBeNull();
    expect(settingsBox).not.toBeNull();
    expect(collapseBox).not.toBeNull();
    expect(metaBox).not.toBeNull();

    // Make sure that all three header buttons are 34px squares.
    for (const box of [backBox!, settingsBox!, collapseBox!]) {
      expect(Math.abs(box.width - 34)).toBeLessThanOrEqual(0.5);
      expect(Math.abs(box.height - 34)).toBeLessThanOrEqual(0.5);
    }

    // Make sure that the vertical centers of the header controls match within 0.5px.
    const centerY = (box: { y: number; height: number }) => box.y + box.height / 2;
    const refCenterY = centerY(backBox!);
    for (const box of [avatarBox!, settingsBox!, collapseBox!]) {
      expect(Math.abs(centerY(box) - refCenterY)).toBeLessThanOrEqual(0.5);
    }

    // Make sure that the header edges align with the body card and keep an 8px gap.
    expect(Math.abs(backBox!.x - metaBox!.x)).toBeLessThanOrEqual(0.5);
    expect(Math.abs(collapseBox!.x + collapseBox!.width - (metaBox!.x + metaBox!.width))).toBeLessThanOrEqual(0.5);
    expect(Math.abs(collapseBox!.x - (settingsBox!.x + settingsBox!.width) - 8)).toBeLessThanOrEqual(0.5);

    expect(guards.blockedAmapUrls).toEqual([]);
    expect(guards.pageErrors).toEqual([]);
  });

  test("collapsed desktop bar switches tabs in place, expands on active tab, and auto-expands on map marker click", async ({
    page,
  }) => {
    const guards = await setupPageGuards(page);
    await page.setViewportSize({ width: 1440, height: 900 });
    await openHarness(page, "layout=panel&theme=dark");
    await waitForMapReady(page);

    const card = page.locator("ha-amap-card");
    const sidebar = page.locator("amap-overview .desktop-sidebar");
    const compactTrack = page.locator("amap-overview .segmented-track.compact");

    // Make sure that the bar shows compact tabs.
    const toggleBtn = page.locator('amap-overview button[data-action="toggle-collapse"]');
    await expect(toggleBtn.locator("svg path")).toHaveAttribute("d", /M5 4h14/);
    await toggleBtn.click();
    await expect(sidebar).toHaveClass(/\bcollapsed\b/);
    await expect(toggleBtn.locator("svg path")).toHaveAttribute("d", /M5 4h14/);
    await expect(compactTrack.locator('button[data-tab="people"]')).toContainText("人");
    await expect(compactTrack.locator('button[data-tab="zones"]')).toContainText("区域");

    // Set the active tab to zones while the sidebar stays closed.
    const compactZonesTab = compactTrack.locator('button[data-tab="zones"]');
    await compactZonesTab.click();
    await expect(card).toHaveAttribute("data-tab", "zones");
    await expect(sidebar).toHaveClass(/\bcollapsed\b/);

    // Select the active tab again to open the sidebar.
    await compactZonesTab.click();
    await expect(sidebar).not.toHaveClass(/\bcollapsed\b/);

    // Close the panel. Make sure that the button and the panel have the same dimensions.
    await page.locator('amap-overview button[data-tab="people"]').click();
    await page.locator('amap-overview button.entity-row[data-entity-id="person.suqing"]').click();
    await expect(
      page.locator('amap-overview .detail-body[data-detail-entity="person.suqing"]'),
    ).toBeVisible();
    await toggleBtn.click();
    await expect(sidebar).toHaveClass(/\bcollapsed\b/);
    await expect(toggleBtn.locator("svg path")).toHaveAttribute("d", /M5 4h14/);

    const chip = page.locator("amap-overview .collapsed-chip-btn");
    await expect(chip).toBeVisible();
    await expect(chip).toContainText("苏晴");
    await expect
      .poll(() => sidebar.evaluate((el) => el.getAnimations().length))
      .toBe(0);

    const chipBox = await chip.boundingBox();
    const sidebarBox = await sidebar.boundingBox();
    expect(chipBox).not.toBeNull();
    expect(sidebarBox).not.toBeNull();
    expect(Math.abs(chipBox!.width - sidebarBox!.width)).toBeLessThanOrEqual(3);
    expect(Math.abs(chipBox!.height - sidebarBox!.height)).toBeLessThanOrEqual(3);

    // Show all markers in the map view.
    await page.locator('amap-controls button[aria-label="重置全览视野"]').click();
    await expect(sidebar).toHaveClass(/\bcollapsed\b/);
    await page.waitForTimeout(160);

    // Select a map marker while the sidebar is closed to open its panel.
    const homeMarker = page.locator('ha-amap-card .ha-amap-marker[data-entity-id="zone.home"]');
    await expect(homeMarker).toBeVisible();
    await homeMarker.click();
    await expect(sidebar).not.toHaveClass(/\bcollapsed\b/);
    await expect(
      page.locator('amap-overview .detail-body[data-detail-entity="zone.home"]'),
    ).toBeVisible();

    expect(guards.blockedAmapUrls).toEqual([]);
    expect(guards.pageErrors).toEqual([]);
  });

  test("suppresses fake tracks, playback controls, and road-snap calls on 48h stationary home jitter", async ({
    page,
  }) => {
    const guards = await setupPageGuards(page);
    await openHarness(page, "layout=panel&theme=dark&enableRoadSnap=1&hoursToShow=48");
    await waitForMapReady(page);

    const beforeTelemetry = await getTelemetry(page);
    await page.evaluate(() => {
      const win = window as unknown as {
        __HARNESS__: {
          card: { hass: { callWS?: (msg: Record<string, unknown>) => Promise<unknown>; [k: string]: unknown } };
        };
      };
      const baseHass = win.__HARNESS__.card.hass;
      const origCallWS = baseHass.callWS?.bind(baseHass);
      const baseLat = 39.98412;
      const baseLng = 116.30749;
      const mLat = 111_320;
      const mLng = mLat * Math.cos((baseLat * Math.PI) / 180);
      const nowMs = Date.now();
      const startMs = nowMs - 48 * 3_600_000;
      const jitterHistory = Array.from({ length: 30 }, (_, i) => {
        const dx = i % 2 === 0 ? 15 : -15;
        const dy = ((i % 3) - 1) * 8;
        return {
          s: "home",
          a: {
            latitude: baseLat + dy / mLat,
            longitude: baseLng + dx / mLng,
            gps_accuracy: 14,
          },
          lu: (startMs + Math.round((47.5 * 3_600_000 * i) / 29)) / 1000,
        };
      });
      win.__HARNESS__.card.hass = {
        ...baseHass,
        callWS: async (msg: Record<string, unknown>) => {
          if (msg.type === "history/history_during_period") {
            return { "person.linxi": jitterHistory };
          }
          return origCallWS ? origCallWS(msg) : [];
        },
      };
    });

    await page.locator('amap-overview button.entity-row[data-entity-id="person.linxi"]').click();
    const timeline = page.locator("amap-timeline");
    const status = timeline.locator('[data-timeline-status="stationary"]');
    await expect(status).toBeVisible();
    await expect(status).toContainText("一直在");
    await expect(status).toContainText("位置未移动");
    await page.waitForTimeout(150);

    await expect(timeline.locator(".c")).toHaveCount(0);
    await expect(timeline.locator("[data-speed-bar]")).toHaveCount(0);
    await expect(timeline.locator('[data-action="timeline-follow"]')).toHaveCount(0);
    await expect(timeline.locator("[data-timeline-confidence]")).toHaveCount(0);
    await expect(timeline.locator("[data-timeline-legend]")).toHaveCount(0);
    await expect(page.locator('ha-amap-card canvas[data-track-canvas="true"]')).toHaveCount(0);
    await expect(page.locator('ha-amap-card [data-track-anchor="true"]')).toHaveCount(0);

    const afterTelemetry = await getTelemetry(page);
    expect(afterTelemetry.polylineCount).toBe(0);
    expect(afterTelemetry.drivingCalls.length).toBe(beforeTelemetry.drivingCalls.length);
    expect(guards.blockedAmapUrls).toEqual([]);
    expect(guards.pageErrors).toEqual([]);
  });
});
