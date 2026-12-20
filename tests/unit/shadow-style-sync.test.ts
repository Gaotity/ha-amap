import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AmapShadowStyleSync, HOST_GUARD_CSS } from "../../src/amap/shadow-style-sync";

async function flushMutations(): Promise<void> {
  await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
}

describe("AmapShadowStyleSync", () => {
  beforeEach(() => {
    document.head.innerHTML = "";
    document.body.innerHTML = "";
  });

  afterEach(() => {
    document.head.innerHTML = "";
    document.body.innerHTML = "";
  });

  it("includes structural iframe and layer guard rules in HOST_GUARD_CSS", () => {
    expect(HOST_GUARD_CSS).toContain("ha-amap-card .amap-light-host > iframe");
    expect(HOST_GUARD_CSS).toContain("pointer-events: none !important");
    expect(HOST_GUARD_CSS).toContain("z-index: -1 !important");
    expect(HOST_GUARD_CSS).toContain("ha-amap-card .amap-light-host .amap-maps");
    expect(HOST_GUARD_CSS).toContain("background-image: none !important");
    expect(HOST_GUARD_CSS).toContain("#1e1e1e !important");
    expect(HOST_GUARD_CSS).toContain("#f5f6f8 !important");
    expect(HOST_GUARD_CSS).toContain("var(--amap-bottom-clear, 0px)");
  });

  it("does not mirror AMap_Dynamic_style when host is mounted in document", () => {
    const style = document.createElement("style");
    style.id = "AMap_Dynamic_style";
    style.textContent = ".amap-maps{position:absolute;}";
    document.head.appendChild(style);

    const host = document.createElement("div");
    document.body.appendChild(host);

    const sync = new AmapShadowStyleSync();
    sync.attach(host);

    expect(host.querySelector("style[data-ha-amap-dynamic-style]")).toBeNull();
    sync.detach();
  });

  it("mirrors AMap_Dynamic_style into an enclosing ShadowRoot and tracks updates", async () => {
    const outer = document.createElement("div");
    document.body.appendChild(outer);
    const shadow = outer.attachShadow({ mode: "open" });

    const host = document.createElement("div");
    shadow.appendChild(host);

    const sync = new AmapShadowStyleSync();
    sync.attach(host);

    const mirror = host.querySelector("style[data-ha-amap-dynamic-style]");
    expect(mirror).not.toBeNull();
    expect(mirror?.textContent).toBe("");

    // Appends AMap_Dynamic_style after attach, matching async script load.
    const source = document.createElement("style");
    source.id = "AMap_Dynamic_style";
    source.textContent = ".amap-maps{z-index:0;}";
    document.head.appendChild(source);
    await flushMutations();

    expect(mirror?.textContent).toBe(".amap-maps{z-index:0;}");

    // Updates style text later when AMap plugins append rules.
    source.textContent += ".amap-marker-cluster{cursor:pointer;}";
    await flushMutations();

    expect(mirror?.textContent).toBe(".amap-maps{z-index:0;}.amap-marker-cluster{cursor:pointer;}");

    sync.detach();
    source.textContent = ".amap-maps{z-index:99;}";
    await flushMutations();

    expect(mirror?.textContent).toBe(".amap-maps{z-index:0;}.amap-marker-cluster{cursor:pointer;}");
  });
});
