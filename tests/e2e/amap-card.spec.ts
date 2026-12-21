import { expect, test, type CDPSession, type Page } from "@playwright/test";
import type { MockAmapTelemetry } from "./mock-amap";

const HARNESS_PATH = "/tests/e2e/harness.html";

interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
  right: number;
  bottom: number;
}

interface HarnessMoreInfoEvent {
  entityId?: string;
  view?: string;
}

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
  await expect(page.locator("ha-amap-card .amap-logo")).toBeVisible();
  // Waits for initial fitView and ResizeObserver layout pass to finish.
  await page.waitForTimeout(160);
}

async function getTelemetry(page: Page): Promise<MockAmapTelemetry> {
  return page.evaluate(() => {
    const win = window as unknown as { __AMAP_TELEMETRY__: MockAmapTelemetry };
    return JSON.parse(JSON.stringify(win.__AMAP_TELEMETRY__)) as MockAmapTelemetry;
  });
}

async function getMoreInfoEvents(page: Page): Promise<HarnessMoreInfoEvent[]> {
  return page.evaluate(() => {
    const win = window as unknown as {
      __HARNESS__: { moreInfoEvents: HarnessMoreInfoEvent[] };
    };
    return [...win.__HARNESS__.moreInfoEvents];
  });
}

async function getBox(page: Page, selector: string): Promise<Box> {
  const locator = page.locator(selector);
  await expect(locator).toBeVisible();
  const box = await locator.boundingBox();
  if (!box) {
    throw new Error(`Missing bounding box for selector: ${selector}`);
  }
  return {
    ...box,
    right: box.x + box.width,
    bottom: box.y + box.height,
  };
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function cdpTouchSwipe(
  cdp: CDPSession,
  startX: number,
  startY: number,
  endX: number,
  endY: number,
  steps: number,
  stepDelayMs: number,
): Promise<void> {
  await cdp.send("Input.dispatchTouchEvent", {
    type: "touchStart",
    touchPoints: [{ x: startX, y: startY, radiusX: 6, radiusY: 6, force: 1, id: 0 }],
  });

  for (let i = 1; i <= steps; i += 1) {
    const ratio = i / steps;
    const x = Math.round(startX + (endX - startX) * ratio);
    const y = Math.round(startY + (endY - startY) * ratio);
    await sleep(stepDelayMs);
    await cdp.send("Input.dispatchTouchEvent", {
      type: "touchMove",
      touchPoints: [{ x, y, radiusX: 6, radiusY: 6, force: 1, id: 0 }],
    });
  }

  await sleep(stepDelayMs);
  await cdp.send("Input.dispatchTouchEvent", {
    type: "touchEnd",
    touchPoints: [],
  });
}

async function cdpTouchTap(cdp: CDPSession, x: number, y: number): Promise<void> {
  await cdp.send("Input.dispatchTouchEvent", {
    type: "touchStart",
    touchPoints: [{ x, y, radiusX: 6, radiusY: 6, force: 1, id: 0 }],
  });
  await sleep(30);
  await cdp.send("Input.dispatchTouchEvent", {
    type: "touchEnd",
    touchPoints: [],
  });
}

test.describe("HA AMap Card E2E", () => {
  test.describe("Mobile CDP touch gestures & nested scroll (390x844)", () => {
    test.use({
      viewport: { width: 390, height: 844 },
      hasTouch: true,
      isMobile: true,
    });

    test("drags handle across half, full, collapsed detents and handles fast flicks", async ({
      page,
      context,
    }) => {
      const guards = await setupPageGuards(page);
      await openHarness(page, "layout=panel&theme=dark");
      await waitForMapReady(page);

      const card = page.locator("ha-amap-card");
      await expect(card).toHaveAttribute("data-layout-mode", "mobile");
      await expect(card).toHaveAttribute("data-detent", "half");

      const cdp = await context.newCDPSession(page);

      // Drags handle up from half to full.
      let grabber = await getBox(page, "amap-bottom-sheet .grabber-btn");
      await cdpTouchSwipe(
        cdp,
        Math.round(grabber.x + grabber.width / 2),
        Math.round(grabber.y + grabber.height / 2),
        Math.round(grabber.x + grabber.width / 2),
        90,
        14,
        24,
      );
      await page.waitForTimeout(360);
      await expect(card).toHaveAttribute("data-detent", "full");

      // Drags handle down slowly from full to half.
      grabber = await getBox(page, "amap-bottom-sheet .grabber-btn");
      await cdpTouchSwipe(
        cdp,
        Math.round(grabber.x + grabber.width / 2),
        Math.round(grabber.y + grabber.height / 2),
        Math.round(grabber.x + grabber.width / 2),
        450,
        16,
        28,
      );
      await page.waitForTimeout(360);
      await expect(card).toHaveAttribute("data-detent", "half");

      // Drags handle down slowly from half to collapsed.
      grabber = await getBox(page, "amap-bottom-sheet .grabber-btn");
      await cdpTouchSwipe(
        cdp,
        Math.round(grabber.x + grabber.width / 2),
        Math.round(grabber.y + grabber.height / 2),
        Math.round(grabber.x + grabber.width / 2),
        790,
        14,
        28,
      );
      await page.waitForTimeout(360);
      await expect(card).toHaveAttribute("data-detent", "collapsed");

      // Fast flick up from collapsed jumps to half or full.
      grabber = await getBox(page, "amap-bottom-sheet .grabber-btn");
      await cdpTouchSwipe(
        cdp,
        Math.round(grabber.x + grabber.width / 2),
        Math.round(grabber.y + grabber.height / 2),
        Math.round(grabber.x + grabber.width / 2),
        Math.round(grabber.y - 160),
        4,
        10,
      );
      await page.waitForTimeout(360);
      const detentAfterUpFlick = await card.getAttribute("data-detent");
      expect(["half", "full"]).toContain(detentAfterUpFlick);

      // Moves to full first, then verifies fast flick down moves downward.
      if (detentAfterUpFlick !== "full") {
        grabber = await getBox(page, "amap-bottom-sheet .grabber-btn");
        await cdpTouchSwipe(
          cdp,
          Math.round(grabber.x + grabber.width / 2),
          Math.round(grabber.y + grabber.height / 2),
          Math.round(grabber.x + grabber.width / 2),
          90,
          12,
          24,
        );
        await page.waitForTimeout(360);
        await expect(card).toHaveAttribute("data-detent", "full");
      }

      grabber = await getBox(page, "amap-bottom-sheet .grabber-btn");
      await cdpTouchSwipe(
        cdp,
        Math.round(grabber.x + grabber.width / 2),
        Math.round(grabber.y + grabber.height / 2),
        Math.round(grabber.x + grabber.width / 2),
        Math.round(grabber.y + 180),
        4,
        10,
      );
      await page.waitForTimeout(360);
      const detentAfterDownFlick = await card.getAttribute("data-detent");
      expect(["half", "collapsed"]).toContain(detentAfterDownFlick);

      expect(guards.blockedAmapUrls).toEqual([]);
      expect(guards.pageErrors).toEqual([]);
    });

    test("locks nested scroll in full detent without stealing mid-scroll, then collapses after lift", async ({
      page,
      context,
    }) => {
      const guards = await setupPageGuards(page);
      await openHarness(page, "layout=panel&theme=dark&manyPeople=1&snap=full");
      await waitForMapReady(page);

      const card = page.locator("ha-amap-card");
      await expect(card).toHaveAttribute("data-detent", "full");

      const scrollBody = page.locator("amap-bottom-sheet .scroll-body");
      const scrollMetrics = await scrollBody.evaluate((el) => ({
        scrollHeight: el.scrollHeight,
        clientHeight: el.clientHeight,
      }));
      expect(scrollMetrics.scrollHeight).toBeGreaterThan(scrollMetrics.clientHeight + 80);

      const box = await getBox(page, "amap-bottom-sheet .scroll-body");
      const centerX = Math.round(box.x + box.width / 2);
      const cdp = await context.newCDPSession(page);

      // Swipes up to scroll the list down.
      await cdpTouchSwipe(cdp, centerX, Math.round(box.y + 420), centerX, Math.round(box.y + 160), 12, 16);
      await page.waitForTimeout(180);

      const scrolledTop = await scrollBody.evaluate((el) => el.scrollTop);
      expect(scrolledTop).toBeGreaterThan(40);
      await expect(card).toHaveAttribute("data-detent", "full");

      // Swipes down past scrollTop === 0 in one continuous drag without lift.
      await cdpTouchSwipe(cdp, centerX, Math.round(box.y + 150), centerX, Math.round(box.y + 520), 20, 18);
      await page.waitForTimeout(260);

      const topAfterContinuousPull = await scrollBody.evaluate((el) => el.scrollTop);
      expect(topAfterContinuousPull).toBe(0);
      await expect(card).toHaveAttribute("data-detent", "full");

      // Lifts finger and starts a new downward swipe from scrollTop === 0.
      await cdpTouchSwipe(cdp, centerX, Math.round(box.y + 140), centerX, Math.round(box.y + 560), 16, 22);
      await page.waitForTimeout(360);

      const detentAfterFreshPull = await card.getAttribute("data-detent");
      expect(["half", "collapsed"]).toContain(detentAfterFreshPull);

      expect(guards.blockedAmapUrls).toEqual([]);
      expect(guards.pageErrors).toEqual([]);
    });

    test("taps person row to open half detail with navigation buttons and admin-gated settings gear", async ({
      page,
      context,
    }) => {
      const guards = await setupPageGuards(page);
      await openHarness(page, "layout=panel&theme=dark&isAdmin=1&snap=collapsed");
      await waitForMapReady(page);

      const card = page.locator("ha-amap-card");
      await expect(card).toHaveAttribute("data-detent", "collapsed");

      const cdp = await context.newCDPSession(page);

      // Opens sheet to half, then taps person.linxi via real CDP touch.
      const grabber = await getBox(page, "amap-bottom-sheet .grabber-btn");
      await cdpTouchTap(
        cdp,
        Math.round(grabber.x + grabber.width / 2),
        Math.round(grabber.y + grabber.height / 2),
      );
      await page.waitForTimeout(360);
      await expect(card).toHaveAttribute("data-detent", "half");

      const rowBox = await getBox(page, 'amap-overview button.entity-row[data-entity-id="person.linxi"]');
      await cdpTouchTap(
        cdp,
        Math.round(rowBox.x + rowBox.width / 2),
        Math.round(rowBox.y + rowBox.height / 2),
      );
      await page.waitForTimeout(240);

      await expect(card).toHaveAttribute("data-detent", "half");
      const detail = page.locator('amap-overview .detail-body[data-detail-entity="person.linxi"]');
      await expect(detail).toBeVisible();
      await expect(page.locator('amap-overview a[data-nav="amap"]')).toContainText("高德地图导航");
      await expect(page.locator('amap-overview a[data-nav="apple"]')).toContainText("Apple Maps");

      const settingsBtn = page.locator('amap-overview button[data-action="entity-settings"]');
      await expect(settingsBtn).toBeVisible();
      await settingsBtn.click();

      const moreInfoEvents = await getMoreInfoEvents(page);
      expect(moreInfoEvents).toEqual([{ entityId: "person.linxi", view: "settings" }]);

      const telemetry = await getTelemetry(page);
      expect(telemetry.zoomAndCenterCalls.length).toBeGreaterThan(0);

      // Verifies that non-admin mode hides the settings gear button.
      await openHarness(page, "layout=panel&theme=dark&isAdmin=0");
      await waitForMapReady(page);
      const nonAdminRowBox = await getBox(
        page,
        'amap-overview button.entity-row[data-entity-id="person.linxi"]',
      );
      await cdpTouchTap(
        cdp,
        Math.round(nonAdminRowBox.x + nonAdminRowBox.width / 2),
        Math.round(nonAdminRowBox.y + nonAdminRowBox.height / 2),
      );
      await page.waitForTimeout(200);
      await expect(
        page.locator('amap-overview .detail-body[data-detail-entity="person.linxi"]'),
      ).toBeVisible();
      await expect(page.locator('amap-overview button[data-action="entity-settings"]')).toHaveCount(0);

      expect(guards.blockedAmapUrls).toEqual([]);
      expect(guards.pageErrors).toEqual([]);
    });

    test("hides devices tab when standalone devices are absent and updates circles on zones tab", async ({
      page,
    }) => {
      const guards = await setupPageGuards(page);
      await openHarness(page, "layout=panel&theme=dark&withDevices=0");
      await waitForMapReady(page);

      const card = page.locator("ha-amap-card");
      const tabs = page.locator('amap-overview button[role="tab"]');
      await expect(tabs).toHaveCount(2);
      await expect(page.locator('amap-overview button[data-tab="devices"]')).toHaveCount(0);

      const peopleTelemetry = await getTelemetry(page);
      expect(peopleTelemetry.circleCount).toBe(0);
      expect(peopleTelemetry.markerCount).toBeGreaterThan(0);

      await page.locator('amap-overview button[data-tab="zones"]').click();
      await page.waitForTimeout(160);
      await expect(card).toHaveAttribute("data-tab", "zones");

      const zoneTelemetry = await getTelemetry(page);
      // 4 active zones draw radius circles; 1 passive zone does not.
      expect(zoneTelemetry.circleCount).toBe(4);
      expect(zoneTelemetry.markerCount).toBe(5);

      const homeCircle = page.locator(
        'ha-amap-card svg.amap-vectors circle[data-mock-circle="true"][data-entity-id="zone.home"]',
      );
      await expect(homeCircle).toHaveAttribute("stroke-opacity", "0");
      await expect(homeCircle).toHaveAttribute("fill-opacity", "0");

      const homeBadge = page.locator(
        'ha-amap-card .ha-amap-marker-zone[data-entity-id="zone.home"]',
      );
      const schoolBadge = page.locator(
        'ha-amap-card .ha-amap-marker-zone[data-entity-id="zone.school_passive"]',
      );
      await expect(homeBadge).not.toHaveAttribute("data-zone-occluded", "true");
      await expect(homeBadge).toHaveCSS("opacity", "1");
      await expect(schoolBadge).toHaveAttribute("data-zone-occluded", "true");
      await expect(schoolBadge).toHaveCSS("opacity", "0");

      const zoomInBtn = page.locator('amap-controls button[data-control="zoom-in"]');
      for (let i = 0; i < 3; i += 1) {
        await zoomInBtn.click();
      }
      await expect
        .poll(async () => Number((await homeCircle.getAttribute("stroke-opacity")) ?? "0"))
        .toBeGreaterThan(0.5);
      await expect(schoolBadge).not.toHaveAttribute("data-zone-occluded", "true");
      await expect(schoolBadge).toHaveCSS("opacity", "1");

      // Verifies that all 3 tabs render when standalone devices exist.
      await openHarness(page, "layout=panel&theme=dark&withDevices=1");
      await waitForMapReady(page);
      await expect(page.locator('amap-overview button[role="tab"]')).toHaveCount(3);
      await page.locator('amap-overview button[data-tab="devices"]').click();
      await expect(page.locator('amap-overview button[data-entity-id="device_tracker.family_car"]')).toBeVisible();

      expect(guards.blockedAmapUrls).toEqual([]);
      expect(guards.pageErrors).toEqual([]);
    });

    test("keeps AMap logo and copyright visible and clear of the mobile bottom sheet", async ({
      page,
    }) => {
      const guards = await setupPageGuards(page);
      await openHarness(page, "layout=panel&theme=dark&snap=half");
      await waitForMapReady(page);

      const assertMobileLogoCompliance = async (checkClearance: boolean) => {
        const logo = page.locator("ha-amap-card .amap-logo");
        const copyright = page.locator("ha-amap-card .amap-copyright");
        const logoStyles = await logo.evaluate((el) => {
          const cs = getComputedStyle(el);
          return { display: cs.display, opacity: cs.opacity, visibility: cs.visibility };
        });
        const copyStyles = await copyright.evaluate((el) => {
          const cs = getComputedStyle(el);
          return { display: cs.display, opacity: cs.opacity, visibility: cs.visibility };
        });

        expect(logoStyles.display).not.toBe("none");
        expect(logoStyles.opacity).not.toBe("0");
        expect(logoStyles.visibility).toBe("visible");
        expect(copyStyles.display).not.toBe("none");
        expect(copyStyles.opacity).not.toBe("0");
        expect(copyStyles.visibility).toBe("visible");

        if (checkClearance) {
          const logoBox = await getBox(page, "ha-amap-card .amap-logo");
          const copyBox = await getBox(page, "ha-amap-card .amap-copyright");
          const sheetBox = await getBox(page, "amap-bottom-sheet section.sheet");
          expect(logoBox.bottom).toBeLessThanOrEqual(sheetBox.y);
          expect(copyBox.bottom).toBeLessThanOrEqual(sheetBox.y);
        }
      };

      await assertMobileLogoCompliance(true);

      // Sets the sheet to collapsed and verifies clearance at collapsed detent.
      await page.evaluate(() => {
        const sheet = document
          .querySelector("ha-amap-card")
          ?.shadowRoot?.querySelector("amap-overview")
          ?.shadowRoot?.querySelector("amap-bottom-sheet") as
          | { snapTo?: (detent: string, animate?: boolean) => void }
          | undefined;
        sheet?.snapTo?.("collapsed", false);
      });
      await page.waitForTimeout(280);
      await assertMobileLogoCompliance(true);

      expect(guards.blockedAmapUrls).toEqual([]);
      expect(guards.pageErrors).toEqual([]);
    });

    test("scopes clustered people fitView targets and keeps zone markers clear of right-side controls", async ({
      page,
    }) => {
      const guards = await setupPageGuards(page);
      await openHarness(page, "layout=panel&theme=dark&snap=half&cluster=1");
      await waitForMapReady(page);

      const initialTelemetry = await getTelemetry(page);
      const initialFit = initialTelemetry.fitViewCalls[0];
      expect(initialFit?.avoid?.[3]).toBe(72);
      // People tab fits 2 zone occupant stacks + 2 clustered people, excluding empty zones.
      expect(initialFit?.overlaysCount).toBe(4);

      await page.locator('amap-overview button[data-tab="zones"]').click();
      await page.waitForTimeout(220);

      const zoneTelemetry = await getTelemetry(page);
      const latestFit = zoneTelemetry.fitViewCalls[zoneTelemetry.fitViewCalls.length - 1];
      expect(latestFit?.avoid?.[3]).toBe(72);

      const controlsBox = await getBox(page, "amap-controls");
      const zoneMarkers = page.locator("ha-amap-card .ha-amap-marker-zone");
      const zoneMarkerCount = await zoneMarkers.count();
      expect(zoneMarkerCount).toBe(5);

      for (let i = 0; i < zoneMarkerCount; i += 1) {
        const markerBox = await zoneMarkers.nth(i).boundingBox();
        expect(markerBox).not.toBeNull();
        if (markerBox) {
          const clearHorizontally = markerBox.x + markerBox.width <= controlsBox.x + 1;
          const clearVertically = markerBox.y >= controlsBox.bottom;
          expect(clearHorizontally || clearVertically).toBe(true);
        }
      }

      expect(guards.blockedAmapUrls).toEqual([]);
      expect(guards.pageErrors).toEqual([]);
    });
  });

  test.describe("Desktop compliance, lifecycle, circuit breaker, compact & preview", () => {
    test.use({ viewport: { width: 1440, height: 900 } });

    test("keeps AMap logo and copyright clear of the desktop left floating sidebar", async ({
      page,
    }) => {
      const guards = await setupPageGuards(page);
      await openHarness(page, "layout=panel&theme=dark&withDevices=0");
      await waitForMapReady(page);

      const card = page.locator("ha-amap-card");
      await expect(card).toHaveAttribute("data-layout-mode", "desktop");

      const sidebarBox = await getBox(page, "amap-overview aside.desktop-sidebar");
      const logoBox = await getBox(page, "ha-amap-card .amap-logo");
      const copyBox = await getBox(page, "ha-amap-card .amap-copyright");

      const logoClear = logoBox.x >= sidebarBox.right || logoBox.y >= sidebarBox.bottom;
      const copyClear = copyBox.x >= sidebarBox.right || copyBox.y >= sidebarBox.bottom;
      expect(logoClear).toBe(true);
      expect(copyClear).toBe(true);
      // Short desktop sidebar leaves the bottom-left corner free for the logo.
      if (sidebarBox.bottom < 848) {
        expect(logoBox.x).toBeLessThan(40);
      }

      const telemetry = await getTelemetry(page);
      expect(telemetry.zoomEnableFalseObserved).toBe(false);
      expect(telemetry.securitySnapshots[0]?.forceWebGL).toBe(true);
      expect(telemetry.securitySnapshots[0]?.securityConfig?.securityJsCode).toBe(
        "mock-security-code-0001",
      );
      expect(telemetry.fitViewCalls[0]?.avoid?.[2]).toBeGreaterThanOrEqual(300);

      expect(guards.blockedAmapUrls).toEqual([]);
      expect(guards.pageErrors).toEqual([]);
    });

    test("unmounts and remounts card 5 times with matching destroyCount and WebGL loseContext cleanup", async ({
      page,
    }) => {
      const guards = await setupPageGuards(page);
      await openHarness(page, "layout=panel&theme=dark");
      await waitForMapReady(page);

      for (let i = 0; i < 5; i += 1) {
        await page.evaluate(() => {
          const win = window as unknown as { __HARNESS__: { unmountCard: () => void } };
          win.__HARNESS__.unmountCard();
        });
        await page.waitForTimeout(50);

        const afterUnmount = await getTelemetry(page);
        expect(afterUnmount.destroyCount).toBe(afterUnmount.initCount);
        expect(afterUnmount.loseContextCount).toBe(afterUnmount.destroyCount);

        await page.evaluate(() => {
          const win = window as unknown as { __HARNESS__: { mountCard: () => void } };
          win.__HARNESS__.mountCard();
        });
        await waitForMapReady(page);
      }

      await page.evaluate(() => {
        const win = window as unknown as { __HARNESS__: { unmountCard: () => void } };
        win.__HARNESS__.unmountCard();
      });
      await page.waitForTimeout(50);

      const finalTelemetry = await getTelemetry(page);
      expect(finalTelemetry.initCount).toBe(6);
      expect(finalTelemetry.destroyCount).toBe(6);
      expect(finalTelemetry.loseContextCount).toBe(6);

      expect(guards.blockedAmapUrls).toEqual([]);
      expect(guards.pageErrors).toEqual([]);
    });

    test("trips circuit breaker on 3 init failures or 10003, blocks auto triggers, and recovers on manual retry", async ({
      page,
    }) => {
      const guards = await setupPageGuards(page);

      // Case 1: 3 consecutive failures trip breaker OPEN.
      await openHarness(page, "layout=panel&theme=dark&failInitCount=3");
      const card = page.locator("ha-amap-card");
      await expect(card).toHaveAttribute("data-circuit-state", "OPEN");
      await expect(page.locator('[data-circuit-overlay="OPEN"]')).toBeVisible();

      const countBeforeAutoEvents = (await getTelemetry(page)).initCount;
      expect(countBeforeAutoEvents).toBe(3);

      await page.evaluate(() => {
        window.dispatchEvent(new Event("online"));
        document.dispatchEvent(new Event("visibilitychange"));
      });
      await page.waitForTimeout(220);

      const countAfterAutoEvents = (await getTelemetry(page)).initCount;
      expect(countAfterAutoEvents).toBe(countBeforeAutoEvents);

      await page.locator('button[data-action="circuit-retry"]').click();
      await waitForMapReady(page);
      await expect(card).toHaveAttribute("data-circuit-state", "CLOSED");
      await expect(page.locator('[data-circuit-overlay="OPEN"]')).toHaveCount(0);
      expect((await getTelemetry(page)).initCount).toBe(countBeforeAutoEvents + 1);

      // Case 2: 10003 DAILY_QUERY_OVER_LIMIT immediately trips breaker OPEN.
      await openHarness(page, "layout=panel&theme=dark&overLimit=1");
      await expect(card).toHaveAttribute("data-circuit-state", "OPEN");
      await expect(page.locator('[data-circuit-overlay="OPEN"]')).toContainText("10003");

      const overLimitInits = (await getTelemetry(page)).initCount;
      expect(overLimitInits).toBe(1);

      await page.evaluate(() => {
        window.dispatchEvent(new Event("online"));
        document.dispatchEvent(new Event("visibilitychange"));
      });
      await page.waitForTimeout(180);
      expect((await getTelemetry(page)).initCount).toBe(overLimitInits);

      await page.evaluate(() => {
        const win = window as unknown as {
          __HARNESS__: { setFailureConfig: (next: { overLimit?: boolean }) => void };
        };
        win.__HARNESS__.setFailureConfig({ overLimit: false });
      });
      await page.locator('button[data-action="circuit-retry"]').click();
      await waitForMapReady(page);
      await expect(card).toHaveAttribute("data-circuit-state", "CLOSED");

      expect(guards.blockedAmapUrls).toEqual([]);
      expect(guards.pageErrors).toEqual([]);
    });

    test("renders compact non-panel grid card without sheet, sidebar, or pill bar and emits hass-more-info on marker click", async ({
      page,
    }) => {
      const guards = await setupPageGuards(page);
      await openHarness(page, "layout=grid&height=280&theme=dark&cluster=0");
      await waitForMapReady(page);

      const card = page.locator("ha-amap-card");
      await expect(card).toHaveAttribute("data-layout-mode", "compact");
      await expect(page.locator("amap-overview")).toHaveCount(0);
      await expect(page.locator("amap-bottom-sheet")).toHaveCount(0);
      await expect(page.locator("amap-controls")).toBeVisible();

      const personMarker = page.locator(
        'ha-amap-card .amap-marker[data-entity-id="person.suqing"]',
      );
      await expect(personMarker).toBeVisible();
      await personMarker.click();

      const events = await getMoreInfoEvents(page);
      expect(events).toEqual([{ entityId: "person.suqing" }]);

      expect(guards.blockedAmapUrls).toEqual([]);
      expect(guards.pageErrors).toEqual([]);
    });

    test("renders missing amap_key stub onboarding preview cleanly without errors or map init", async ({
      page,
    }) => {
      const guards = await setupPageGuards(page);
      await openHarness(page, "layout=panel&theme=dark&missingKey=1");

      const onboarding = page.locator('[data-onboarding="missing-key"]');
      await expect(onboarding).toBeVisible();
      await expect(onboarding).toContainText("HA AMap Card 待配置");
      await expect(onboarding).toContainText("0.00");

      const telemetry = await getTelemetry(page);
      expect(telemetry.initCount).toBe(0);

      const registration = await page.evaluate(() => {
        const entry = window.customCards?.find((item) => item.type === "ha-amap-card");
        const defined = Boolean(customElements.get("ha-amap-card"));
        return { defined, entry };
      });
      expect(registration.defined).toBe(true);
      expect(registration.entry?.preview).toBe(true);

      expect(guards.blockedAmapUrls).toEqual([]);
      expect(guards.pageErrors).toEqual([]);
    });

    test("switches theme styles and overlays satellite, road net, and traffic layers", async ({
      page,
    }) => {
      const guards = await setupPageGuards(page);
      await openHarness(page, "layout=panel&theme=dark");
      await waitForMapReady(page);

      const initialCount = (await getTelemetry(page)).initCount;
      await page.evaluate(() => {
        const win = window as unknown as { __HARNESS__: { setTheme: (t: "dark" | "light") => void } };
        win.__HARNESS__.setTheme("light");
      });
      await page.waitForTimeout(120);

      let telemetry = await getTelemetry(page);
      expect(telemetry.initCount).toBe(initialCount);
      expect(telemetry.styles).toContain("amap://styles/dark");
      expect(telemetry.styles).toContain("amap://styles/whitesmoke");

      await page.locator('amap-controls button[data-control="layers"]').click();
      await page.locator('amap-controls button[data-layer="satellite"]').click();
      await page.locator('amap-controls button[data-layer="traffic"]').click();
      await page.waitForTimeout(100);

      telemetry = await getTelemetry(page);
      expect(telemetry.activeLayers).toContain("satellite");
      expect(telemetry.activeLayers).toContain("road_net");
      expect(telemetry.activeLayers).toContain("traffic");

      expect(guards.blockedAmapUrls).toEqual([]);
      expect(guards.pageErrors).toEqual([]);
    });
  });

  test.describe("Visual regression snapshots", () => {
    // Compares macOS baselines and checks layout attributes on every OS.
    async function assertPlatformScreenshot(page: Page, name: string): Promise<void> {
      if (process.platform === "darwin") {
        await expect(page).toHaveScreenshot(name);
      }
    }

    test("mobile 390x844 people dark, zones dark, light, collapsed, and full", async ({
      page,
    }) => {
      const guards = await setupPageGuards(page);
      const card = page.locator("ha-amap-card");
      await page.setViewportSize({ width: 390, height: 844 });

      await openHarness(page, "layout=panel&theme=dark&snap=half");
      await waitForMapReady(page);
      await expect(card).toHaveAttribute("data-layout-mode", "mobile");
      await expect(card).toHaveAttribute("data-theme", "dark");
      await expect(card).toHaveAttribute("data-detent", "half");
      await expect(card).toHaveAttribute("data-tab", "people");
      await assertPlatformScreenshot(page, "mobile-people-dark.png");

      await page.locator('amap-overview button[data-tab="zones"]').click();
      await page.waitForTimeout(220);
      await expect(card).toHaveAttribute("data-tab", "zones");
      await expect(card).toHaveAttribute("data-detent", "half");
      await assertPlatformScreenshot(page, "mobile-zones-dark.png");

      await openHarness(page, "layout=panel&theme=light&snap=half");
      await waitForMapReady(page);
      await expect(card).toHaveAttribute("data-layout-mode", "mobile");
      await expect(card).toHaveAttribute("data-theme", "light");
      await expect(card).toHaveAttribute("data-detent", "half");
      await assertPlatformScreenshot(page, "mobile-people-light.png");

      await openHarness(page, "layout=panel&theme=dark&snap=collapsed");
      await waitForMapReady(page);
      await expect(card).toHaveAttribute("data-layout-mode", "mobile");
      await expect(card).toHaveAttribute("data-theme", "dark");
      await expect(card).toHaveAttribute("data-detent", "collapsed");
      await assertPlatformScreenshot(page, "mobile-collapsed-dark.png");

      await openHarness(page, "layout=panel&theme=dark&snap=full");
      await waitForMapReady(page);
      await expect(card).toHaveAttribute("data-layout-mode", "mobile");
      await expect(card).toHaveAttribute("data-theme", "dark");
      await expect(card).toHaveAttribute("data-detent", "full");
      await assertPlatformScreenshot(page, "mobile-full-dark.png");

      expect(guards.blockedAmapUrls).toEqual([]);
      expect(guards.pageErrors).toEqual([]);
    });

    test("tablet 768x1024 dark", async ({ page }) => {
      const guards = await setupPageGuards(page);
      const card = page.locator("ha-amap-card");
      await page.setViewportSize({ width: 768, height: 1024 });

      await openHarness(page, "layout=panel&theme=dark");
      await waitForMapReady(page);
      await expect(card).toHaveAttribute("data-layout-mode", "desktop");
      await expect(card).toHaveAttribute("data-theme", "dark");
      await expect(card).toHaveAttribute("data-detent", "none");
      await assertPlatformScreenshot(page, "tablet-dark.png");

      expect(guards.blockedAmapUrls).toEqual([]);
      expect(guards.pageErrors).toEqual([]);
    });

    test("desktop 1440x900 dark, light, and compact grid", async ({ page }) => {
      const guards = await setupPageGuards(page);
      const card = page.locator("ha-amap-card");
      await page.setViewportSize({ width: 1440, height: 900 });

      await openHarness(page, "layout=panel&theme=dark");
      await waitForMapReady(page);
      await expect(card).toHaveAttribute("data-layout-mode", "desktop");
      await expect(card).toHaveAttribute("data-theme", "dark");
      await expect(card).toHaveAttribute("data-detent", "none");
      await assertPlatformScreenshot(page, "desktop-dark.png");

      await openHarness(page, "layout=panel&theme=light");
      await waitForMapReady(page);
      await expect(card).toHaveAttribute("data-layout-mode", "desktop");
      await expect(card).toHaveAttribute("data-theme", "light");
      await expect(card).toHaveAttribute("data-detent", "none");
      await assertPlatformScreenshot(page, "desktop-light.png");

      await page.setViewportSize({ width: 640, height: 340 });
      await openHarness(page, "layout=grid&height=280&theme=dark");
      await waitForMapReady(page);
      await expect(card).toHaveAttribute("data-layout-mode", "compact");
      await expect(card).toHaveAttribute("data-theme", "dark");
      await expect(card).toHaveAttribute("data-detent", "none");
      await assertPlatformScreenshot(page, "compact-grid-dark.png");

      expect(guards.blockedAmapUrls).toEqual([]);
      expect(guards.pageErrors).toEqual([]);
    });
  });
});
