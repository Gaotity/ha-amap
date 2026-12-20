import type { AMapNamespace } from "../types/amap";
import {
  loadAllowedPlugins,
  type PluginAllowlistContext,
  validateRequestedPlugins
} from "./plugin-allowlist";

export const SDK_LOAD_TIMEOUT_MS = 15_000;

export interface EnsureAMapLoadedOptions {
  amapKey: string;
  securityJsCode?: string;
  serviceHost?: string;
  plugins?: readonly string[];
  pluginContext?: PluginAllowlistContext;
  timeoutMs?: number;
}

const DEFAULT_PLUGIN_CONTEXT: PluginAllowlistContext = {
  enableGeocoder: false,
  enableZoneEdit: false,
  isAdmin: false
};

let loadingPromise: Promise<AMapNamespace> | null = null;

/**
 * Converts a relative serviceHost path into an absolute origin URL for AMap JS API 2.0.
 */
export function normalizeServiceHost(serviceHost?: string): string {
  const trimmed = (serviceHost ?? "").trim().replace(/\/+$/, "");
  if (!trimmed) {
    return "";
  }
  if (trimmed.startsWith("/") && typeof window !== "undefined") {
    const origin = window.location?.origin ?? "";
    if (origin.startsWith("http://") || origin.startsWith("https://")) {
      return `${origin.replace(/\/+$/, "")}${trimmed}`;
    }
  }
  return trimmed;
}

function writeSecurityGlobals(options: EnsureAMapLoadedOptions): void {
  if (typeof window === "undefined") {
    return;
  }
  window.forceWebGL = true;
  const serviceHost = normalizeServiceHost(options.serviceHost);
  const securityJsCode = options.securityJsCode?.trim() ?? "";
  window._AMapSecurityConfig = serviceHost ? { serviceHost } : { securityJsCode };
}

function loadSdkScript(amapKey: string, timeoutMs: number): Promise<AMapNamespace> {
  if (typeof document === "undefined") {
    return Promise.reject(new Error("Document is missing for AMap SDK script loading"));
  }

  const trimmedKey = amapKey.trim();
  if (!trimmedKey) {
    return Promise.reject(new Error("Missing AMap key"));
  }

  const targetParent = document.head ?? document.documentElement;
  if (!targetParent) {
    return Promise.reject(new Error("Document root is missing for AMap SDK script insertion"));
  }

  return new Promise<AMapNamespace>((resolve, reject) => {
    const script = document.createElement("script");
    script.type = "text/javascript";
    script.async = true;
    script.src = `https://webapi.amap.com/maps?v=2.0&key=${encodeURIComponent(trimmedKey)}`;
    script.setAttribute("data-ha-amap-sdk", "2.0");

    let settled = false;

    const cleanupAndReject = (error: Error) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      script.onload = null;
      script.onerror = null;
      script.remove();
      loadingPromise = null;
      reject(error);
    };

    const timer = setTimeout(() => {
      cleanupAndReject(new Error(`AMap JS API 2.0 load timeout after ${timeoutMs}ms`));
    }, timeoutMs);

    script.onload = () => {
      if (settled) {
        return;
      }
      clearTimeout(timer);
      script.onload = null;
      script.onerror = null;

      if (typeof window !== "undefined" && window.AMap) {
        settled = true;
        resolve(window.AMap);
        return;
      }

      script.remove();
      loadingPromise = null;
      settled = true;
      reject(new Error("AMap namespace is missing after script load"));
    };

    script.onerror = () => {
      cleanupAndReject(new Error("AMap JS API 2.0 script load error"));
    };

    targetParent.appendChild(script);
  });
}

/**
 * Loads the global AMap JS API 2.0 singleton and requested allowlisted plugins.
 */
export async function ensureAMapLoaded(options: EnsureAMapLoadedOptions): Promise<AMapNamespace> {
  const plugins = options.plugins ?? [];
  const pluginContext = options.pluginContext ?? DEFAULT_PLUGIN_CONTEXT;
  const validatedPlugins = validateRequestedPlugins(plugins, pluginContext);

  // Set WebGL and security globals synchronously before any script tag insertion.
  writeSecurityGlobals(options);

  if (typeof window !== "undefined" && window.AMap) {
    if (validatedPlugins.length > 0) {
      await loadAllowedPlugins(window.AMap, validatedPlugins, pluginContext, options.timeoutMs);
    }
    return window.AMap;
  }

  if (loadingPromise === null) {
    loadingPromise = loadSdkScript(options.amapKey, options.timeoutMs ?? SDK_LOAD_TIMEOUT_MS);
  }

  const amap = await loadingPromise;
  if (validatedPlugins.length > 0) {
    await loadAllowedPlugins(amap, validatedPlugins, pluginContext, options.timeoutMs);
  }
  return amap;
}

export function resetAMapLoaderForTests(): void {
  loadingPromise = null;
}
