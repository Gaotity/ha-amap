import type {
  AMapBounds,
  AMapCircle,
  AMapCircleEditor,
  AMapCircleOptions,
  AMapCustomLayer,
  AMapCustomLayerOptions,
  AMapGeocoder,
  AMapLngLat,
  AMapLngLatLike,
  AMapMap,
  AMapMapOptions,
  AMapMarker,
  AMapMarkerCluster,
  AMapMarkerClusterDataItem,
  AMapMarkerClusterOptions,
  AMapMarkerOptions,
  AMapNamespace,
  AMapOverlay,
  AMapPixel,
  AMapPlaceSearch,
  AMapPolyline,
  AMapPolylineOptions,
  AMapSecurityConfig,
  AMapSize,
  AMapTileLayer,
} from "../../src/types/amap";

export interface FitViewCallRecord {
  overlaysCount: number;
  immediately?: boolean;
  avoid?: [number, number, number, number];
  maxZoom?: number;
}

export interface ZoomAndCenterCallRecord {
  zoom: number;
  center: [number, number];
  immediately?: boolean;
  duration?: number;
}

export interface MockAmapTelemetry {
  initCount: number;
  destroyCount: number;
  resizeCount: number;
  loseContextCount: number;
  styles: string[];
  fitViewCalls: FitViewCallRecord[];
  zoomAndCenterCalls: ZoomAndCenterCallRecord[];
  loadedPlugins: string[];
  canvases: number;
  activeLayers: string[];
  markerCount: number;
  circleCount: number;
  polylineCount: number;
  polylineSegments: Array<{
    path: Array<[number, number]>;
    strokeColor?: string;
    strokeWeight?: number;
    strokeOpacity?: number;
    strokeStyle?: "solid" | "dashed";
    strokeDasharray?: number[];
    isOutline?: boolean;
    showDir?: boolean;
    zIndex?: number;
    extData?: unknown;
  }>;
  geocoderCalls: Array<{
    lnglat: [number, number];
  }>;
  drivingCalls: Array<{
    origin: [number, number];
    dest: [number, number];
    waypoints: Array<[number, number]>;
  }>;
  walkingCalls: Array<{
    origin: [number, number];
    dest: [number, number];
  }>;
  graspRoadCalls: number;
  placeSearchCalls: string[];
  clusterRenderCount: number;
  customLayerRenderCount: number;
  circleEditorOpenCount: number;
  circleEditorCloseCount: number;
  zoomEnableFalseObserved: boolean;
  securitySnapshots: Array<{
    forceWebGL?: boolean;
    securityConfig?: AMapSecurityConfig;
  }>;
}

export interface MockAmapFailureConfig {
  remainingFailures: number;
  overLimit: boolean;
  geocoderErrorCode: string | null;
}

export interface InstallMockAmapOptions {
  failInitCount?: number;
  overLimit?: boolean;
  geocoderErrorCode?: string | null;
  simulateDynamicStyle?: boolean;
}

const TILE_SIZE = 256;
const DEFAULT_CENTER: [number, number] = [116.397428, 39.90923];
const DEFAULT_ZOOM = 12;

function toLngLatTuple(input: AMapLngLatLike): [number, number] {
  if (Array.isArray(input)) {
    return [Number(input[0]), Number(input[1])];
  }
  return [input.getLng(), input.getLat()];
}

function lngLatToWorldPixel(lng: number, lat: number, zoom: number): { x: number; y: number } {
  const scale = TILE_SIZE * Math.pow(2, zoom);
  const clampedLat = Math.max(-85.05112878, Math.min(85.05112878, lat));
  const sinLat = Math.sin((clampedLat * Math.PI) / 180);
  const x = ((lng + 180) / 360) * scale;
  const y = (0.5 - Math.log((1 + sinLat) / (1 - sinLat)) / (4 * Math.PI)) * scale;
  return { x, y };
}

function worldPixelToLngLat(x: number, y: number, zoom: number): [number, number] {
  const scale = TILE_SIZE * Math.pow(2, zoom);
  const lng = (x / scale) * 360 - 180;
  const n = Math.PI - (2 * Math.PI * y) / scale;
  const lat = (180 / Math.PI) * Math.atan(0.5 * (Math.exp(n) - Math.exp(-n)));
  return [lng, lat];
}

function createEmptyTelemetry(): MockAmapTelemetry {
  return {
    initCount: 0,
    destroyCount: 0,
    resizeCount: 0,
    loseContextCount: 0,
    styles: [],
    fitViewCalls: [],
    zoomAndCenterCalls: [],
    loadedPlugins: [],
    canvases: 0,
    activeLayers: [],
    markerCount: 0,
    circleCount: 0,
    polylineCount: 0,
    polylineSegments: [],
    geocoderCalls: [],
    drivingCalls: [],
    walkingCalls: [],
    graspRoadCalls: 0,
    placeSearchCalls: [],
    clusterRenderCount: 0,
    customLayerRenderCount: 0,
    circleEditorOpenCount: 0,
    circleEditorCloseCount: 0,
    zoomEnableFalseObserved: false,
    securitySnapshots: [],
  };
}

class MockEventEmitter {
  private readonly listeners = new Map<string, Set<(event?: unknown) => void>>();

  on(eventName: string, handler: (event?: unknown) => void): void {
    let bucket = this.listeners.get(eventName);
    if (!bucket) {
      bucket = new Set();
      this.listeners.set(eventName, bucket);
    }
    bucket.add(handler);
  }

  off(eventName: string, handler?: (event?: unknown) => void): void {
    if (!handler) {
      this.listeners.delete(eventName);
      return;
    }
    this.listeners.get(eventName)?.delete(handler);
  }

  emit(eventName: string, event?: unknown): void {
    const bucket = this.listeners.get(eventName);
    if (!bucket) {
      return;
    }
    for (const fn of Array.from(bucket)) {
      fn(event);
    }
  }

  clearListeners(): void {
    this.listeners.clear();
  }
}

class MockLngLat implements AMapLngLat {
  readonly lng: number;
  readonly lat: number;

  constructor(lng: number, lat: number) {
    this.lng = Number(lng);
    this.lat = Number(lat);
  }

  getLng(): number {
    return this.lng;
  }

  getLat(): number {
    return this.lat;
  }

  toArray(): [number, number] {
    return [this.lng, this.lat];
  }
}

class MockPixel implements AMapPixel {
  readonly x: number;
  readonly y: number;

  constructor(x: number, y: number) {
    this.x = Number(x);
    this.y = Number(y);
  }

  getX(): number {
    return this.x;
  }

  getY(): number {
    return this.y;
  }
}

class MockBounds implements AMapBounds {
  private readonly sw: MockLngLat;
  private readonly ne: MockLngLat;

  constructor(sw: MockLngLat, ne: MockLngLat) {
    this.sw = sw;
    this.ne = ne;
  }

  getSouthWest(): AMapLngLat {
    return this.sw;
  }

  getNorthEast(): AMapLngLat {
    return this.ne;
  }

  contains(point: AMapLngLatLike): boolean {
    const [lng, lat] = toLngLatTuple(point);
    return (
      lng >= this.sw.lng &&
      lng <= this.ne.lng &&
      lat >= this.sw.lat &&
      lat <= this.ne.lat
    );
  }
}

class MockTileLayer extends MockEventEmitter implements AMapTileLayer {
  readonly layerType: "satellite" | "road_net" | "traffic";
  visible = true;
  private map: MockMap | null = null;

  constructor(layerType: "satellite" | "road_net" | "traffic") {
    super();
    this.layerType = layerType;
  }

  setMap(map: AMapMap | null): void {
    if (this.map && this.map !== map) {
      this.map.detachLayer(this);
    }
    this.map = map instanceof MockMap ? map : null;
    if (this.map) {
      this.map.attachLayer(this);
    }
  }

  show(): void {
    this.visible = true;
    this.map?.requestRender();
  }

  hide(): void {
    this.visible = false;
    this.map?.requestRender();
  }

  destroy(): void {
    this.setMap(null);
    this.clearListeners();
  }
}

class MockCustomLayer implements AMapCustomLayer {
  readonly canvas: HTMLCanvasElement;
  readonly options?: AMapCustomLayerOptions;
  visible: boolean;
  render?: () => void;
  private map: MockMap | null = null;

  constructor(canvas: HTMLCanvasElement, options?: AMapCustomLayerOptions) {
    this.canvas = canvas;
    this.options = options;
    this.visible = options?.visible !== false;
    this.canvas.style.position = "absolute";
    this.canvas.style.left = "0";
    this.canvas.style.top = "0";
    this.canvas.style.pointerEvents = "none";
    this.canvas.style.zIndex = String(options?.zIndex ?? 65);
    if (!this.visible) {
      this.canvas.style.display = "none";
    }
  }

  setMap(map: AMapMap | null): void {
    if (this.map && this.map !== map) {
      this.map.detachCustomLayer(this);
    }
    this.map = map instanceof MockMap ? map : null;
    if (this.map) {
      this.map.attachCustomLayer(this);
    } else {
      this.canvas.remove();
    }
  }

