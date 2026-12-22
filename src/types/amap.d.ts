import type { CustomCardEntry } from "./config";

export interface AMapLngLat {
  getLng(): number;
  getLat(): number;
  lng?: number;
  lat?: number;
  toArray?(): [number, number];
}

export type AMapLngLatLike = [number, number] | AMapLngLat;

export interface AMapPixel {
  x: number;
  y: number;
  getX?(): number;
  getY?(): number;
}

export interface AMapSize {
  width: number;
  height: number;
  getWidth?(): number;
  getHeight?(): number;
}

export interface AMapBounds {
  getSouthWest(): AMapLngLat;
  getNorthEast(): AMapLngLat;
  contains(point: AMapLngLatLike): boolean;
}

export interface AMapEventTarget {
  on(eventName: string, handler: (event?: unknown) => void): void;
  off(eventName: string, handler?: (event?: unknown) => void): void;
}

export interface AMapCustomLayerOptions {
  zIndex?: number;
  zooms?: [number, number];
  opacity?: number;
  visible?: boolean;
  alwaysRender?: boolean;
}

export interface AMapCustomLayer {
  render?: () => void;
  setMap(map: AMapMap | null): void;
  setzIndex?(zIndex: number): void;
  show(): void;
  hide(): void;
}

export interface AMapTileLayer extends AMapEventTarget {
  setMap(map: AMapMap | null): void;
  show(): void;
  hide(): void;
  setOpacity?(opacity: number): void;
  destroy?(): void;
}

export interface AMapOverlay extends AMapEventTarget {
  setPosition?(pos: AMapLngLatLike): void;
  getPosition?(): AMapLngLat;
  setExtData?(extData: unknown): void;
  getExtData?(): unknown;
  show?(): void;
  hide?(): void;
}

export interface AMapMarkerOptions {
  position: AMapLngLatLike;
  content?: string | HTMLElement;
  offset?: AMapPixel;
  anchor?: string;
  zIndex?: number;
  extData?: unknown;
  title?: string;
  clickable?: boolean;
}

export interface AMapMarker extends AMapOverlay {
  setPosition(pos: AMapLngLatLike): void;
  getPosition(): AMapLngLat;
  setContent(content: string | HTMLElement): void;
  setzIndex?(zIndex: number): void;
  setZIndex?(zIndex: number): void;
  setOffset?(offset: AMapPixel): void;
}

export interface AMapCircleOptions {
  center: AMapLngLatLike;
  radius: number;
  strokeColor?: string;
  strokeOpacity?: number;
  strokeWeight?: number;
  fillColor?: string;
  fillOpacity?: number;
  strokeStyle?: "solid" | "dashed";
  zIndex?: number;
  extData?: unknown;
  bubble?: boolean;
  clickable?: boolean;
}

export interface AMapCircle extends AMapOverlay {
  setCenter(center: AMapLngLatLike): void;
  getCenter(): AMapLngLat;
  setRadius(radius: number): void;
  getRadius(): number;
  setOptions(options: Partial<AMapCircleOptions>): void;
}

export interface AMapPolylineOptions {
  path: AMapLngLatLike[];
  strokeColor?: string;
  strokeOpacity?: number;
  strokeWeight?: number;
  strokeStyle?: "solid" | "dashed";
  strokeDasharray?: number[];
  lineJoin?: "miter" | "round" | "bevel";
  lineCap?: "butt" | "round" | "square";
  isOutline?: boolean;
  outlineColor?: string;
  borderWeight?: number;
  showDir?: boolean;
  dirColor?: string;
  zIndex?: number;
  extData?: unknown;
  bubble?: boolean;
  clickable?: boolean;
}

export interface AMapPolyline extends AMapOverlay {
  setPath(path: AMapLngLatLike[]): void;
  getPath(): AMapLngLat[];
  setOptions(options: Partial<AMapPolylineOptions>): void;
}

export interface AMapMarkerClusterDataItem {
  lnglat: [number, number];
  weight?: number;
  [key: string]: unknown;
}

export interface AMapMarkerClusterRenderContext {
  count: number;
  marker: AMapMarker;
  clusterData?: AMapMarkerClusterDataItem[];
}

export interface AMapMarkerClusterOptions {
  gridSize?: number;
  maxZoom?: number;
  averageCenter?: boolean;
  renderMarker?: (context: { data: AMapMarkerClusterDataItem[]; marker: AMapMarker }) => void;
  renderClusterMarker?: (context: AMapMarkerClusterRenderContext) => void;
}

export interface AMapMarkerCluster extends AMapEventTarget {
  setMap(map: AMapMap | null): void;
  setData(data: AMapMarkerClusterDataItem[]): void;
}

export interface AMapCircleEditor extends AMapEventTarget {
  open(): void;
  close(): void;
  setTarget?(target?: AMapCircle): void;
}

export interface AMapGeocoder {
  getAddress(lnglat: AMapLngLatLike, callback: (status: string, result: unknown) => void): void;
}

export interface AMapDriving {
  search(
    origin: AMapLngLatLike,
    destination: AMapLngLatLike,
    opts: { waypoints?: AMapLngLatLike[] },
    callback: (status: string, result: unknown) => void,
  ): void;
}

export interface AMapWalking {
  search(
    origin: AMapLngLatLike,
    destination: AMapLngLatLike,
    callback: (status: string, result: unknown) => void,
  ): void;
}

export interface AMapGraspRoadPoint {
  x: number;
  y: number;
  sp: number;
  ag: number;
  tm: number;
}

export interface AMapGraspRoad {
  driving(
    originPath: AMapGraspRoadPoint[],
    callback: (err: unknown, result: unknown) => void,
  ): void;
}

