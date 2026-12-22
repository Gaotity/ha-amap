import {
  mdiAccount,
  mdiAlertCircleOutline,
  mdiArrowLeft,
  mdiBriefcase,
  mdiCar,
  mdiCart,
  mdiCheckCircleOutline,
  mdiChevronRight,
  mdiClose,
  mdiCogOutline,
  mdiDeleteOutline,
  mdiDirections,
  mdiDotsHexagon,
  mdiDumbbell,
  mdiGoogleCirclesCommunities,
  mdiHistory,
  mdiHome,
  mdiImageFilterCenterFocus,
  mdiLayersOutline,
  mdiMagnify,
  mdiMapMarker,
  mdiMenu,
  mdiMinus,
  mdiPause,
  mdiPencilOutline,
  mdiPineTree,
  mdiPlay,
  mdiPlus,
  mdiRadar,
  mdiRefresh,
  mdiSchool,
} from "@mdi/js";
import { svg, type TemplateResult } from "lit";

const SIDEBAR_PANEL_PATH =
  "M5 4h14a2.5 2.5 0 0 1 2.5 2.5v11A2.5 2.5 0 0 1 19 20H5a2.5 2.5 0 0 1-2.5-2.5v-11A2.5 2.5 0 0 1 5 4ZM8.75 5.75H5a.75.75 0 0 0-.75.75v11c0 .41.34.75.75.75h3.75V5.75ZM19 5.75h-8.65v12.5H19a.75.75 0 0 0 .75-.75v-11A.75.75 0 0 0 19 5.75ZM5.6 8.1h1.8a.7.7 0 0 1 0 1.4H5.6a.7.7 0 0 1 0-1.4ZM5.6 11.1h1.8a.7.7 0 0 1 0 1.4H5.6a.7.7 0 0 1 0-1.4Z";

export const ICON_PATHS = {
  plus: mdiPlus,
  minus: mdiMinus,
  clusterOn: mdiGoogleCirclesCommunities,
  clusterOff: mdiDotsHexagon,
  fitAll: mdiImageFilterCenterFocus,
  layers: mdiLayersOutline,
  navigation: mdiDirections,
  settings: mdiCogOutline,
  back: mdiArrowLeft,
  collapseRight: mdiChevronRight,
  sidebar: SIDEBAR_PANEL_PATH,
  home: mdiHome,
  briefcase: mdiBriefcase,
  pin: mdiMapMarker,
  menu: mdiMenu,
  account: mdiAccount,
  radar: mdiRadar,
  alert: mdiAlertCircleOutline,
  refresh: mdiRefresh,
  play: mdiPlay,
  pause: mdiPause,
  history: mdiHistory,
  check: mdiCheckCircleOutline,
  delete: mdiDeleteOutline,
  edit: mdiPencilOutline,
  search: mdiMagnify,
  close: mdiClose,
} as const;

export type IconName = keyof typeof ICON_PATHS;

const HA_ICON_PATH_MAP: Record<string, string> = {
  "mdi:home": mdiHome,
  "mdi:home-outline": mdiHome,
  "mdi:briefcase": mdiBriefcase,
  "mdi:briefcase-outline": mdiBriefcase,
  "mdi:office-building": mdiBriefcase,
  "mdi:domain": mdiBriefcase,
  "mdi:map-marker": mdiMapMarker,
  "mdi:map-marker-outline": mdiMapMarker,
  "mdi:account": mdiAccount,
  "mdi:account-outline": mdiAccount,
  "mdi:radar": mdiRadar,
  "mdi:car": mdiCar,
  "mdi:cart": mdiCart,
  "mdi:cart-outline": mdiCart,
  "mdi:dumbbell": mdiDumbbell,
  "mdi:pine-tree": mdiPineTree,
  "mdi:school": mdiSchool,
  "mdi:school-outline": mdiSchool,
};

export const ZONE_ICON_PRESETS = [
  "mdi:map-marker",
  "mdi:home",
  "mdi:briefcase",
  "mdi:school",
  "mdi:cart",
  "mdi:dumbbell",
  "mdi:pine-tree",
] as const;

/**
 * Renders an inline SVG element from an MDI path string.
 */
export function renderSvgPath(path: string, size = 20, className = ""): TemplateResult {
  return svg`<svg
    viewBox="0 0 24 24"
    width=${size}
    height=${size}
    class=${className}
    aria-hidden="true"
    focusable="false"
  ><path d=${path} fill="currentColor"></path></svg>`;
}

/**
 * Renders a named card icon as an inline SVG element.
 */
export function renderCardIcon(name: IconName, size = 20, className = ""): TemplateResult {
  return renderSvgPath(ICON_PATHS[name], size, className);
}

/**
 * Maps a Home Assistant mdi:* icon string to an inline SVG path with a fallback.
 */
export function resolveEntityIconPath(
  haIcon: string | undefined,
  fallback: IconName = "pin",
): string {
  if (haIcon && haIcon in HA_ICON_PATH_MAP) {
    return HA_ICON_PATH_MAP[haIcon]!;
  }
  return ICON_PATHS[fallback];
}
