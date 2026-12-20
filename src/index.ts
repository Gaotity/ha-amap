import { HaAmapCard, registerHaAmapCard } from "./ha-amap-card";
import { HaAmapCardEditor, registerHaAmapCardEditor } from "./editor/ha-amap-card-editor";
import { HaAmapPanel, registerHaAmapPanel } from "./ha-amap-panel";

registerHaAmapCard();
registerHaAmapPanel();

export {
  HaAmapCard,
  HaAmapCardEditor,
  HaAmapPanel,
  registerHaAmapCard,
  registerHaAmapCardEditor,
  registerHaAmapPanel,
};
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