  show(): void {
    this.visible = true;
    this.canvas.style.display = "";
    this.map?.requestRender();
  }

  hide(): void {
    this.visible = false;
    this.canvas.style.display = "none";
  }
}

class MockMarker extends MockEventEmitter implements AMapMarker {
  private position: MockLngLat;
  private content: string | HTMLElement;
  private offset: MockPixel;
  private anchor: string;
  private zIndex: number;
  private extData: unknown;
  private visible = true;
  private map: MockMap | null = null;
  readonly el: HTMLDivElement;

  constructor(options: AMapMarkerOptions) {
    super();
    const [lng, lat] = toLngLatTuple(options.position);
    this.position = new MockLngLat(lng, lat);
    this.content = options.content ?? "";
    this.offset = options.offset
      ? new MockPixel(options.offset.x, options.offset.y)
      : new MockPixel(0, 0);
    this.anchor = options.anchor ?? "top-left";
    this.zIndex = options.zIndex ?? 100;
    this.extData = options.extData;

    this.el = document.createElement("div");
    this.el.className = "amap-marker";
    this.el.setAttribute("data-mock-marker", "true");
    this.syncExtDataAttributes();
    this.el.style.position = "absolute";
    this.el.style.pointerEvents = options.clickable === false ? "none" : "auto";
    this.el.style.cursor = options.clickable === false ? "default" : "pointer";
    this.el.style.zIndex = String(this.zIndex);
    if (options.title) {
      this.el.title = options.title;
    }

    this.applyContent(this.content);
    this.el.addEventListener("click", (event) => {
      event.stopPropagation();
      this.emit("click", { target: this, lnglat: this.position, originEvent: event });
    });
  }

  private syncExtDataAttributes(): void {
    if (typeof this.extData === "string" && this.extData.length > 0) {
      this.el.setAttribute("data-entity-id", this.extData);
      return;
    }
    if (this.extData && typeof this.extData === "object") {
      const data = this.extData as Record<string, unknown>;
      if (typeof data.entityId === "string") {
        this.el.setAttribute("data-entity-id", data.entityId);
      }
      if (typeof data.kind === "string") {
        this.el.setAttribute("data-marker-kind", data.kind);
      }
    }
  }

  private applyContent(content: string | HTMLElement): void {
    this.el.replaceChildren();
    if (typeof content === "string") {
      this.el.innerHTML = content;
    } else if (content instanceof HTMLElement) {
      this.el.appendChild(content);
    }
  }

  attachToMap(map: MockMap | null): void {
    this.map = map;
  }

  setPosition(pos: AMapLngLatLike): void {
    const [lng, lat] = toLngLatTuple(pos);
    this.position = new MockLngLat(lng, lat);
    this.map?.requestRender();
  }

  getPosition(): AMapLngLat {
    return this.position;
  }

  setContent(content: string | HTMLElement): void {
    this.content = content;
    this.applyContent(content);
    this.map?.requestRender();
  }

  setzIndex(zIndex: number): void {
    this.zIndex = zIndex;
    this.el.style.zIndex = String(zIndex);
  }

  setZIndex(zIndex: number): void {
    this.setzIndex(zIndex);
  }

  setOffset(offset: AMapPixel): void {
    this.offset = new MockPixel(offset.x, offset.y);
    this.map?.requestRender();
  }

  setExtData(extData: unknown): void {
    this.extData = extData;
    this.syncExtDataAttributes();
  }

  getExtData(): unknown {
    return this.extData;
  }

  show(): void {
    this.visible = true;
    this.el.style.display = "";
  }

  hide(): void {
    this.visible = false;
    this.el.style.display = "none";
  }

  isVisible(): boolean {
    return this.visible;
  }

  getAnchor(): string {
    return this.anchor;
  }

  getOffset(): MockPixel {
    return this.offset;
  }
}

class MockCircle extends MockEventEmitter implements AMapCircle {
  private center: MockLngLat;
  private radius: number;
  private options: AMapCircleOptions;
  private visible = true;
  private map: MockMap | null = null;
  readonly svgEl: SVGCircleElement;

  constructor(options: AMapCircleOptions) {
    super();
    const [lng, lat] = toLngLatTuple(options.center);
    this.center = new MockLngLat(lng, lat);
    this.radius = options.radius;
    this.options = { ...options };
    this.svgEl = document.createElementNS("http://www.w3.org/2000/svg", "circle");
    this.svgEl.setAttribute("data-mock-circle", "true");
    this.syncAttributes();
  }

  private syncAttributes(): void {
    this.svgEl.setAttribute("stroke", this.options.strokeColor ?? "#03a9f4");
    this.svgEl.setAttribute("stroke-opacity", String(this.options.strokeOpacity ?? 0.8));
    this.svgEl.setAttribute("stroke-width", String(this.options.strokeWeight ?? 2));
    this.svgEl.setAttribute("fill", this.options.fillColor ?? "#03a9f4");
    this.svgEl.setAttribute("fill-opacity", String(this.options.fillOpacity ?? 0.16));
    if (this.options.strokeStyle === "dashed") {
      this.svgEl.setAttribute("stroke-dasharray", "6 4");
    } else {
      this.svgEl.removeAttribute("stroke-dasharray");
    }
    if (typeof this.options.extData === "string" && this.options.extData.length > 0) {
      this.svgEl.setAttribute("data-entity-id", this.options.extData);
    } else if (this.options.extData && typeof this.options.extData === "object") {
      const data = this.options.extData as Record<string, unknown>;
      if (typeof data.entityId === "string") {
        this.svgEl.setAttribute("data-entity-id", data.entityId);
      }
    }
  }

  attachToMap(map: MockMap | null): void {
    this.map = map;
  }

  getStyleOptions(): AMapCircleOptions {
    return this.options;
  }

  setCenter(center: AMapLngLatLike): void {
    const [lng, lat] = toLngLatTuple(center);
    this.center = new MockLngLat(lng, lat);
    this.map?.requestRender();
  }

  getCenter(): AMapLngLat {
    return this.center;
  }

  setRadius(radius: number): void {
    this.radius = radius;
    this.map?.requestRender();
  }

  getRadius(): number {
    return this.radius;
  }

  setOptions(options: Partial<AMapCircleOptions>): void {
    this.options = { ...this.options, ...options };
    if (options.center) {
      const [lng, lat] = toLngLatTuple(options.center);
      this.center = new MockLngLat(lng, lat);
    }
    if (options.radius !== undefined) {
      this.radius = options.radius;
    }
    this.syncAttributes();
    this.map?.requestRender();
  }

  setExtData(extData: unknown): void {
    this.options.extData = extData;
    this.syncAttributes();
  }

  getExtData(): unknown {
    return this.options.extData;
  }

  show(): void {
    this.visible = true;
    this.svgEl.style.display = "";
  }

  hide(): void {
    this.visible = false;
    this.svgEl.style.display = "none";
  }

  isVisible(): boolean {
    return this.visible;
  }
}

class MockPolyline extends MockEventEmitter implements AMapPolyline {
  private path: MockLngLat[];
  private options: AMapPolylineOptions;
  private visible = true;
  private map: MockMap | null = null;
  readonly svgEl: SVGPolylineElement;

  constructor(options: AMapPolylineOptions) {
    super();
    this.options = { ...options };
    this.path = options.path.map((pt) => {
      const [lng, lat] = toLngLatTuple(pt);
      return new MockLngLat(lng, lat);
    });
    this.svgEl = document.createElementNS("http://www.w3.org/2000/svg", "polyline");
    this.svgEl.setAttribute("data-mock-polyline", "true");
    this.svgEl.setAttribute("fill", "none");
    this.syncAttributes();
  }

  private syncAttributes(): void {
    this.svgEl.setAttribute("stroke", this.options.strokeColor ?? "#03a9f4");
    this.svgEl.setAttribute("stroke-opacity", String(this.options.strokeOpacity ?? 0.92));
    this.svgEl.setAttribute("stroke-width", String(this.options.strokeWeight ?? 7));
    this.svgEl.setAttribute("stroke-linejoin", this.options.lineJoin ?? "round");
    this.svgEl.setAttribute("stroke-linecap", this.options.lineCap ?? "round");
    this.svgEl.setAttribute("data-show-dir", String(Boolean(this.options.showDir)));
    if (typeof this.options.extData === "string" && this.options.extData.length > 0) {
      this.svgEl.setAttribute("data-ext-data", this.options.extData);
    }
  }

  attachToMap(map: MockMap | null): void {
    this.map = map;
  }

  getStyleOptions(): AMapPolylineOptions {
    return this.options;
  }

  setPath(path: AMapLngLatLike[]): void {
    this.path = path.map((pt) => {
      const [lng, lat] = toLngLatTuple(pt);
      return new MockLngLat(lng, lat);
    });
    this.map?.requestRender();
  }

  getPath(): AMapLngLat[] {
    return this.path;
  }

  setOptions(options: Partial<AMapPolylineOptions>): void {
    this.options = { ...this.options, ...options };
    if (options.path) {
      this.setPath(options.path);
    }
    this.syncAttributes();
    this.map?.requestRender();
  }

