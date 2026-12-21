# Repository Guidelines

This repository supplies the `ha_amap` Home Assistant integration, the sidebar map panel, and the `ha-amap-card`
Lovelace card that uses AMap JS API 2.0.

## Architecture and Build Targets

- Backend integration: `custom_components/ha_amap/` implements the config flow, the `/_AMapService` proxy, and the
  `ha_amap/config` WebSocket command.
- Frontend source: `src/` contains TypeScript and Lit Web Components.
- Build output: `pnpm build` compiles `src/index.ts` into one browser ES module at `dist/ha-amap.js`.
- Bundled asset: copy `dist/ha-amap.js` to `custom_components/ha_amap/frontend/ha-amap.js` before you package the
  integration archive.
- Release archive: `bash scripts/package-integration.sh` makes `dist/ha_amap.zip` for HACS releases.
- Linter: `oxlint` uses `.oxlintrc.json` and examines TypeScript source files and tests through `pnpm lint`.

## Library-First Policy

Use a maintained, tree-shakeable ESM package if the Home Assistant runtime lets you use it. Do not write custom
utility code for the same task.

- Use `es-toolkit` for general utilities, debounce and throttle helpers, math helpers, and collection helpers.
- Use `nanostores` and `@nanostores/lit` for reactive state across components. Use `lit` reactive properties for local
  UI state in one component.
- Use `ofetch` for direct HTTP requests and `/_AMapService` REST proxy requests.
- Use `lit` and `@mdi/js` for Web Components and Material Design icons.
- Before you write new general geospatial calculations, examine modular `@turf/*` sub-packages. Use a `@turf/*`
  sub-package when it fits the bundle limit and browser limits.

## Home Assistant Runtime Limits

Follow these approved rules where standard frontend packages do not apply:

- Home Assistant Core APIs: always use the supplied `hass` object (`hass.callWS`, `hass.callService`, `hass.callApi`)
  for states, history, the entity registry, and zone CRUD. This lets Home Assistant control OAuth2 tokens and share
  WebSocket connections.
- Single-file Shadow DOM bundle: Lovelace loads `ha-amap.js` as one ES module inside nested Shadow DOM roots. Add only
  ESM packages for browsers, with no Node built-ins and no global CSS frameworks. Keep `dist/ha-amap.js` below
  110 KiB gzipped (112,640 bytes).
- AMap JS API 2.0 Light-DOM bridge: keep the `.amap-light-host` container in the Light DOM and keep
  `AmapShadowStyleSync`. AMap WebGL puts dynamic `<style>` tags in `document.head`.
- Python backend (`custom_components/ha_amap/`): use packages in Home Assistant Core (`aiohttp` through
  `async_get_clientsession`, `voluptuous`, `yarl`, and the Python standard library). Do not add external PyPI
  `requirements` in `manifest.json` unless Home Assistant and the standard library lack the function.

## Privacy and AMap Terms

- Do not commit personal coordinates, personal entity IDs, real home or work names, LAN or Tailnet URLs, or API keys.
  Use synthetic data in tests and examples.
- Keep `.amap-logo` and `.amap-copyright` in view and without changes, as AMap terms require.

## Local Checks

Do these checks after you change source files or metadata:

```sh
pnpm lint
pnpm typecheck
pnpm test:unit
python3 -m unittest discover -s tests/python -p "test_*.py"
pnpm build
bash scripts/package-integration.sh
pnpm test:e2e
nix flake check
```

If you change frontend source files, copy `dist/ha-amap.js` to `custom_components/ha_amap/frontend/ha-amap.js`. Make
sure that `cmp -s dist/ha-amap.js custom_components/ha_amap/frontend/ha-amap.js` gives exit code 0.

## Related Documents

- [CONTRIBUTING.md](CONTRIBUTING.md) — contribution rules, workflow, and open-source scope.
- [SECURITY.md](SECURITY.md) — supported versions, private vulnerability reports, and security limits.
- [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md) — community behavior standards.
- [SUPPORT.md](SUPPORT.md) — troubleshooting steps and support channels.
- [CHANGELOG.md](CHANGELOG.md) — version history and release policy.
- [LICENSE](LICENSE) — MIT License terms for repository source code.
