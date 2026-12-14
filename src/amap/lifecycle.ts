import type {
  AMapCircleEditor,
  AMapMap,
  AMapMarkerCluster,
  AMapOverlay
} from "../types/amap";

export interface DestroyAmapInstanceParams {
  map: AMapMap | null | undefined;
  lightHost?: HTMLElement | null;
  overlays?: AMapOverlay[];
  cluster?: AMapMarkerCluster | null;
  circleEditor?: AMapCircleEditor | null;
  cleanupListeners?: (() => void) | Array<() => void>;
  removeHost?: boolean;
}

export interface WebGLContextLossHandlersOptions {
  lightHost: HTMLElement;
  onContextLost?: (event: Event) => void;
  onContextRestored?: (event: Event) => void;
}

function runCleanupListeners(cleanupListeners?: (() => void) | Array<() => void>): void {
  if (!cleanupListeners) {
    return;
  }
  const callbacks = Array.isArray(cleanupListeners) ? cleanupListeners : [cleanupListeners];
  for (const fn of callbacks) {
    try {
      fn();
    } catch {
      // Continue listener removal if one listener causes an error.
    }
  }
}

export function releaseCanvasWebGLContext(canvas: HTMLCanvasElement): boolean {
  try {
    const gl =
      (canvas.getContext("webgl2") as WebGL2RenderingContext | null)
      ?? (canvas.getContext("webgl") as WebGLRenderingContext | null)
      ?? (canvas.getContext("experimental-webgl") as WebGLRenderingContext | null);

    if (!gl || typeof gl.getExtension !== "function") {
      return false;
    }

    const loseExt = gl.getExtension("WEBGL_lose_context") as { loseContext?: () => void } | null;
    if (loseExt && typeof loseExt.loseContext === "function") {
      loseExt.loseContext();
      return true;
    }
  } catch {
    // Ignore unsupported canvas contexts in non-WebGL environments.
  }
  return false;
}

/**
 * Releases map overlays, AMap instances, and underlying WebGL contexts.
 */
export function destroyAmapInstance(params: DestroyAmapInstanceParams): void {
  const {
    map,
    lightHost,
    overlays = [],
    cluster,
    circleEditor,
    cleanupListeners,
    removeHost = false
  } = params;

  runCleanupListeners(cleanupListeners);

  try {
    circleEditor?.close();
  } catch {
    // Ignore close errors during component removal.
  }

  try {
    cluster?.setMap(null);
  } catch {
    // Ignore cluster removal errors during component removal.
  }

  if (map && overlays.length > 0) {
    try {
      map.remove(overlays);
    } catch {
      // Ignore overlay removal errors if map is already inactive.
    }
  }

  // Save canvas references before `map.destroy()` removes DOM nodes.
  const canvases = lightHost ? Array.from(lightHost.querySelectorAll("canvas")) : [];

  if (map) {
    try {
      map.clearMap();
    } catch {
      // Ignore clearMap errors during removal.
    }
    try {
      map.destroy();
    } catch {
      // Ignore destroy errors during removal.
    }
  }

  for (const canvas of canvases) {
    releaseCanvasWebGLContext(canvas);
  }

  if (lightHost) {
    lightHost.innerHTML = "";
    if (removeHost) {
      lightHost.remove();
    }
  }
}

/**
 * Prevents default WebGL context loss abandonment and tells the caller.
 */
export function attachWebGLContextLossHandlers(
  options: WebGLContextLossHandlersOptions
): () => void {
  const { lightHost, onContextLost, onContextRestored } = options;
  const handledEvents = new WeakSet<Event>();

  const handleContextLost = (event: Event) => {
    event.preventDefault();
    if (handledEvents.has(event)) {
      return;
    }
    handledEvents.add(event);
    onContextLost?.(event);
  };

  const handleContextRestored = (event: Event) => {
    if (handledEvents.has(event)) {
      return;
    }
    handledEvents.add(event);
    onContextRestored?.(event);
  };

  // Capture phase catches non-bubbling webglcontextlost events from child canvases.
  lightHost.addEventListener("webglcontextlost", handleContextLost, true);
  lightHost.addEventListener("webglcontextrestored", handleContextRestored, true);

  const existingCanvases = Array.from(lightHost.querySelectorAll("canvas"));
  for (const canvas of existingCanvases) {
    canvas.addEventListener("webglcontextlost", handleContextLost);
    canvas.addEventListener("webglcontextrestored", handleContextRestored);
  }

  return () => {
    lightHost.removeEventListener("webglcontextlost", handleContextLost, true);
    lightHost.removeEventListener("webglcontextrestored", handleContextRestored, true);
    for (const canvas of existingCanvases) {
      canvas.removeEventListener("webglcontextlost", handleContextLost);
      canvas.removeEventListener("webglcontextrestored", handleContextRestored);
    }
  };
}