  setExtData(extData: unknown): void {
    this.options.extData = extData;
    this.syncAttributes();
  }

  getExtData(): unknown {
    return this.options.extData;
  }

  show(): void {
    this.visible = true;
    this.svgEl.style.display = "";
  }

  hide(): void {
    this.visible = false;
    this.svgEl.style.display = "none";
  }

  isVisible(): boolean {
    return this.visible;
  }
}

class MockMarkerCluster extends MockEventEmitter implements AMapMarkerCluster {
  private map: MockMap | null;
  private data: AMapMarkerClusterDataItem[];
  private readonly options: AMapMarkerClusterOptions;
  private readonly renderedMarkers: MockMarker[] = [];
  private readonly telemetry: MockAmapTelemetry;

  constructor(
    map: AMapMap,
    data: AMapMarkerClusterDataItem[],
    options: AMapMarkerClusterOptions = {},
    telemetry: MockAmapTelemetry,
  ) {
    super();
    this.telemetry = telemetry;
    this.map = map instanceof MockMap ? map : null;
    this.data = [...data];
    this.options = options;
    if (this.map) {
      this.map.registerCluster(this);
    }
    this.rebuildMarkers();
  }

  setMap(map: AMapMap | null): void {
    if (this.map && this.map !== map) {
      this.clearRenderedMarkers();
      this.map.unregisterCluster(this);
    }
    this.map = map instanceof MockMap ? map : null;
    if (this.map) {
      this.map.registerCluster(this);
      this.rebuildMarkers();
    } else {
      this.clearRenderedMarkers();
    }
  }

  setData(data: AMapMarkerClusterDataItem[]): void {
    this.data = [...data];
    this.rebuildMarkers();
  }

  private clearRenderedMarkers(): void {
    for (const marker of this.renderedMarkers) {
      this.map?.unmountClusterMarker(marker);
      marker.el.remove();
      marker.attachToMap(null);
    }
    this.renderedMarkers.length = 0;
  }

  rebuildMarkers(): void {
    this.clearRenderedMarkers();
    if (!this.map) {
      return;
    }

    const gridSize = this.options.gridSize ?? 60;
    const maxZoom = this.options.maxZoom ?? 16;
    const zoom = this.map.getZoom();

    const groups: AMapMarkerClusterDataItem[][] = [];
    if (zoom > maxZoom) {
      for (const item of this.data) {
        groups.push([item]);
      }
    } else {
      for (const item of this.data) {
        const px = this.map.lngLatToPixel(item.lnglat, zoom);
        let placed = false;
        for (const group of groups) {
          const anchor = group[0]!;
          const anchorPx = this.map.lngLatToPixel(anchor.lnglat, zoom);
          const dist = Math.hypot(px.x - anchorPx.x, px.y - anchorPx.y);
          if (dist <= gridSize) {
            group.push(item);
            placed = true;
            break;
          }
        }
        if (!placed) {
          groups.push([item]);
        }
      }
    }

    for (const group of groups) {
      const avgLng = group.reduce((sum, item) => sum + item.lnglat[0], 0) / group.length;
      const avgLat = group.reduce((sum, item) => sum + item.lnglat[1], 0) / group.length;
      const marker = new MockMarker({ position: [avgLng, avgLat] });

      if (group.length > 1 && this.options.renderClusterMarker) {
        this.options.renderClusterMarker({
          count: group.length,
          marker,
          clusterData: group,
        });
      } else if (this.options.renderMarker) {
        this.options.renderMarker({
          data: group,
          marker,
        });
      } else {
        marker.setContent(
          `<div style="width:28px;height:28px;border-radius:14px;background:#03a9f4;color:#fff;display:flex;align-items:center;justify-content:center;font-size:12px;font-weight:700;">${group.length > 1 ? group.length : ""}</div>`,
        );
      }

      this.renderedMarkers.push(marker);
      this.map.mountClusterMarker(marker);
    }

    this.telemetry.clusterRenderCount += 1;
  }
}

interface MockCircleEditorOptions {
  editOptions?: Partial<AMapCircleOptions>;
  movePoint?: { content?: HTMLElement | string; anchor?: string };
  resizePoint?: { content?: HTMLElement | string; anchor?: string };
}

class MockCircleEditor extends MockEventEmitter implements AMapCircleEditor {
  private readonly map: MockMap;
  private readonly telemetry: MockAmapTelemetry;
  private readonly editorOptions?: MockCircleEditorOptions;
  private target?: MockCircle;
  private opened = false;
  private centerHandle: HTMLButtonElement | null = null;
  private radiusHandle: HTMLButtonElement | null = null;
  private renderHook: (() => void) | null = null;

  constructor(
    map: AMapMap,
    target?: AMapCircle,
    options?: Record<string, unknown>,
    telemetry?: MockAmapTelemetry,
  ) {
    super();
    this.map = map as MockMap;
    this.target = target instanceof MockCircle ? target : undefined;
    this.editorOptions = options as MockCircleEditorOptions | undefined;
    this.telemetry = telemetry ?? createEmptyTelemetry();
  }

  private syncHandlePositions(): void {
    if (!this.opened || !this.target || !this.centerHandle || !this.radiusHandle) {
      return;
    }
    const center = this.target.getCenter();
    const pos = this.map.projectLngLat(center.getLng(), center.getLat());
    const metersPerPixel = this.map.getMetersPerPixel(center.getLat());
    const radiusPx = Math.max(8, this.target.getRadius() / Math.max(0.01, metersPerPixel));

    this.centerHandle.style.left = `${Math.round(pos.x)}px`;
    this.centerHandle.style.top = `${Math.round(pos.y)}px`;
    this.radiusHandle.style.left = `${Math.round(pos.x + radiusPx)}px`;
    this.radiusHandle.style.top = `${Math.round(pos.y)}px`;
  }

  private bindCenterDrag(handle: HTMLButtonElement): void {
    handle.addEventListener("pointerdown", (downEvent) => {
      downEvent.stopPropagation();
      downEvent.preventDefault();
      const onMove = (moveEvent: PointerEvent) => {
        if (!this.target) {
          return;
        }
        const next = this.map.clientPointToLngLat(moveEvent.clientX, moveEvent.clientY);
        this.target.setCenter([next.getLng(), next.getLat()]);
        this.emit("move", { target: this.target, lnglat: next });
      };
      const onUp = () => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        this.emit("end", { target: this.target });
      };
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
    });
    handle.addEventListener("click", (event) => event.stopPropagation());
  }

  private bindRadiusDrag(handle: HTMLButtonElement): void {
    handle.addEventListener("pointerdown", (downEvent) => {
      downEvent.stopPropagation();
      downEvent.preventDefault();
      const onMove = (moveEvent: PointerEvent) => {
        if (!this.target) {
          return;
        }
        const center = this.target.getCenter();
        const centerScreen = this.map.projectLngLat(center.getLng(), center.getLat());
        const rect = this.map.getContainerRect();
        const dx = moveEvent.clientX - rect.left - centerScreen.x;
        const dy = moveEvent.clientY - rect.top - centerScreen.y;
        const pxDist = Math.max(4, Math.hypot(dx, dy));
        const meters = Math.max(10, Math.round(pxDist * this.map.getMetersPerPixel(center.getLat())));
        this.target.setRadius(meters);
        this.emit("adjust", { target: this.target, radius: meters });
      };
      const onUp = () => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        this.emit("end", { target: this.target });
      };
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
    });
    handle.addEventListener("click", (event) => event.stopPropagation());
  }

  open(): void {
    if (this.opened) {
      return;
    }
    this.opened = true;
    this.telemetry.circleEditorOpenCount += 1;

    if (this.target && this.editorOptions?.editOptions) {
      this.target.setOptions(this.editorOptions.editOptions);
    }

    const centerHandle = document.createElement("button");
    centerHandle.type = "button";
    const moveContent = this.editorOptions?.movePoint?.content;
    if (moveContent instanceof HTMLElement) {
      if (
        !moveContent.hasAttribute("data-circle-handle") &&
        !moveContent.querySelector("[data-circle-handle]")
      ) {
        centerHandle.setAttribute("data-circle-handle", "center");
      }
      centerHandle.style.cssText =
        "position:absolute;border:0;background:transparent;transform:translate(-50%,-50%);pointer-events:auto;cursor:grab;z-index:200;padding:0;line-height:0;";
      centerHandle.appendChild(moveContent);
    } else {
      centerHandle.setAttribute("data-circle-handle", "center");
      centerHandle.style.cssText =
        "position:absolute;width:18px;height:18px;border-radius:999px;border:2px solid #fff;background:#03a9f4;transform:translate(-50%,-50%);pointer-events:auto;cursor:move;z-index:200;padding:0;";
    }
    this.bindCenterDrag(centerHandle);

    const radiusHandle = document.createElement("button");
    radiusHandle.type = "button";
    const resizeContent = this.editorOptions?.resizePoint?.content;
    if (resizeContent instanceof HTMLElement) {
      if (
        !resizeContent.hasAttribute("data-circle-handle") &&
        !resizeContent.querySelector("[data-circle-handle]")
      ) {
        radiusHandle.setAttribute("data-circle-handle", "radius");
      }
      radiusHandle.style.cssText =
        "position:absolute;border:0;background:transparent;transform:translate(-50%,-50%);pointer-events:auto;cursor:ew-resize;z-index:200;padding:0;overflow:visible;line-height:0;";
      radiusHandle.appendChild(resizeContent);
    } else {
      radiusHandle.setAttribute("data-circle-handle", "radius");
      radiusHandle.style.cssText =
        "position:absolute;width:14px;height:14px;border-radius:999px;border:2px solid #fff;background:#38bdf8;transform:translate(-50%,-50%);pointer-events:auto;cursor:ew-resize;z-index:200;padding:0;";
    }
    this.bindRadiusDrag(radiusHandle);

    this.centerHandle = centerHandle;
    this.radiusHandle = radiusHandle;
    this.map.mountEditorHandles(centerHandle, radiusHandle);
    this.renderHook = () => this.syncHandlePositions();
    this.map.addRenderHook(this.renderHook);
    this.syncHandlePositions();
  }

  close(): void {
    if (!this.opened) {
      return;
    }
    this.opened = false;
    this.telemetry.circleEditorCloseCount += 1;
    if (this.renderHook) {
      this.map.removeRenderHook(this.renderHook);
      this.renderHook = null;
    }
    this.centerHandle?.remove();
    this.radiusHandle?.remove();
    this.centerHandle = null;
    this.radiusHandle = null;
  }

  setTarget(target?: AMapCircle): void {
    this.target = target instanceof MockCircle ? target : undefined;
    this.syncHandlePositions();
  }

  getTarget(): AMapCircle | undefined {
    return this.target;
  }
}

