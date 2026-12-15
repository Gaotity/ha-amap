import { describe, expect, it, vi } from "vitest";
import {
  clampFocusZoom,
  computeCompensatedCenter,
  computeFitViewAvoid,
  computeViewportOffsetsForLayout,
  FOCUS_MAX_ZOOM,
  RIGHT_CONTROLS_AVOID_PX
} from "../../src/geo/camera-math";
import type { AMapLngLat, AMapPixel } from "../../src/types/amap";

describe("camera-math", () => {
  it("keeps FOCUS_MAX_ZOOM at 17", () => {
    expect(FOCUS_MAX_ZOOM).toBe(17);
    expect(clampFocusZoom(20)).toBe(17);
    expect(clampFocusZoom(1)).toBe(3);
    expect(clampFocusZoom(15)).toBe(15);
    expect(clampFocusZoom(undefined)).toBe(15);
  });

  it("computes setFitView avoid in [top, bottom, left, right] order", () => {
    expect(RIGHT_CONTROLS_AVOID_PX).toBe(72);
    expect(computeFitViewAvoid({ layoutMode: "mobile", halfHeight: 400 })).toEqual([56, 448, 44, 72]);
    expect(computeFitViewAvoid({ layoutMode: "desktop", sidebarWidth: 360 })).toEqual([
      24, 32, 392, 72
    ]);
    expect(
      computeFitViewAvoid({ layoutMode: "desktop", sidebarWidth: 360, sidebarCollapsed: true })
    ).toEqual([24, 32, 32, 72]);
    expect(computeFitViewAvoid({ layoutMode: "compact" })).toEqual([24, 24, 24, 72]);
    expect(computeFitViewAvoid({ layoutMode: "mobile", halfHeight: -50 })).toEqual([56, 48, 44, 72]);
  });

  it("computes viewport offsets per layout mode", () => {
    expect(
      computeViewportOffsetsForLayout({ layoutMode: "mobile", sheetVisibleHeight: 380, halfHeight: 400 })
    ).toEqual({ top: 0, bottom: 380, left: 0, right: 0 });
    expect(
      computeViewportOffsetsForLayout({ layoutMode: "desktop", sidebarWidth: 300, sidebarCollapsed: false })
    ).toEqual({ top: 0, bottom: 0, left: 312, right: 0 });
    expect(
      computeViewportOffsetsForLayout({ layoutMode: "desktop", sidebarWidth: 300, sidebarCollapsed: true })
    ).toEqual({ top: 0, bottom: 0, left: 0, right: 0 });
    expect(computeViewportOffsetsForLayout({ layoutMode: "compact" })).toEqual({
      top: 0,
      bottom: 0,
      left: 0,
      right: 0
    });
  });

  it("atomically compensates map center for mobile bottom occlusion and desktop left occlusion", () => {
    const scale = 1000;
    const makeLngLat = (lng: number, lat: number): AMapLngLat => ({
      lng,
      lat,
      getLng: () => lng,
      getLat: () => lat
    });

    class MockPixel implements AMapPixel {
      constructor(
        public x: number,
        public y: number
      ) {}
      getX(): number {
        return this.x;
      }
      getY(): number {
        return this.y;
      }
    }

    const lngLatToPixel = vi.fn((lnglat: [number, number] | AMapLngLat): AMapPixel => {
      const [lng, lat] = Array.isArray(lnglat) ? lnglat : [lnglat.getLng(), lnglat.getLat()];
      return new MockPixel(lng * scale, -lat * scale);
    });

    const pixelToLngLat = vi.fn((pixel: AMapPixel): AMapLngLat => {
      const x = pixel.getX ? pixel.getX() : pixel.x;
      const y = pixel.getY ? pixel.getY() : pixel.y;
      return makeLngLat(x / scale, -y / scale);
    });

    const mockMap = { lngLatToPixel, pixelToLngLat };
    const target: [number, number] = [116.4, 39.9];

    // Mobile: bottom sheet covers 400px -> dy = -200 -> center pixel y increases by 200 (moves south).
    const mobileCenter = computeCompensatedCenter(
      mockMap,
      target,
      15,
      { top: 0, bottom: 400, left: 0, right: 0 },
      MockPixel
    );
    expect(mobileCenter.getLng()).toBeCloseTo(116.4, 6);
    expect(mobileCenter.getLat()).toBeCloseTo(39.7, 6);

    // Desktop: left sidebar covers 360px -> dx = +180 -> center pixel x decreases by 180 (moves west).
    const desktopCenter = computeCompensatedCenter(
      mockMap,
      target,
      15,
      { top: 0, bottom: 0, left: 360, right: 0 },
      MockPixel
    );
    expect(desktopCenter.getLng()).toBeCloseTo(116.22, 6);
    expect(desktopCenter.getLat()).toBeCloseTo(39.9, 6);
  });
});
