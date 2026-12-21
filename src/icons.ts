import {
  mdiAccount,
  mdiAlertCircleOutline,
  mdiArrowLeft,
  mdiBriefcase,
  mdiCar,
  mdiCart,
  mdiCheckCircleOutline,
  mdiChevronDown,
  mdiChevronLeft,
  mdiChevronRight,
  mdiChevronUp,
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
  collapseLeft: mdiChevronLeft,
  collapseRight: mdiChevronRight,
  collapseUp: mdiChevronUp,
  collapseDown: mdiChevronDown,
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