class MockGeocoder implements AMapGeocoder {
  private readonly telemetry: MockAmapTelemetry;
  private readonly failureConfig: MockAmapFailureConfig;

  constructor(telemetry: MockAmapTelemetry, failureConfig: MockAmapFailureConfig) {
    this.telemetry = telemetry;
    this.failureConfig = failureConfig;
  }

  getAddress(
    lnglat: AMapLngLatLike,
    callback: (status: string, result: unknown) => void,
  ): void {
    const tuple = toLngLatTuple(lnglat);
    this.telemetry.geocoderCalls.push({ lnglat: tuple });

    const errCode = this.failureConfig.geocoderErrorCode;
    if (errCode) {
      const infoMap: Record<string, string> = {
        "10001": "INVALID_USER_KEY",
        "10003": "DAILY_QUERY_OVER_LIMIT",
        "10004": "ACCESS_TOO_FREQUENT",
      };
      callback("error", {
        infocode: errCode,
        info: infoMap[errCode] ?? "GEOCODER_ERROR",
      });
      return;
    }

    callback("complete", {
      regeocode: {
        formattedAddress: "北京市海淀区中关村大街1号",
      },
    });
  }
}

class MockPlaceSearch implements AMapPlaceSearch {
  private readonly telemetry: MockAmapTelemetry;

  constructor(telemetry: MockAmapTelemetry) {
    this.telemetry = telemetry;
  }

  search(keyword: string, callback: (status: string, result: unknown) => void): void {
    this.telemetry.placeSearchCalls.push(keyword);
    const trimmed = keyword.trim();
    if (!trimmed) {
      callback("no_data", { poiList: { pois: [] } });
      return;
    }
    if (trimmed.includes("咖啡")) {
      callback("complete", {
        poiList: {
          pois: [
            {
              id: "mock-poi-coffee-1",
              name: "星河精品咖啡",
              cityname: "北京市",
              adname: "朝阳区",
              address: "光辉路 18 号",
              location: new MockLngLat(116.4215, 39.9324),
            },
          ],
        },
      });
      return;
    }
    if (trimmed.includes("科技园")) {
      callback("complete", {
        poiList: {
          pois: [
            {
              id: "mock-poi-park-1",
              name: "中关村软件园",
              cityname: "北京市",
              adname: "海淀区",
              address: "软件园广场 1 号",
              location: new MockLngLat(116.2985, 40.0482),
            },
          ],
        },
      });
      return;
    }
    callback("complete", {
      poiList: {
        pois: [
          {
            id: "mock-poi-generic-1",
            name: `${trimmed}广场`,
            cityname: "北京市",
            adname: "东城区",
            address: "示例大道 1 号",
            location: new MockLngLat(116.4102, 39.9218),
          },
        ],
      },
    });
  }
}

class MockMap extends MockEventEmitter implements AMapMap {
  private readonly host: HTMLElement;
  private readonly containerEl: HTMLDivElement;
  private readonly svgScene: SVGSVGElement;
  private readonly vectorsSvg: SVGSVGElement;
  private readonly markerLayer: HTMLDivElement;
  private readonly clusterLayer: HTMLDivElement;
  private readonly canvasEl: HTMLCanvasElement;
  private readonly telemetry: MockAmapTelemetry;
  private readonly simulateDynamicStyle: boolean;

  private zoom: number;
  private center: MockLngLat;
  private mapStyle: string;
  private pitch = 0;
  private dragEnable = true;
  private destroyed = false;

  private readonly overlays: Array<MockMarker | MockCircle | MockPolyline> = [];
  private readonly layers: MockTileLayer[] = [];
  private readonly customLayers: MockCustomLayer[] = [];
  private readonly clusters: MockMarkerCluster[] = [];
  private readonly clusterMarkers: MockMarker[] = [];
  private readonly renderHooks = new Set<() => void>();

