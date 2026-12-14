import { describe, expect, it } from "vitest";
import { buildNavigationTargets } from "../../src/geo/navigation";

describe("navigation", () => {
  it("builds AMap Web, iOS, Android, and Apple Maps URLs with GCJ-02 inside China", () => {
    const targets = buildNavigationTargets({
      gcjLng: 116.404,
      gcjLat: 39.915,
      wgsLng: 116.3977,
      wgsLat: 39.9136,
      name: "公司大楼",
      isOutsideChina: false
    });

    const encoded = encodeURIComponent("公司大楼");
    expect(targets.amapWebUrl).toBe(
      `https://uri.amap.com/navigation?to=116.404,39.915,${encoded}&mode=car&policy=0&src=HomeAssistant&callnative=1`
    );
    expect(targets.amapIosUrl).toBe(
      `iosamap://navi?sourceApplication=HomeAssistant&poiname=${encoded}&lat=39.915&lon=116.404&dev=0`
    );
    expect(targets.amapAndroidUrl).toBe(
      `androidamap://navi?sourceApplication=HomeAssistant&poiname=${encoded}&lat=39.915&lon=116.404&dev=0`
    );
    expect(targets.appleMapsUrl).toBe(
      `https://maps.apple.com/?daddr=39.915,116.404&q=${encoded}&dirflg=d`
    );
  });

  it("uses WGS-84 coordinates for Apple Maps outside China", () => {
    const targets = buildNavigationTargets({
      gcjLng: 139.7671,
      gcjLat: 35.6812,
      wgsLng: 139.767125,
      wgsLat: 35.681236,
      name: "Tokyo Station",
      isOutsideChina: true
    });

    expect(targets.appleMapsUrl).toBe(
      "https://maps.apple.com/?daddr=35.681236,139.767125&q=Tokyo%20Station&dirflg=d"
    );
    expect(targets.amapWebUrl).toContain("to=139.7671,35.6812,Tokyo%20Station");
  });

  it("falls back to default label when destination name is blank", () => {
    const targets = buildNavigationTargets({
      gcjLng: 121.4737,
      gcjLat: 31.2304,
      name: "   "
    });
    expect(targets.amapIosUrl).toContain(`poiname=${encodeURIComponent("目的地")}`);
  });
});
