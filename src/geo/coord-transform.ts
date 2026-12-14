import type { CoordType } from "../types/config";

const PI = Math.PI;
const X_PI = (PI * 3000.0) / 180.0;
const KRASOVSKY_A = 6378245.0;
const KRASOVSKY_EE = 0.00669342162296594323;
const EARTH_RADIUS_METERS = 6371000;

export type LngLatTuple = [lng: number, lat: number];

/**
 * Checks whether coordinates lie outside the mainland China GCJ-02 bounding box.
 */
export function outOfChina(lng: number, lat: number): boolean {
  return !(lng >= 72.004 && lng <= 137.8347 && lat >= 0.8293 && lat <= 55.8271);
}

function transformLat(x: number, y: number): number {
  let ret = -100.0 + 2.0 * x + 3.0 * y + 0.2 * y * y + 0.1 * x * y + 0.2 * Math.sqrt(Math.abs(x));
  ret += ((20.0 * Math.sin(6.0 * x * PI) + 20.0 * Math.sin(2.0 * x * PI)) * 2.0) / 3.0;
  ret += ((20.0 * Math.sin(y * PI) + 40.0 * Math.sin((y / 3.0) * PI)) * 2.0) / 3.0;
  ret += ((160.0 * Math.sin((y / 12.0) * PI) + 320.0 * Math.sin((y * PI) / 30.0)) * 2.0) / 3.0;
  return ret;
}

function transformLng(x: number, y: number): number {
  let ret = 300.0 + x + 2.0 * y + 0.1 * x * x + 0.1 * x * y + 0.1 * Math.sqrt(Math.abs(x));
  ret += ((20.0 * Math.sin(6.0 * x * PI) + 20.0 * Math.sin(2.0 * x * PI)) * 2.0) / 3.0;
  ret += ((20.0 * Math.sin(x * PI) + 40.0 * Math.sin((x / 3.0) * PI)) * 2.0) / 3.0;
  ret += ((150.0 * Math.sin((x / 12.0) * PI) + 300.0 * Math.sin((x / 30.0) * PI)) * 2.0) / 3.0;
  return ret;
}

function krasovskyDelta(lng: number, lat: number): LngLatTuple {
  const dLat = transformLat(lng - 105.0, lat - 35.0);
  const dLng = transformLng(lng - 105.0, lat - 35.0);
  const radLat = (lat / 180.0) * PI;
  let magic = Math.sin(radLat);
  magic = 1 - KRASOVSKY_EE * magic * magic;
  const sqrtMagic = Math.sqrt(magic);
  const adjLat = (dLat * 180.0) / (((KRASOVSKY_A * (1 - KRASOVSKY_EE)) / (magic * sqrtMagic)) * PI);
  const adjLng = (dLng * 180.0) / ((KRASOVSKY_A / sqrtMagic) * Math.cos(radLat) * PI);
  return [adjLng, adjLat];
}

export function wgs84ToGcj02(lng: number, lat: number): LngLatTuple {
  if (outOfChina(lng, lat)) {
    return [lng, lat];
  }
  const [dLng, dLat] = krasovskyDelta(lng, lat);
  return [lng + dLng, lat + dLat];
}

export function gcj02ToWgs84(lng: number, lat: number): LngLatTuple {
  if (outOfChina(lng, lat)) {
    return [lng, lat];
  }

  // Iterative fixed-point refinement gives sub-meter inverse accuracy.
  let wgsLng = lng;
  let wgsLat = lat;
  for (let i = 0; i < 6; i += 1) {
    const [dLng, dLat] = krasovskyDelta(wgsLng, wgsLat);
    const errLng = wgsLng + dLng - lng;
    const errLat = wgsLat + dLat - lat;
    wgsLng -= errLng;
    wgsLat -= errLat;
    if (Math.abs(errLng) < 1e-9 && Math.abs(errLat) < 1e-9) {
      break;
    }
  }
  return [wgsLng, wgsLat];
}

export function gcj02ToBd09(lng: number, lat: number): LngLatTuple {
  const z = Math.sqrt(lng * lng + lat * lat) + 0.00002 * Math.sin(lat * X_PI);
  const theta = Math.atan2(lat, lng) + 0.000003 * Math.cos(lng * X_PI);
  const bdLng = z * Math.cos(theta) + 0.0065;
  const bdLat = z * Math.sin(theta) + 0.006;
  return [bdLng, bdLat];
}

export function bd09ToGcj02(lng: number, lat: number): LngLatTuple {
  const x = lng - 0.0065;
  const y = lat - 0.006;
  const z = Math.sqrt(x * x + y * y) - 0.00002 * Math.sin(y * X_PI);
  const theta = Math.atan2(y, x) - 0.000003 * Math.cos(x * X_PI);
  const gcjLng = z * Math.cos(theta);
  const gcjLat = z * Math.sin(theta);
  return [gcjLng, gcjLat];
}

export function toGcj02(lng: number, lat: number, coordType: CoordType = "auto"): LngLatTuple {
  switch (coordType) {
    case "gcj02":
      return [lng, lat];
    case "bd09":
      return bd09ToGcj02(lng, lat);
    case "wgs84":
    case "auto":
    default:
      return wgs84ToGcj02(lng, lat);
  }
}

export function toWgs84(lng: number, lat: number, coordType: CoordType = "auto"): LngLatTuple {
  switch (coordType) {
    case "gcj02":
      return gcj02ToWgs84(lng, lat);
    case "bd09": {
      const [gcjLng, gcjLat] = bd09ToGcj02(lng, lat);
      return gcj02ToWgs84(gcjLng, gcjLat);
    }
    case "wgs84":
    case "auto":
    default:
      return [lng, lat];
  }
}

export function haversineDistanceMeters(
  lng1: number,
  lat1: number,
  lng2: number,
  lat2: number
): number {
  const radLat1 = (lat1 * PI) / 180;
  const radLat2 = (lat2 * PI) / 180;
  const dLat = radLat2 - radLat1;
  const dLng = ((lng2 - lng1) * PI) / 180;
  const sinHalfLat = Math.sin(dLat / 2);
  const sinHalfLng = Math.sin(dLng / 2);
  const a =
    sinHalfLat * sinHalfLat +
    Math.cos(radLat1) * Math.cos(radLat2) * sinHalfLng * sinHalfLng;
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return EARTH_RADIUS_METERS * c;
}