  constructor(
    container: string | HTMLElement,
    options: AMapMapOptions = {},
    telemetry: MockAmapTelemetry,
    failureConfig: MockAmapFailureConfig,
    simulateDynamicStyle = false,
  ) {
    super();
    this.telemetry = telemetry;
    this.simulateDynamicStyle = simulateDynamicStyle;
    this.telemetry.initCount += 1;
    this.telemetry.securitySnapshots.push({
      forceWebGL: typeof window !== "undefined" ? window.forceWebGL : undefined,
      securityConfig:
        typeof window !== "undefined" && window._AMapSecurityConfig
          ? { ...window._AMapSecurityConfig }
          : undefined,
    });

    if (options.zoomEnable === false) {
      this.telemetry.zoomEnableFalseObserved = true;
    }

    if (failureConfig.overLimit) {
      const error = new Error("DAILY_QUERY_OVER_LIMIT (10003)");
      Object.assign(error, {
        infocode: "10003",
        info: "DAILY_QUERY_OVER_LIMIT",
      });
      throw error;
    }

    if (failureConfig.remainingFailures > 0) {
      failureConfig.remainingFailures -= 1;
      const error = new Error("Mock AMap initialization failure");
      Object.assign(error, {
        infocode: "10001",
        info: "INVALID_USER_KEY",
      });
      throw error;
    }

    const resolvedHost =
      typeof container === "string" ? document.getElementById(container) : container;
    if (!resolvedHost) {
      throw new Error("Mock AMap container element not found");
    }

    this.host = resolvedHost;
    this.zoom = options.zoom ?? DEFAULT_ZOOM;
    const initialCenter = options.center ? toLngLatTuple(options.center) : DEFAULT_CENTER;
    this.center = new MockLngLat(initialCenter[0], initialCenter[1]);
    this.mapStyle = options.mapStyle ?? "amap://styles/dark";
    this.pitch = options.pitch ?? 0;
    this.dragEnable = options.dragEnable !== false;

    this.telemetry.styles.push(this.mapStyle);

    this.containerEl = document.createElement("div");
    this.containerEl.className = "amap-container";
    this.containerEl.style.position = "relative";
    this.containerEl.style.width = "100%";
    this.containerEl.style.height = "100%";
    this.containerEl.style.overflow = "hidden";
    this.containerEl.style.userSelect = "none";

    // Builds a WebGL canvas stub so lifecycle code calls WEBGL_lose_context in tests.
    this.canvasEl = document.createElement("canvas");
    this.canvasEl.className = "amap-layer";
    this.canvasEl.style.position = "absolute";
    this.canvasEl.style.inset = "0";
    this.canvasEl.style.width = "100%";
    this.canvasEl.style.height = "100%";
    this.canvasEl.style.pointerEvents = "none";
    this.patchCanvasWebGLSpy(this.canvasEl);
    this.telemetry.canvases += 1;

    this.svgScene = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    this.svgScene.setAttribute("class", "amap-mock-scene");
    this.svgScene.style.position = "absolute";
    this.svgScene.style.inset = "0";
    this.svgScene.style.width = "100%";
    this.svgScene.style.height = "100%";
    this.svgScene.style.pointerEvents = "none";

    this.vectorsSvg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    this.vectorsSvg.setAttribute("class", "amap-vectors");
    this.vectorsSvg.style.position = "absolute";
    this.vectorsSvg.style.inset = "0";
    this.vectorsSvg.style.width = "100%";
    this.vectorsSvg.style.height = "100%";
    this.vectorsSvg.style.pointerEvents = "none";

    this.markerLayer = document.createElement("div");
    this.markerLayer.className = "amap-markers";
    this.markerLayer.style.position = "absolute";
    this.markerLayer.style.inset = "0";
    this.markerLayer.style.pointerEvents = "none";
    this.markerLayer.style.zIndex = "2";

    this.clusterLayer = document.createElement("div");
    this.clusterLayer.className = "amap-cluster-markers";
    this.clusterLayer.style.position = "absolute";
    this.clusterLayer.style.inset = "0";
    this.clusterLayer.style.pointerEvents = "none";
    this.clusterLayer.style.zIndex = "3";

    const logoEl = document.createElement("a");
    logoEl.className = "amap-logo";
    logoEl.setAttribute("aria-label", "高德地图");
    logoEl.style.position = "absolute";
    logoEl.style.left = "8px";
    logoEl.style.bottom = "8px";
    logoEl.style.zIndex = "4";
    logoEl.style.display = "inline-flex";
    logoEl.style.alignItems = "center";
    logoEl.style.height = "18px";
    logoEl.style.padding = "0 6px";
    logoEl.style.borderRadius = "4px";
    logoEl.style.fontSize = "11px";
    logoEl.style.fontWeight = "700";
    logoEl.style.letterSpacing = "0.2px";
    logoEl.style.background = "rgba(18, 22, 38, 0.72)";
    logoEl.style.color = "#e5edff";
    logoEl.style.border = "1px solid rgba(255, 255, 255, 0.16)";
    logoEl.style.pointerEvents = "none";
    logoEl.textContent = "高德地图";

    const copyrightEl = document.createElement("div");
    copyrightEl.className = "amap-copyright";
    copyrightEl.style.position = "absolute";
    copyrightEl.style.left = "76px";
    copyrightEl.style.bottom = "8px";
    copyrightEl.style.zIndex = "4";
    copyrightEl.style.fontSize = "10px";
    copyrightEl.style.lineHeight = "18px";
    copyrightEl.style.padding = "0 6px";
    copyrightEl.style.borderRadius = "4px";
    copyrightEl.style.background = "rgba(18, 22, 38, 0.56)";
    copyrightEl.style.color = "rgba(229, 237, 255, 0.84)";
    copyrightEl.style.whiteSpace = "nowrap";
    copyrightEl.style.pointerEvents = "none";
    copyrightEl.textContent = "© AutoNavi GS(2024)1234号";

    this.containerEl.append(
      this.svgScene,
      this.canvasEl,
      this.vectorsSvg,
      this.markerLayer,
      this.clusterLayer,
      logoEl,
      copyrightEl,
    );

    if (this.simulateDynamicStyle) {
      const resizeFrame = document.createElement("iframe");
      resizeFrame.setAttribute("data-mock-resize-frame", "true");
      resizeFrame.style.cssText =
        "position:absolute;inset:0;width:100%;height:100%;border:0;background:transparent;";
      this.containerEl.prepend(resizeFrame);
      if (!document.getElementById("AMap_Dynamic_style")) {
        const dynamicStyle = document.createElement("style");
        dynamicStyle.id = "AMap_Dynamic_style";
        dynamicStyle.textContent = ".amap-container{position:relative;}.amap-dynamic-marker{cursor:pointer;}";
        document.head.appendChild(dynamicStyle);
      }
    }

    this.containerEl.addEventListener("click", (event) => {
      const lnglat = this.clientPointToLngLat(event.clientX, event.clientY);
      this.emit("click", { lnglat, originEvent: event });
    });

    this.host.replaceChildren(this.containerEl);

    if (Array.isArray(options.layers)) {
      for (const layer of options.layers) {
        if (layer instanceof MockTileLayer) {
          this.attachLayer(layer);
        }
      }
    }

    this.requestRender();
    queueMicrotask(() => {
      if (!this.destroyed) {
        this.emit("complete", {});
      }
    });
  }

  private patchCanvasWebGLSpy(canvas: HTMLCanvasElement): void {
    const nativeGetContext = canvas.getContext.bind(canvas) as (
      contextId: string,
      options?: unknown,
    ) => unknown;
    const telemetry = this.telemetry;
    let fakeWebGl: { getExtension: (name: string) => unknown } | null = null;

    canvas.getContext = ((contextId: string, options?: unknown) => {
      const ctx = nativeGetContext(contextId, options);
      if (
        contextId === "webgl2" ||
        contextId === "webgl" ||
        contextId === "experimental-webgl"
      ) {
        if (ctx && typeof (ctx as WebGLRenderingContext).getExtension === "function") {
          const gl = ctx as WebGLRenderingContext & { __haWrapped?: boolean };
          if (!gl.__haWrapped) {
            const origGetExt = gl.getExtension.bind(gl);
            gl.getExtension = ((extName: string) => {
              const ext = origGetExt(extName);
              if (extName === "WEBGL_lose_context") {
                if (ext && typeof ext.loseContext === "function") {
                  const origLose = ext.loseContext.bind(ext);
                  return {
                    ...ext,
                    loseContext: () => {
                      telemetry.loseContextCount += 1;
                      origLose();
                    },
                  };
                }
                return {
                  loseContext: () => {
                    telemetry.loseContextCount += 1;
                  },
                };
              }
              return ext;
            }) as WebGLRenderingContext["getExtension"];
            gl.__haWrapped = true;
          }
          return gl;
        }

        if (!fakeWebGl) {
          fakeWebGl = {
            getExtension: (extName: string) => {
              if (extName === "WEBGL_lose_context") {
                return {
                  loseContext: () => {
                    telemetry.loseContextCount += 1;
                  },
                };
              }
              return null;
            },
          };
        }
        return fakeWebGl;
      }
      return ctx;
    }) as HTMLCanvasElement["getContext"];
  }

  attachLayer(layer: MockTileLayer): void {
    if (!this.layers.includes(layer)) {
      this.layers.push(layer);
    }
    this.syncLayerTelemetry();
    this.requestRender();
  }

  detachLayer(layer: MockTileLayer): void {
    const idx = this.layers.indexOf(layer);
    if (idx >= 0) {
      this.layers.splice(idx, 1);
    }
    this.syncLayerTelemetry();
    this.requestRender();
  }

  attachCustomLayer(layer: MockCustomLayer): void {
    if (!this.customLayers.includes(layer)) {
      this.customLayers.push(layer);
      this.containerEl.insertBefore(layer.canvas, this.markerLayer);
    }
  }

  detachCustomLayer(layer: MockCustomLayer): void {
    const idx = this.customLayers.indexOf(layer);
    if (idx >= 0) {
      this.customLayers.splice(idx, 1);
      layer.canvas.remove();
    }
  }

  private syncLayerTelemetry(): void {
    this.telemetry.activeLayers = this.layers
      .filter((layer) => layer.visible)
      .map((layer) => layer.layerType);
  }

  registerCluster(cluster: MockMarkerCluster): void {
    if (!this.clusters.includes(cluster)) {
      this.clusters.push(cluster);
    }
  }

  unregisterCluster(cluster: MockMarkerCluster): void {
    const idx = this.clusters.indexOf(cluster);
    if (idx >= 0) {
      this.clusters.splice(idx, 1);
    }
  }

  mountClusterMarker(marker: MockMarker): void {
    marker.attachToMap(this);
    if (!this.clusterMarkers.includes(marker)) {
      this.clusterMarkers.push(marker);
    }
    this.clusterLayer.appendChild(marker.el);
    this.positionMarkerElement(marker);
    this.updateOverlayCounts();
  }

  unmountClusterMarker(marker: MockMarker): void {
    const idx = this.clusterMarkers.indexOf(marker);
    if (idx >= 0) {
      this.clusterMarkers.splice(idx, 1);
      this.updateOverlayCounts();
    }
  }

  private updateOverlayCounts(): void {
    this.telemetry.markerCount =
      this.overlays.filter((item) => item instanceof MockMarker && item.isVisible()).length +
      this.clusterMarkers.length;
    this.telemetry.circleCount = this.overlays.filter(
      (item) => item instanceof MockCircle && item.isVisible(),
    ).length;
    const polylines = this.overlays.filter(
      (item): item is MockPolyline => item instanceof MockPolyline && item.isVisible(),
    );
    this.telemetry.polylineCount = polylines.length;
    this.telemetry.polylineSegments = polylines.map((poly) => ({
      path: poly.getPath().map((pt) => [pt.getLng(), pt.getLat()] as [number, number]),
      strokeColor: poly.getStyleOptions().strokeColor,
      strokeWeight: poly.getStyleOptions().strokeWeight,
      strokeOpacity: poly.getStyleOptions().strokeOpacity,
      strokeStyle: poly.getStyleOptions().strokeStyle,
      strokeDasharray: poly.getStyleOptions().strokeDasharray,
      isOutline: poly.getStyleOptions().isOutline,
      showDir: poly.getStyleOptions().showDir,
      zIndex: poly.getStyleOptions().zIndex,
      extData: poly.getExtData(),
    }));
  }

