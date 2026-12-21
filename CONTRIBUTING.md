# Contributing

Thank you for your interest in `ha-amap`. Follow these rules when you submit issues or pull requests.

## License and Open-Source Scope

Contributions use the same license as this repository: inbound and outbound contributions are under the
[MIT License](LICENSE).

The MIT License covers only the source code and documentation in this repository. AMap JS API 2.0, map tiles, Web
services, and AMap brand marks belong to AutoNavi / AMap and follow the AMap Open Platform Terms of Service. Users
supply their own `Web端(JS API)` key and security code. All changes must keep `.amap-logo` and `.amap-copyright` in
view and unaltered.

### In Scope and Out of Scope

In scope:

- Bug fixes, accessibility improvements, and layout improvements for the sidebar panel and `ha-amap-card`.
- Proxy safety fixes, test coverage, and documentation improvements.
- Features that obey Home Assistant Core APIs and browser quota limits.

Out of scope:

- Personal coordinates, personal entity IDs, real place names, LAN or Tailnet URLs, or API keys in code, tests, or
  images.
- Unapproved AMap plugins or network calls that bypass `src/amap/plugin-allowlist.ts` or quota limits.
- New PyPI `requirements` in `custom_components/ha_amap/manifest.json` when Home Assistant Core (`aiohttp`,
  `voluptuous`, `yarl`) and the Python standard library can do the work.
- Custom utility code that duplicates approved packages. Follow the library-first policy in [AGENTS.md](AGENTS.md):
  use `es-toolkit`, `nanostores`, `@nanostores/lit`, `ofetch`, `lit`, and `@mdi/js`.

## Development Environment

Install Node.js 24, `pnpm` 10, and Python 3.13. You can also enter the Nix shell with `nix develop`.

```sh
pnpm install --frozen-lockfile
```

## Pull Request Workflow

1. Create a short-lived branch from `main` for one focused change.
2. Rebase your branch on `origin/main` when conflicts occur.
3. Write English commit messages with Conventional Commit prefixes (`feat:`, `fix:`, `chore:`, `docs:`).
4. Sign your commits and make sure that GitHub shows `Verified`.
5. Keep `dist/ha-amap.js` below 110 KiB gzipped (112,640 bytes) with no Node built-ins.
6. If you change frontend files, copy `dist/ha-amap.js` to `custom_components/ha_amap/frontend/ha-amap.js`.
7. Make sure that `cmp -s dist/ha-amap.js custom_components/ha_amap/frontend/ha-amap.js` exits with `0`.
8. Do all local checks before you open or update a pull request.
9. Integration into `main` uses squash or rebase only, with no merge commits.

## Local Checks

Do these commands from the repository root:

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

## Privacy and Map Compliance

- Use synthetic coordinates, synthetic entity IDs, and synthetic zone names in tests, fixtures, and examples.
- Remove secrets, private hostnames, and personal locations from screenshots before you commit them.
- Keep `.amap-logo` and `.amap-copyright` visible and free of overlap in every viewport layout.

For security reports, follow [SECURITY.md](SECURITY.md). For community rules, read
[CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md).
