import { HaAmapCard, registerHaAmapCard } from "./ha-amap-card";

registerHaAmapCard();

export { HaAmapCard, registerHaAmapCard };
export type {
  AmapEntityConfig,
  AmapMapCardConfig,
  CoordType,
  CustomCardEntry,
  EntityLabelMode,
  HaAmapCardConfig,
  HaConfigForm,
  HomeAssistant,
  LayerVisibility,
  LovelaceGridOptions,
  NavigationProvider,
  ResolvedHaAmapCardConfig,
  SheetSnap,
  TabId,
  ThemeMode,
  ViewMode,
} from "./types/config";