  mountEditorHandles(...handles: HTMLElement[]): void {
    this.clusterLayer.append(...handles);
  }

  addRenderHook(hook: () => void): void {
    this.renderHooks.add(hook);
  }

  removeRenderHook(hook: () => void): void {
    this.renderHooks.delete(hook);
  }

  getContainerRect(): DOMRect {
    return this.containerEl.getBoundingClientRect();
  }

  getMetersPerPixel(lat: number): number {
    return (156543.03392 * Math.cos((lat * Math.PI) / 180)) / Math.pow(2, this.zoom);
  }

  projectLngLat(lng: number, lat: number): { x: number; y: number } {
    return this.projectToScreen(lng, lat);
  }

  clientPointToLngLat(clientX: number, clientY: number): MockLngLat {
    const rect = this.containerEl.getBoundingClientRect();
    const { width, height } = this.getDimensions();
    const sx = clientX - rect.left;
    const sy = clientY - rect.top;
    const centerPx = lngLatToWorldPixel(this.center.lng, this.center.lat, this.zoom);
    const [lng, lat] = worldPixelToLngLat(
      centerPx.x + (sx - width / 2),
      centerPx.y + (sy - height / 2),
      this.zoom,
    );
    return new MockLngLat(lng, lat);
  }

  private getDimensions(): { width: number; height: number } {
    const rect = this.host.getBoundingClientRect();
    const width = Math.max(1, Math.round(rect.width || this.host.clientWidth || 390));
    const height = Math.max(1, Math.round(rect.height || this.host.clientHeight || 600));
    return { width, height };
  }

  private projectToScreen(lng: number, lat: number): { x: number; y: number } {
    const { width, height } = this.getDimensions();
    const centerPx = lngLatToWorldPixel(this.center.lng, this.center.lat, this.zoom);
    const targetPx = lngLatToWorldPixel(lng, lat, this.zoom);
    return {
      x: width / 2 + (targetPx.x - centerPx.x),
      y: height / 2 + (targetPx.y - centerPx.y),
    };
  }

  private positionMarkerElement(marker: MockMarker): void {
    const pos = marker.getPosition();
    const screen = this.projectToScreen(pos.getLng(), pos.getLat());
    const offset = marker.getOffset();
    const anchor = marker.getAnchor();

    let translateX = "0%";
    let translateY = "0%";
    if (anchor === "bottom-center") {
      translateX = "-50%";
      translateY = "-100%";
    } else if (anchor === "center") {
      translateX = "-50%";
      translateY = "-50%";
    }

    marker.el.style.left = `${Math.round(screen.x + offset.x)}px`;
    marker.el.style.top = `${Math.round(screen.y + offset.y)}px`;
    marker.el.style.transform = `translate(${translateX}, ${translateY})`;
  }

  requestRender(): void {
    if (this.destroyed) {
      return;
    }
    this.syncLayerTelemetry();
    this.renderVectorScene();

    const { width, height } = this.getDimensions();
    this.vectorsSvg.setAttribute("viewBox", `0 0 ${width} ${height}`);

    for (const overlay of this.overlays) {
      if (overlay instanceof MockMarker) {
        this.positionMarkerElement(overlay);
      } else if (overlay instanceof MockCircle) {
        const pos = overlay.getCenter();
        const screen = this.projectToScreen(pos.getLng(), pos.getLat());
        const metersPerPixel =
          (156543.03392 * Math.cos((pos.getLat() * Math.PI) / 180)) / Math.pow(2, this.zoom);
        const radiusPx = Math.max(4, overlay.getRadius() / Math.max(0.01, metersPerPixel));
        overlay.svgEl.setAttribute("cx", String(Math.round(screen.x)));
        overlay.svgEl.setAttribute("cy", String(Math.round(screen.y)));
        overlay.svgEl.setAttribute("r", String(Math.round(radiusPx)));
      } else if (overlay instanceof MockPolyline) {
        const pts = overlay
          .getPath()
          .map((pt) => {
            const screen = this.projectToScreen(pt.getLng(), pt.getLat());
            return `${Math.round(screen.x)},${Math.round(screen.y)}`;
          })
          .join(" ");
        overlay.svgEl.setAttribute("points", pts);
      }
    }

    for (const clusterMarker of this.clusterMarkers) {
      this.positionMarkerElement(clusterMarker);
    }

    for (const hook of this.renderHooks) {
      hook();
    }

    for (const customLayer of this.customLayers) {
      if (customLayer.visible) {
        customLayer.render?.();
        this.telemetry.customLayerRenderCount += 1;
      }
    }

    this.updateOverlayCounts();
  }

  private renderVectorScene(): void {
    const { width, height } = this.getDimensions();
    this.svgScene.setAttribute("viewBox", `0 0 ${width} ${height}`);

    const isLight =
      this.mapStyle.includes("whitesmoke") ||
      this.mapStyle.includes("normal") ||
      this.mapStyle.includes("light");
    const hasSatellite = this.layers.some((layer) => layer.layerType === "satellite" && layer.visible);
    const hasRoadNet = this.layers.some((layer) => layer.layerType === "road_net" && layer.visible);
    const hasTraffic = this.layers.some((layer) => layer.layerType === "traffic" && layer.visible);

    const bgColor = hasSatellite ? "#101e1a" : isLight ? "#eef1f5" : "#121526";
    const gridColor = hasSatellite ? "#1d3129" : isLight ? "#dfe5ee" : "#1b2038";
    const waterColor = hasSatellite ? "#091826" : isLight ? "#c6e0f7" : "#0c172c";
    const parkColor = hasSatellite ? "#183325" : isLight ? "#d9ecd5" : "#16282b";
    const majorRoad = hasSatellite
      ? hasRoadNet
        ? "#64748b"
        : "rgba(148, 163, 184, 0.25)"
      : isLight
        ? "#ffffff"
        : "#333866";
    const minorRoad = hasSatellite
      ? hasRoadNet
        ? "#475569"
        : "rgba(148, 163, 184, 0.14)"
      : isLight
        ? "#f8fafc"
        : "#212647";
    const labelColor = hasSatellite ? "#cbd5e1" : isLight ? "#64748b" : "#737bb0";

    const beijingOrigin = this.projectToScreen(116.397428, 39.90923);
    const offsetX = Math.round(beijingOrigin.x - width / 2);
    const offsetY = Math.round(beijingOrigin.y - height / 2);

    const parts: string[] = [];
    parts.push(`<rect width="${width}" height="${height}" fill="${bgColor}" />`);

    const step = 48;
    const startX = ((offsetX % step) + step) % step;
    const startY = ((offsetY % step) + step) % step;
    for (let x = startX; x < width; x += step) {
      parts.push(`<line x1="${x}" y1="0" x2="${x}" y2="${height}" stroke="${gridColor}" stroke-width="1" />`);
    }
    for (let y = startY; y < height; y += step) {
      parts.push(`<line x1="0" y1="${y}" x2="${width}" y2="${y}" stroke="${gridColor}" stroke-width="1" />`);
    }

    if (hasSatellite) {
      parts.push(
        `<g opacity="0.45">` +
          `<rect x="${Math.round(width * 0.08)}" y="${Math.round(height * 0.14)}" width="${Math.round(width * 0.28)}" height="${Math.round(height * 0.18)}" rx="6" fill="#233b30" />` +
          `<rect x="${Math.round(width * 0.52)}" y="${Math.round(height * 0.42)}" width="${Math.round(width * 0.34)}" height="${Math.round(height * 0.22)}" rx="6" fill="#1e3229" />` +
          `</g>`,
      );
    }

    // Draws urban parks and a river corridor.
    parts.push(
      `<path d="M ${-40 + offsetX * 0.15} ${Math.round(height * 0.28)} Q ${Math.round(width * 0.42)} ${Math.round(height * 0.18)} ${width + 40} ${Math.round(height * 0.36)}" fill="none" stroke="${waterColor}" stroke-width="26" stroke-linecap="round" />`,
    );
    parts.push(
      `<rect x="${Math.round(width * 0.62)}" y="${Math.round(height * 0.14)}" width="92" height="58" rx="16" fill="${parkColor}" />`,
    );

    // Draws secondary ring and cross roads.
    parts.push(
      `<rect x="${Math.round(width * 0.18)}" y="${Math.round(height * 0.16)}" width="${Math.round(width * 0.64)}" height="${Math.round(height * 0.58)}" rx="24" fill="none" stroke="${minorRoad}" stroke-width="5" />`,
    );
    parts.push(
      `<line x1="0" y1="${Math.round(height * 0.48)}" x2="${width}" y2="${Math.round(height * 0.48)}" stroke="${majorRoad}" stroke-width="9" />`,
    );
    parts.push(
      `<line x1="${Math.round(width * 0.5)}" y1="0" x2="${Math.round(width * 0.5)}" y2="${height}" stroke="${majorRoad}" stroke-width="8" />`,
    );

    if (hasTraffic) {
      parts.push(
        `<line x1="0" y1="${Math.round(height * 0.48)}" x2="${Math.round(width * 0.45)}" y2="${Math.round(height * 0.48)}" stroke="#22c55e" stroke-width="4" />`,
        `<line x1="${Math.round(width * 0.45)}" y1="${Math.round(height * 0.48)}" x2="${Math.round(width * 0.72)}" y2="${Math.round(height * 0.48)}" stroke="#f59e0b" stroke-width="4" />`,
        `<line x1="${Math.round(width * 0.72)}" y1="${Math.round(height * 0.48)}" x2="${width}" y2="${Math.round(height * 0.48)}" stroke="#ef4444" stroke-width="4" />`,
        `<line x1="${Math.round(width * 0.5)}" y1="${Math.round(height * 0.15)}" x2="${Math.round(width * 0.5)}" y2="${Math.round(height * 0.75)}" stroke="#22c55e" stroke-width="4" />`,
      );
    }

    if (!hasSatellite || hasRoadNet) {
      parts.push(
        `<text x="${Math.round(width * 0.24)}" y="${Math.round(height * 0.24)}" fill="${labelColor}" font-size="11" font-family="system-ui, sans-serif">海淀区</text>`,
        `<text x="${Math.round(width * 0.68)}" y="${Math.round(height * 0.22)}" fill="${labelColor}" font-size="11" font-family="system-ui, sans-serif">朝阳公园</text>`,
        `<text x="${Math.round(width * 0.54)}" y="${Math.round(height * 0.46)}" fill="${labelColor}" font-size="11" font-family="system-ui, sans-serif">长安街</text>`,
      );
    }

    this.svgScene.innerHTML = parts.join("");
    this.svgScene.setAttribute("data-map-style", this.mapStyle);
    this.svgScene.setAttribute("data-satellite", String(hasSatellite));
    this.svgScene.setAttribute("data-traffic", String(hasTraffic));
    this.svgScene.setAttribute("data-pitch", String(this.pitch));
  }

