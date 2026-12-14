import { describe, expect, it, vi } from "vitest";
import {
  bd09ToGcj02,
  gcj02ToBd09,
  gcj02ToWgs84,
  haversineDistanceMeters,
  outOfChina,
  toGcj02,
  toWgs84,
  wgs84ToGcj02
} from "../../src/geo/coord-transform";

describe("coord-transform", () => {
  it("classifies mainland China and overseas coordinates accurately", () => {
    expect(outOfChina(116.397428, 39.90923)).toBe(false); // Beijing
    expect(outOfChina(121.473701, 31.230416)).toBe(false); // Shanghai
    expect(outOfChina(114.057868, 22.543099)).toBe(false); // Shenzhen
    expect(outOfChina(104.066541, 30.572269)).toBe(false); // Chengdu

    expect(outOfChina(139.6917, 35.6895)).toBe(true); // Tokyo
    expect(outOfChina(-122.4194, 37.7749)).toBe(true); // San Francisco
    expect(outOfChina(-0.1276, 51.5072)).toBe(true); // London
    expect(outOfChina(151.2093, -33.8688)).toBe(true); // Sydney
    expect(outOfChina(Number.NaN, 39.9)).toBe(true);
  });

  it("applies expected GCJ-02 offset in China and passes through outside China", () => {
    // Tiananmen Square WGS-84 reference
    const wgsLng = 116.391275;
    const wgsLat = 39.906217;
    const [gcjLng, gcjLat] = wgs84ToGcj02(wgsLng, wgsLat);

    expect(gcjLng).toBeGreaterThan(wgsLng);
    expect(gcjLat).toBeGreaterThan(wgsLat);
    const shiftMeters = haversineDistanceMeters(wgsLng, wgsLat, gcjLng, gcjLat);
    expect(shiftMeters).toBeGreaterThan(300);
    expect(shiftMeters).toBeLessThan(800);

    // Overseas pass-through
    expect(wgs84ToGcj02(139.6917, 35.6895)).toEqual([139.6917, 35.6895]);
    expect(gcj02ToWgs84(-122.4194, 37.7749)).toEqual([-122.4194, 37.7749]);
  });

  it("round-trips WGS-84 <-> GCJ-02 within 1 meter across Chinese cities", () => {
    const cities: Array<[number, number]> = [
      [116.391275, 39.906217], // Beijing
      [121.473701, 31.230416], // Shanghai
      [113.264385, 23.129112], // Guangzhou
      [104.066541, 30.572269], // Chengdu
      [126.642464, 45.756967] // Harbin
    ];

    for (const [wgsLng, wgsLat] of cities) {
      const [gcjLng, gcjLat] = wgs84ToGcj02(wgsLng, wgsLat);
      const [backLng, backLat] = gcj02ToWgs84(gcjLng, gcjLat);
      const errorMeters = haversineDistanceMeters(wgsLng, wgsLat, backLng, backLat);
      expect(errorMeters).toBeLessThan(1);
    }
  });

  it("round-trips GCJ-02 <-> BD-09 within 1 meter", () => {
    const gcjLng = 116.397428;
    const gcjLat = 39.90923;
    const [bdLng, bdLat] = gcj02ToBd09(gcjLng, gcjLat);
    expect(bdLng).toBeGreaterThan(gcjLng);
    expect(bdLat).toBeGreaterThan(gcjLat);

    const [backLng, backLat] = bd09ToGcj02(bdLng, bdLat);
    const errorMeters = haversineDistanceMeters(gcjLng, gcjLat, backLng, backLat);
    expect(errorMeters).toBeLessThan(1);
  });

  it("resolves coordinates via toGcj02 and toWgs84 according to coordType", () => {
    const lng = 121.473701;
    const lat = 31.230416;

    expect(toGcj02(lng, lat, "auto")).toEqual(wgs84ToGcj02(lng, lat));
    expect(toGcj02(lng, lat, "wgs84")).toEqual(wgs84ToGcj02(lng, lat));
    expect(toGcj02(lng, lat, "gcj02")).toEqual([lng, lat]);
    expect(toGcj02(lng, lat, "bd09")).toEqual(bd09ToGcj02(lng, lat));

    const [bdLng, bdLat] = gcj02ToBd09(...wgs84ToGcj02(lng, lat));
    const [recoveredWgsLng, recoveredWgsLat] = toWgs84(bdLng, bdLat, "bd09");
    expect(haversineDistanceMeters(lng, lat, recoveredWgsLng, recoveredWgsLat)).toBeLessThan(1);
  });

  it("performs zero AMap or network calls", () => {
    const fetchSpy = vi.fn(() => {
      throw new Error("Network access forbidden");
    });
    vi.stubGlobal("fetch", fetchSpy);
    try {
      const res = toGcj02(116.391275, 39.906217, "auto");
      expect(res).toHaveLength(2);
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
