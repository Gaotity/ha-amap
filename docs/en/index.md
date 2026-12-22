---
layout: home

hero:
  name: HA AMap
  text: Home Assistant AMap Integration and Card
  tagline: Zero PyPI dependencies, server proxy security, four-stage stop analysis, and 60fps Canvas2D playback.
  image:
    src: /logo.svg
    alt: HA AMap Logo
  actions:
    - theme: brand
      text: Getting Started
      link: /en/guide/getting-started
    - theme: alt
      text: Configuration
      link: /en/reference/configuration
    - theme: alt
      text: GitHub
      link: https://github.com/Gaotity/ha-amap

features:
  - icon: 🛡️
    title: Server Security Proxy
    details: The backend injects `jscode` through `/_AMapService`, so browsers never receive `securityJsCode`.
  - icon: 🧭
    title: Local Coordinate Conversion
    details: The card converts `wgs84`, `gcj02`, and `bd09` locally with zero AMap API requests.
  - icon: 📐
    title: Four-Stage Track Analysis
    details: The pipeline removes static noise with chi-square filters, online stop centroids, and road match checks.
  - icon: ✨
    title: 60fps Retina Playback
    details: The track layer uses `AMap.CustomLayer`, four-corner homography, and octave direction arrows.
  - icon: 📍
    title: Place Search and Zones
    details: Users can start `AMap.PlaceSearch`, and administrators can drag zone handles directly on the map.
  - icon: ⚡
    title: Quota and Breaker Guards
    details: Built-in 24-hour LRU caches, daily limits, a plugin allowlist, and an initialization breaker protect quota.
---

## Screenshots

<div class="preview-grid">
  <figure class="preview-card">
    <img src="../images/preview-desktop-dark.png" alt="Desktop dark overview" loading="lazy" />
    <figcaption>Desktop overview (dark theme)</figcaption>
  </figure>
  <figure class="preview-card">
    <img src="../images/preview-mobile-dark.png" alt="Mobile dark overview" loading="lazy" />
    <figcaption>Mobile overview and bottom sheet (dark theme)</figcaption>
  </figure>
  <figure class="preview-card">
    <img src="../images/preview-trajectory-dark.png" alt="History trajectory playback" loading="lazy" />
    <figcaption>History trajectory playback and confidence card (dark theme)</figcaption>
  </figure>
  <figure class="preview-card">
    <img src="../images/preview-zone-editor-dark.png" alt="Zone editor" loading="lazy" />
    <figcaption>Zone editor and drag handles (dark theme)</figcaption>
  </figure>
</div>