  getZoom(): number {
    return this.zoom;
  }

  setZoom(zoom: number): void {
    this.zoom = Math.max(3, Math.min(20, zoom));
    for (const cluster of this.clusters) {
      cluster.rebuildMarkers();
    }
    this.requestRender();
    this.emit("zoomchange", {});
  }

  zoomIn(): void {
    this.setZoom(this.zoom + 1);
  }

  zoomOut(): void {
    this.setZoom(this.zoom - 1);
  }

  getCenter(): AMapLngLat {
    return this.center;
  }

  setCenter(center: AMapLngLatLike): void {
    const [lng, lat] = toLngLatTuple(center);
    this.center = new MockLngLat(lng, lat);
    this.requestRender();
    this.emit("moveend", {});
  }

  setZoomAndCenter(
    zoom: number,
    center: AMapLngLatLike,
    immediately?: boolean,
    duration?: number,
  ): void {
    const [lng, lat] = toLngLatTuple(center);
    this.zoom = Math.max(3, Math.min(20, zoom));
    this.center = new MockLngLat(lng, lat);
    this.telemetry.zoomAndCenterCalls.push({
      zoom: this.zoom,
      center: [lng, lat],
      immediately,
      duration,
    });
    for (const cluster of this.clusters) {
      cluster.rebuildMarkers();
    }
    this.requestRender();
    this.emit("zoomchange", {});
    this.emit("moveend", {});
  }

  setFitView(
    overlays?: AMapOverlay[] | null,
    immediately?: boolean,
    avoid?: [number, number, number, number],
    maxZoom = 17,
  ): AMapBounds | void {
    const targets: AMapOverlay[] =
      overlays && overlays.length > 0
        ? overlays
        : [...this.overlays, ...this.clusterMarkers];

    this.telemetry.fitViewCalls.push({
      overlaysCount: targets.length,
      immediately,
      avoid,
      maxZoom,
    });

    const points: Array<[number, number]> = [];
    for (const overlay of targets) {
      if (overlay instanceof MockMarker) {
        const pos = overlay.getPosition();
        points.push([pos.getLng(), pos.getLat()]);
      } else if (overlay instanceof MockCircle) {
        const pos = overlay.getCenter();
        points.push([pos.getLng(), pos.getLat()]);
      } else if (overlay instanceof MockPolyline) {
        for (const pt of overlay.getPath()) {
          points.push([pt.getLng(), pt.getLat()]);
        }
      } else if (overlay.getPosition) {
        const pos = overlay.getPosition();
        points.push([pos.getLng(), pos.getLat()]);
      }
    }

    if (points.length === 0) {
      return;
    }

    let minLng = points[0]![0];
    let maxLng = points[0]![0];
    let minLat = points[0]![1];
    let maxLat = points[0]![1];
    for (const [lng, lat] of points) {
      minLng = Math.min(minLng, lng);
      maxLng = Math.max(maxLng, lng);
      minLat = Math.min(minLat, lat);
      maxLat = Math.max(maxLat, lat);
    }

    const midLng = (minLng + maxLng) / 2;
    const midLat = (minLat + maxLat) / 2;
    const { width, height } = this.getDimensions();
    const [top, bottom, left, right] = avoid ?? [0, 0, 0, 0];
    const availW = Math.max(80, width - left - right);
    const availH = Math.max(80, height - top - bottom);

    let chosenZoom = Math.min(maxZoom, 15);
    if (points.length > 1) {
      chosenZoom = 3;
      for (let z = maxZoom; z >= 3; z -= 0.5) {
        const swPx = lngLatToWorldPixel(minLng, minLat, z);
        const nePx = lngLatToWorldPixel(maxLng, maxLat, z);
        const spanX = Math.abs(nePx.x - swPx.x);
        const spanY = Math.abs(swPx.y - nePx.y);
        if (spanX <= availW * 0.8 && spanY <= availH * 0.8) {
          chosenZoom = z;
          break;
        }
      }
    }

    const dx = (left - right) / 2;
    const dy = (top - bottom) / 2;
    const midWorld = lngLatToWorldPixel(midLng, midLat, chosenZoom);
    const compensated = worldPixelToLngLat(midWorld.x - dx, midWorld.y - dy, chosenZoom);

    const prevZoom = this.zoom;
    this.zoom = chosenZoom;
    this.center = new MockLngLat(compensated[0], compensated[1]);
    for (const cluster of this.clusters) {
      cluster.rebuildMarkers();
    }
    this.requestRender();
    if (this.zoom !== prevZoom) {
      this.emit("zoomchange", {});
    }

    return new MockBounds(new MockLngLat(minLng, minLat), new MockLngLat(maxLng, maxLat));
  }

  setMapStyle(style: string): void {
    this.mapStyle = style;
    this.telemetry.styles.push(style);
    this.requestRender();
  }

  getMapStyle(): string {
    return this.mapStyle;
  }

  setLayers(layers: AMapTileLayer[]): void {
    this.layers.length = 0;
    for (const layer of layers) {
      if (layer instanceof MockTileLayer) {
        this.layers.push(layer);
      }
    }
    this.requestRender();
  }

  addLayer(layer: AMapTileLayer): void {
    if (layer instanceof MockTileLayer) {
      this.attachLayer(layer);
    }
  }

  removeLayer(layer: AMapTileLayer): void {
    if (layer instanceof MockTileLayer) {
      this.detachLayer(layer);
    }
  }

  add(
    overlays:
      | AMapOverlay
      | AMapOverlay[]
      | AMapTileLayer
      | AMapTileLayer[]
      | AMapCustomLayer
      | AMapCustomLayer[],
  ): void {
    const list = Array.isArray(overlays) ? overlays : [overlays];
    for (const item of list) {
      if (item instanceof MockTileLayer) {
        this.attachLayer(item);
      } else if (item instanceof MockCustomLayer) {
        item.setMap(this);
      } else if (item instanceof MockMarker) {
        if (!this.overlays.includes(item)) {
          this.overlays.push(item);
        }
        item.attachToMap(this);
        this.markerLayer.appendChild(item.el);
      } else if (item instanceof MockCircle) {
        if (!this.overlays.includes(item)) {
          this.overlays.push(item);
        }
        item.attachToMap(this);
        this.vectorsSvg.appendChild(item.svgEl);
      } else if (item instanceof MockPolyline) {
        if (!this.overlays.includes(item)) {
          this.overlays.push(item);
        }
        item.attachToMap(this);
        this.vectorsSvg.appendChild(item.svgEl);
      }
    }
    this.requestRender();
  }

  remove(
    overlays:
      | AMapOverlay
      | AMapOverlay[]
      | AMapTileLayer
      | AMapTileLayer[]
      | AMapCustomLayer
      | AMapCustomLayer[],
  ): void {
    const list = Array.isArray(overlays) ? overlays : [overlays];
    for (const item of list) {
      if (item instanceof MockTileLayer) {
        this.detachLayer(item);
      } else if (item instanceof MockCustomLayer) {
        item.setMap(null);
      } else if (item instanceof MockMarker || item instanceof MockCircle || item instanceof MockPolyline) {
        const idx = this.overlays.indexOf(item);
        if (idx >= 0) {
          this.overlays.splice(idx, 1);
        }
        item.attachToMap(null);
        if (item instanceof MockMarker) {
          item.el.remove();
        } else {
          item.svgEl.remove();
        }
      }
    }
    this.requestRender();
  }

