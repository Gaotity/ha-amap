const DYNAMIC_STYLE_ID = "AMap_Dynamic_style";
const MIRROR_STYLE_ATTR = "data-ha-amap-dynamic-style";

/**
 * Keeps AMap containers layered above the resize iframe and preserves logo clearance.
 */
export const HOST_GUARD_CSS = `
ha-amap-card .amap-light-host {
  position: relative;
  overflow: hidden;
  touch-action: none;
}
ha-amap-card .amap-light-host.amap-container {
  background-image: none !important;
  background-color: #1e1e1e !important;
}
ha-amap-card[data-theme="light"] .amap-light-host.amap-container {
  background-color: #f5f6f8 !important;
}
ha-amap-card .amap-light-host > iframe,
ha-amap-card .amap-light-host > .amap-container > iframe {
  pointer-events: none !important;
  z-index: -1 !important;
}
ha-amap-card .amap-light-host .amap-maps,
ha-amap-card .amap-light-host .amap-layers,
ha-amap-card .amap-light-host .amap-drags {
  position: absolute;
  left: 0;
  top: 0;
  width: 100%;
  height: 100%;
  overflow: hidden;
}
ha-amap-card .amap-light-host .amap-maps {
  z-index: 0;
  outline: none;
}
ha-amap-card .amap-light-host .amap-overlays {
  position: absolute;
  left: 0;
  top: 0;
  z-index: 110;
}
ha-amap-card .amap-light-host .amap-markers,
ha-amap-card .amap-light-host .amap-marker {
  position: absolute;
  left: 0;
  top: 0;
}
ha-amap-card .amap-light-host .amap-markers {
  z-index: 120;
}
ha-amap-card .amap-light-host .amap-logo,
ha-amap-card .amap-light-host .amap-copyright {
  position: absolute;
  z-index: 160;
  transform: translate(
    var(--amap-left-clear, 0px),
    calc(-1 * var(--amap-bottom-clear, 0px))
  ) !important;
  transition: transform 220ms cubic-bezier(0.2, 0, 0, 1);
  visibility: visible !important;
  pointer-events: auto;
}
ha-amap-card[data-theme="dark"] .amap-light-host .amap-logo {
  background: rgba(255, 255, 255, 0.84);
  padding: 2px 6px;
  border-radius: 6px;
  box-sizing: content-box;
}
ha-amap-card[data-theme="dark"] .amap-light-host .amap-copyright {
  left: 102px;
  color: rgba(229, 231, 235, 0.82);
  text-shadow: 0 1px 2px rgba(0, 0, 0, 0.7);
}
ha-amap-card .amap-light-host .amap-circle-editor-label {
  display: none !important;
}
ha-amap-card .amap-light-host .amap-marker-label {
  border: 0 !important;
  background: transparent !important;
  padding: 0 !important;
  box-shadow: none !important;
}
`.trim();

/**
 * Copies the AMap dynamic style element from document.head into an enclosing ShadowRoot.
 */
export class AmapShadowStyleSync {
  private host: HTMLElement | null = null;
  private mirrorStyle: HTMLStyleElement | null = null;
  private headObserver: MutationObserver | null = null;
  private styleObserver: MutationObserver | null = null;
  private observedSource: HTMLElement | null = null;

  attach(host: HTMLElement): void {
    this.detach();
    if (typeof document === "undefined" || typeof ShadowRoot === "undefined") {
      return;
    }
    if (!(host.getRootNode() instanceof ShadowRoot)) {
      return;
    }
    this.host = host;
    this.ensureMirrorStyle();
    this.syncNow();
    this.observeHead();
  }

  syncNow(): void {
    if (!this.host || typeof document === "undefined") {
      return;
    }
    const source = document.getElementById(DYNAMIC_STYLE_ID);
    if (!source) {
      return;
    }
    const mirror = this.ensureMirrorStyle();
    const cssText = source.textContent ?? "";
    if (mirror.textContent !== cssText) {
      mirror.textContent = cssText;
    }
    if (this.observedSource !== source) {
      this.styleObserver?.disconnect();
      this.styleObserver = null;
      this.observedSource = source;
      if (typeof MutationObserver !== "undefined") {
        this.styleObserver = new MutationObserver(() => {
          this.syncNow();
        });
        this.styleObserver.observe(source, {
          childList: true,
          characterData: true,
          subtree: true,
        });
      }
    }
    if (this.headObserver) {
      this.headObserver.disconnect();
      this.headObserver = null;
    }
  }

  detach(): void {
    this.headObserver?.disconnect();
    this.headObserver = null;
    this.styleObserver?.disconnect();
    this.styleObserver = null;
    this.observedSource = null;
    this.host = null;
    this.mirrorStyle = null;
  }

  private ensureMirrorStyle(): HTMLStyleElement {
    const host = this.host!;
    const existing = host.querySelector(`:scope > style[${MIRROR_STYLE_ATTR}]`);
    if (existing instanceof HTMLStyleElement) {
      this.mirrorStyle = existing;
      return existing;
    }
    const style = document.createElement("style");
    style.setAttribute(MIRROR_STYLE_ATTR, "true");
    host.appendChild(style);
    this.mirrorStyle = style;
    return style;
  }

  private observeHead(): void {
    if (this.observedSource || typeof MutationObserver === "undefined" || !document.head) {
      return;
    }
    this.headObserver = new MutationObserver(() => {
      if (document.getElementById(DYNAMIC_STYLE_ID)) {
        this.syncNow();
      }
    });
    this.headObserver.observe(document.head, { childList: true });
  }
}
