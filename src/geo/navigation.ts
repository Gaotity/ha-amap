import { outOfChina } from "./coord-transform";

export interface NavigationTargetInput {
  gcjLng: number;
  gcjLat: number;
  wgsLng?: number;
  wgsLat?: number;
  name: string;
  isOutsideChina?: boolean;
}

export interface NavigationTargets {
  amapWebUrl: string;
  amapIosUrl: string;
  amapAndroidUrl: string;
  appleMapsUrl: string;
}

export function buildNavigationTargets(input: NavigationTargetInput): NavigationTargets {
  const label = input.name.trim() || "目的地";
  const encodedName = encodeURIComponent(label);
  const refLng = input.wgsLng ?? input.gcjLng;
  const refLat = input.wgsLat ?? input.gcjLat;
  const outsideChina = input.isOutsideChina ?? outOfChina(refLng, refLat);

  // Apple Maps uses WGS-84 outside China and GCJ-02 inside mainland China.
  const appleLat = outsideChina ? refLat : input.gcjLat;
  const appleLng = outsideChina ? refLng : input.gcjLng;

  return {
    amapWebUrl: `https://uri.amap.com/navigation?to=${input.gcjLng},${input.gcjLat},${encodedName}&mode=car&policy=0&src=HomeAssistant&callnative=1`,
    amapIosUrl: `iosamap://navi?sourceApplication=HomeAssistant&poiname=${encodedName}&lat=${input.gcjLat}&lon=${input.gcjLng}&dev=0`,
    amapAndroidUrl: `androidamap://navi?sourceApplication=HomeAssistant&poiname=${encodedName}&lat=${input.gcjLat}&lon=${input.gcjLng}&dev=0`,
    appleMapsUrl: `https://maps.apple.com/?daddr=${appleLat},${appleLng}&q=${encodedName}&dirflg=d`
  };
}