  clearMap(): void {
    for (const item of this.overlays) {
      item.attachToMap(null);
    }
    this.overlays.length = 0;
    this.markerLayer.replaceChildren();
    this.vectorsSvg.replaceChildren();
    this.clusterMarkers.length = 0;
    this.clusterLayer.replaceChildren();
    this.requestRender();
  }

  destroy(): void {
    if (this.destroyed) {
      return;
    }
    this.destroyed = true;
    this.telemetry.destroyCount += 1;
    this.clearMap();
    for (const customLayer of [...this.customLayers]) {
      customLayer.setMap(null);
    }
    this.layers.length = 0;
    this.clusters.length = 0;
    this.clearListeners();
    this.containerEl.remove();
  }

  resize(): void {
    this.telemetry.resizeCount += 1;
    this.requestRender();
  }

  getSize(): AMapSize {
    const { width, height } = this.getDimensions();
    return {
      width,
      height,
      getWidth: () => width,
      getHeight: () => height,
    };
  }

  lngLatToPixel(lnglat: AMapLngLatLike, zoom?: number): AMapPixel {
    const [lng, lat] = toLngLatTuple(lnglat);
    const point = lngLatToWorldPixel(lng, lat, zoom ?? this.zoom);
    return new MockPixel(point.x, point.y);
  }

  pixelToLngLat(pixel: AMapPixel, zoom?: number): AMapLngLat {
    const x = typeof pixel.getX === "function" ? pixel.getX() : pixel.x;
    const y = typeof pixel.getY === "function" ? pixel.getY() : pixel.y;
    const [lng, lat] = worldPixelToLngLat(x, y, zoom ?? this.zoom);
    return new MockLngLat(lng, lat);
  }

  lngLatToContainer(lnglat: AMapLngLatLike): AMapPixel {
    const [lng, lat] = toLngLatTuple(lnglat);
    const pt = this.projectToScreen(lng, lat);
    return new MockPixel(pt.x, pt.y);
  }

  containerToLngLat(pixel: AMapPixel): AMapLngLat {
    const { width, height } = this.getDimensions();
    const sx = typeof pixel.getX === "function" ? pixel.getX() : pixel.x;
    const sy = typeof pixel.getY === "function" ? pixel.getY() : pixel.y;
    const centerPx = lngLatToWorldPixel(this.center.lng, this.center.lat, this.zoom);
    const [lng, lat] = worldPixelToLngLat(
      centerPx.x + (sx - width / 2),
      centerPx.y + (sy - height / 2),
      this.zoom,
    );
    return new MockLngLat(lng, lat);
  }

  setStatus(status: { dragEnable?: boolean; zoomEnable?: boolean }): void {
    if (status.dragEnable !== undefined) {
      this.dragEnable = status.dragEnable;
    }
  }

  isDragEnabled(): boolean {
    return this.dragEnable;
  }

  setPitch(pitch: number): void {
    this.pitch = pitch;
    this.requestRender();
  }
}

export interface MockAmapHandle {
  telemetry: MockAmapTelemetry;
  setFailureConfig: (next: Partial<MockAmapFailureConfig>) => void;
  setGeocoderErrorCode: (code: string | null) => void;
  resetTelemetry: () => void;
}

/**
 * Installs the zero-network window.AMap mock and telemetry collector.
 */
export function installMockAMap(options: InstallMockAmapOptions = {}): MockAmapHandle {
  const telemetry = createEmptyTelemetry();
  const failureConfig: MockAmapFailureConfig = {
    remainingFailures: options.failInitCount ?? 0,
    overLimit: options.overLimit ?? false,
    geocoderErrorCode: options.geocoderErrorCode ?? null,
  };

  const amapNamespace: AMapNamespace = {
    Map: class extends MockMap {
      constructor(container: string | HTMLElement, mapOptions?: AMapMapOptions) {
        super(container, mapOptions, telemetry, failureConfig, Boolean(options.simulateDynamicStyle));
      }
    },
    Pixel: MockPixel,
    LngLat: MockLngLat,
    Marker: MockMarker,
    Circle: MockCircle,
    Polyline: MockPolyline,
    CustomLayer: MockCustomLayer,
    TileLayer: {
      Satellite: class extends MockTileLayer {
        constructor() {
          super("satellite");
        }
      },
      RoadNet: class extends MockTileLayer {
        constructor() {
          super("road_net");
        }
      },
      Traffic: class extends MockTileLayer {
        constructor() {
          super("traffic");
        }
      },
    },
    plugin(plugins: string | string[], callback: () => void): void {
      const list = Array.isArray(plugins) ? plugins : [plugins];
      for (const name of list) {
        if (!telemetry.loadedPlugins.includes(name)) {
          telemetry.loadedPlugins.push(name);
        }
        if (name === "AMap.MarkerCluster") {
          amapNamespace.MarkerCluster = class extends MockMarkerCluster {
            constructor(
              map: AMapMap,
              data: AMapMarkerClusterDataItem[],
              clusterOptions?: AMapMarkerClusterOptions,
            ) {
              super(map, data, clusterOptions, telemetry);
            }
          };
        } else if (name === "AMap.CircleEditor") {
          amapNamespace.CircleEditor = class extends MockCircleEditor {
            constructor(map: AMapMap, target?: AMapCircle, editorOptions?: Record<string, unknown>) {
              super(map, target, editorOptions, telemetry);
            }
          };
        } else if (name === "AMap.Geocoder") {
          amapNamespace.Geocoder = class extends MockGeocoder {
            constructor() {
              super(telemetry, failureConfig);
            }
          };
        } else if (name === "AMap.Driving") {
          amapNamespace.Driving = class {
            search(
              origin: AMapLngLatLike,
              dest: AMapLngLatLike,
              optsOrCb: { waypoints?: AMapLngLatLike[] } | ((status: string, result: unknown) => void),
              maybeCb?: (status: string, result: unknown) => void,
            ): void {
              const isCb = typeof optsOrCb === "function";
              const opts = isCb ? undefined : optsOrCb;
              const cb = isCb ? optsOrCb : maybeCb!;
              const a = toLngLatTuple(origin);
              const b = toLngLatTuple(dest);
              const wps = (opts?.waypoints ?? []).map(toLngLatTuple);
              telemetry.drivingCalls.push({ origin: a, dest: b, waypoints: wps });
              const anchors = [a, ...wps, b];
              const path: Array<[number, number]> = [];
              for (let i = 0; i < anchors.length - 1; i += 1) {
                const p0 = anchors[i]!;
                const p1 = anchors[i + 1]!;
                if (i === 0) {
                  path.push(p0);
                }
                path.push([(p0[0] + p1[0]) / 2, (p0[1] + p1[1]) / 2 + 0.0005]);
                path.push(p1);
              }
              cb("complete", { routes: [{ steps: [{ path }] }] });
            }
          };
        } else if (name === "AMap.Walking") {
          amapNamespace.Walking = class {
            search(
              origin: AMapLngLatLike,
              dest: AMapLngLatLike,
              cb: (status: string, result: unknown) => void,
            ): void {
              const a = toLngLatTuple(origin);
              const b = toLngLatTuple(dest);
              telemetry.walkingCalls.push({ origin: a, dest: b });
              cb("complete", {
                routes: [{ steps: [{ path: [a, [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2 + 0.001], b] }] }],
              });
            }
          };
        } else if (name === "AMap.GraspRoad") {
          amapNamespace.GraspRoad = class {
            driving(
              originPath: Array<{ x: number; y: number }>,
              cb: (err: unknown, result: unknown) => void,
            ): void {
              telemetry.graspRoadCalls += 1;
              cb(null, {
                data: { points: originPath.map((p) => ({ x: p.x, y: p.y + 0.0005 })) },
              });
            }
          };
        } else if (name === "AMap.PlaceSearch") {
          amapNamespace.PlaceSearch = class extends MockPlaceSearch {
            constructor() {
              super(telemetry);
            }
          };
        }
      }
      queueMicrotask(callback);
    },
  };

  window.AMap = amapNamespace;

  const handle: MockAmapHandle = {
    telemetry,
    setFailureConfig(next: Partial<MockAmapFailureConfig>): void {
      if (next.remainingFailures !== undefined) {
        failureConfig.remainingFailures = next.remainingFailures;
      }
      if (next.overLimit !== undefined) {
        failureConfig.overLimit = next.overLimit;
      }
      if (next.geocoderErrorCode !== undefined) {
        failureConfig.geocoderErrorCode = next.geocoderErrorCode;
      }
    },
    setGeocoderErrorCode(code: string | null): void {
      failureConfig.geocoderErrorCode = code;
    },
    resetTelemetry(): void {
      const empty = createEmptyTelemetry();
      Object.assign(telemetry, empty);
    },
  };

  const globalTarget = window as unknown as Record<string, unknown>;
  globalTarget.__AMAP_TELEMETRY__ = telemetry;
  globalTarget.__AMAP_MOCK_CONTROL__ = handle;

  return handle;
}
