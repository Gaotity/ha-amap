---
layout: home

hero:
  name: HA AMap
  text: Home Assistant 高德地图集成与卡片
  tagline: 零 PyPI 依赖、服务端安全代理、四阶段停驻分析与高帧率 Canvas2D 轨迹回放。
  image:
    src: /logo.svg
    alt: HA AMap Logo
  actions:
    - theme: brand
      text: 快速开始
      link: /guide/getting-started
    - theme: alt
      text: 配置参考
      link: /reference/configuration
    - theme: alt
      text: GitHub
      link: https://github.com/Gaotity/ha-amap

features:
  - icon: 🛡️
    title: 服务端安全代理
    details: 通过 `/_AMapService` 在 Home Assistant 后端注入 `jscode`，浏览器不暴露 `securityJsCode`。
  - icon: 🧭
    title: 本地零配额坐标转换
    details: 在浏览器本地完成 `wgs84`、`gcj02`、`bd09` 互转，不发起任何高德 API 请求。
  - icon: 📐
    title: 四阶段轨迹分析与贴路
    details: 结合异方差卡方滤波、在线停驻质心、回转半径显著性检验与多模式道路拟合，剔除静态漂移。
  - icon: ✨
    title: 60fps Retina 轨迹渲染
    details: 基于 `AMap.CustomLayer`、四角单应性投影与八度方向箭头绘制连续渐变轨迹带。
  - icon: 📍
    title: 地点搜索与区域编辑
    details: 支持用户主动触发的 `AMap.PlaceSearch`，管理员可在地图上拖拽圆心与半径直接维护区域。
  - icon: ⚡
    title: 配额与熔断保护
    details: 内置 24 小时本地 LRU 缓存、每日浏览器上限、插件白名单与地图初始化熔断器。
---

## 界面预览

<div class="preview-grid">
  <figure class="preview-card">
    <img src="./images/preview-desktop-dark.png" alt="桌面端暗色总览" loading="lazy" />
    <figcaption>桌面端总览（暗色主题）</figcaption>
  </figure>
  <figure class="preview-card">
    <img src="./images/preview-mobile-dark.png" alt="移动端暗色总览" loading="lazy" />
    <figcaption>移动端总览与底部抽屉（暗色主题）</figcaption>
  </figure>
  <figure class="preview-card">
    <img src="./images/preview-trajectory-dark.png" alt="历史轨迹回放" loading="lazy" />
    <figcaption>历史轨迹回放与置信度卡片（暗色主题）</figcaption>
  </figure>
  <figure class="preview-card">
    <img src="./images/preview-zone-editor-dark.png" alt="区域编辑器" loading="lazy" />
    <figcaption>区域编辑器与拖拽手柄（暗色主题）</figcaption>
  </figure>
</div>