export interface AMapPlaceSearchPoi {
  id?: string;
  name?: string;
  address?: string | string[];
  pname?: string | string[];
  cityname?: string | string[];
  adname?: string | string[];
  location?: string | AMapLngLat | { lng?: number; lat?: number; getLng?(): number; getLat?(): number };
}

export interface AMapPlaceSearchResult {
  info?: string;
  infocode?: string | number;
  poiList?: {
    pois?: AMapPlaceSearchPoi[];
  };
}

export interface AMapPlaceSearchOptions {
  pageSize?: number;
  pageIndex?: number;
  extensions?: "base" | "all";
  city?: string;
}

export interface AMapPlaceSearch {
  search(keyword: string, callback: (status: string, result: unknown) => void): void;
}

export interface AMapMapOptions {
  viewMode?: "2D" | "3D";
  zoom?: number;
  center?: AMapLngLatLike;
  mapStyle?: string;
  pitch?: number;
  rotateEnable?: boolean;
  pitchEnable?: boolean;
  showBuildingBlock?: boolean;
  zoomEnable?: boolean;
  dragEnable?: boolean;
  showMapGrid?: boolean;
  zooms?: [number, number];
  layers?: AMapTileLayer[];
  WebGLParams?: Record<string, unknown>;
}

export interface AMapMap extends AMapEventTarget {
  getZoom(): number;
  setZoom(zoom: number, immediately?: boolean, duration?: number): void;
  zoomIn(): void;
  zoomOut(): void;
  getCenter(): AMapLngLat;
  setCenter(center: AMapLngLatLike, immediately?: boolean, duration?: number): void;
  setZoomAndCenter(
    zoom: number,
    center: AMapLngLatLike,
    immediately?: boolean,
    duration?: number,
  ): void;
  setFitView(
    overlays?: AMapOverlay[] | null,
    immediately?: boolean,
    avoid?: [number, number, number, number],
    maxZoom?: number,
  ): AMapBounds | void;
  setMapStyle(style: string): void;
  getMapStyle?(): string;
  setLayers?(layers: AMapTileLayer[]): void;
  add(overlays: AMapOverlay | AMapOverlay[] | AMapTileLayer | AMapTileLayer[] | AMapCustomLayer | AMapCustomLayer[]): void;
  remove(overlays: AMapOverlay | AMapOverlay[] | AMapTileLayer | AMapTileLayer[] | AMapCustomLayer | AMapCustomLayer[]): void;
  addLayer?(layer: AMapTileLayer): void;
  removeLayer?(layer: AMapTileLayer): void;
  clearMap(): void;
  destroy(): void;
  resize(): void;
  getSize(): AMapSize;
  lngLatToPixel(lnglat: AMapLngLatLike, zoom?: number): AMapPixel;
  pixelToLngLat(pixel: AMapPixel, zoom?: number): AMapLngLat;
  lngLatToContainer?(lnglat: AMapLngLatLike): AMapPixel;
  containerToLngLat?(pixel: AMapPixel): AMapLngLat;
  setStatus?(status: { dragEnable?: boolean; zoomEnable?: boolean }): void;
  setPitch?(pitch: number, immediately?: boolean, duration?: number): void;
}

export interface AMapSecurityConfig {
  securityJsCode?: string;
  serviceHost?: string;
}

export interface AMapTileLayerConstructors {
  Satellite: new (options?: Record<string, unknown>) => AMapTileLayer;
  RoadNet: new (options?: Record<string, unknown>) => AMapTileLayer;
  Traffic: new (options?: {
    autoRefresh?: boolean;
    interval?: number;
    zIndex?: number;
  }) => AMapTileLayer;
}

export interface AMapNamespace {
  Map: new (container: string | HTMLElement, options?: AMapMapOptions) => AMapMap;
  Pixel: new (x: number, y: number) => AMapPixel;
  LngLat: new (lng: number, lat: number) => AMapLngLat;
  Marker: new (options: AMapMarkerOptions) => AMapMarker;
  Circle: new (options: AMapCircleOptions) => AMapCircle;
  Polyline?: new (options: AMapPolylineOptions) => AMapPolyline;
  CustomLayer?: new (canvas: HTMLCanvasElement, options?: AMapCustomLayerOptions) => AMapCustomLayer;
  MarkerCluster?: new (
    map: AMapMap,
    data: AMapMarkerClusterDataItem[],
    options?: AMapMarkerClusterOptions,
  ) => AMapMarkerCluster;
  CircleEditor?: new (
    map: AMapMap,
    target?: AMapCircle,
    options?: Record<string, unknown>,
  ) => AMapCircleEditor;
  Geocoder?: new (options?: {
    radius?: number;
    extensions?: string;
    batch?: boolean;
  }) => AMapGeocoder;
  Driving?: new (options?: {
    policy?: number;
    hideMarkers?: boolean;
  }) => AMapDriving;
  DrivingPolicy?: Record<string, number>;
  Walking?: new (options?: {
    hideMarkers?: boolean;
  }) => AMapWalking;
  GraspRoad?: new () => AMapGraspRoad;
  PlaceSearch?: new (options?: AMapPlaceSearchOptions) => AMapPlaceSearch;
  TileLayer: AMapTileLayerConstructors;
  plugin: (plugins: string | string[], callback: () => void) => void;
}

declare global {
  interface Window {
    forceWebGL?: boolean;
    _AMapSecurityConfig?: AMapSecurityConfig;
    AMap?: AMapNamespace;
    customCards?: CustomCardEntry[];
    loadCardHelpers?: () => Promise<unknown>;
  }
}

export {};
