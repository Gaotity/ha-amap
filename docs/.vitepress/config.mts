import { defineConfig } from "vitepress";

export default defineConfig({
  base: "/ha-amap/",
  sitemap: { hostname: "https://open.gaotity.com/ha-amap/" },
  cleanUrls: true,
  lastUpdated: false,
  markdown: {
    math: true,
  },
  head: [
    ["link", { rel: "icon", type: "image/svg+xml", href: "/ha-amap/logo.svg" }],
  ],
  themeConfig: {
    logo: "/logo.svg",
    socialLinks: [
      { icon: "github", link: "https://github.com/Gaotity/ha-amap" },
    ],
    search: {
      provider: "local",
      options: {
        locales: {
          root: {
            translations: {
              button: {
                buttonText: "搜索文档",
                buttonAriaLabel: "搜索文档",
              },
              modal: {
                noResultsText: "未找到相关内容",
                resetButtonTitle: "清除搜索",
                footer: {
                  selectText: "选择",
                  navigateText: "切换",
                  closeText: "关闭",
                },
              },
            },
          },
        },
      },
    },
  },
  locales: {
    root: {
      label: "简体中文",
      lang: "zh-CN",
      title: "HA AMap",
      description: "Home Assistant 高德地图集成、全屏侧边栏面板与 Lovelace 卡片文档",
      themeConfig: {
        nav: [
          { text: "快速开始", link: "/guide/getting-started" },
          { text: "核心特性", link: "/guide/trajectory-algorithm" },
          { text: "配置参考", link: "/reference/configuration" },
          { text: "故障排查", link: "/guide/troubleshooting" },
        ],
        sidebar: [
          {
            text: "指南",
            items: [
              { text: "快速开始", link: "/guide/getting-started" },
              { text: "安全代理与配额保护", link: "/guide/security-proxy" },
              { text: "轨迹算法与渲染", link: "/guide/trajectory-algorithm" },
              { text: "地点搜索与区域编辑", link: "/guide/zones-and-search" },
              { text: "故障排查", link: "/guide/troubleshooting" },
            ],
          },
          {
            text: "参考",
            items: [
              { text: "配置参考", link: "/reference/configuration" },
            ],
          },
        ],
        outline: { label: "本页目录" },
        docFooter: { prev: "上一页", next: "下一页" },
        darkModeSwitchLabel: "主题",
        lightModeSwitchTitle: "切换到浅色模式",
        darkModeSwitchTitle: "切换到深色模式",
        sidebarMenuLabel: "菜单",
        returnToTopLabel: "返回顶部",
      },
    },
    en: {
      label: "English",
      lang: "en-US",
      link: "/en/",
      title: "HA AMap",
      description: "Documentation for the Home Assistant AMap integration, sidebar map panel, and Lovelace card",
      themeConfig: {
        nav: [
          { text: "Getting Started", link: "/en/guide/getting-started" },
          { text: "Core Features", link: "/en/guide/trajectory-algorithm" },
          { text: "Configuration", link: "/en/reference/configuration" },
          { text: "Troubleshooting", link: "/en/guide/troubleshooting" },
        ],
        sidebar: [
          {
            text: "Guide",
            items: [
              { text: "Getting Started", link: "/en/guide/getting-started" },
              { text: "Security Proxy and Quota Guards", link: "/en/guide/security-proxy" },
              { text: "Trajectory Algorithm and Rendering", link: "/en/guide/trajectory-algorithm" },
              { text: "Place Search and Zone Editing", link: "/en/guide/zones-and-search" },
              { text: "Troubleshooting", link: "/en/guide/troubleshooting" },
            ],
          },
          {
            text: "Reference",
            items: [
              { text: "Configuration", link: "/en/reference/configuration" },
            ],
          },
        ],
        outline: { label: "On this page" },
        docFooter: { prev: "Previous page", next: "Next page" },
        darkModeSwitchLabel: "Theme",
        lightModeSwitchTitle: "Switch to light mode",
        darkModeSwitchTitle: "Switch to dark mode",
        sidebarMenuLabel: "Menu",
        returnToTopLabel: "Return to top",
      },
    },
  },
});
