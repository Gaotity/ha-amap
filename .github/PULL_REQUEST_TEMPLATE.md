## Summary

Describe what changed and why. Link related issues or pull requests.

## Evidence

- [ ] `pnpm lint` passed with zero warnings and zero errors.
- [ ] `pnpm typecheck` passed.
- [ ] `pnpm test:unit` passed.
- [ ] `python3 -m unittest discover -s tests/python -p "test_*.py"` passed.
- [ ] `pnpm build` succeeded, `dist/ha-amap.js` stayed below 110 KiB gzipped, and `cmp -s` matched
  `custom_components/ha_amap/frontend/ha-amap.js`.
- [ ] `bash scripts/package-integration.sh` succeeded.
- [ ] `pnpm test:e2e` passed.
- [ ] `nix flake check` passed.
- [ ] No secrets, private network URLs, real entity IDs, or personal coordinates appear in the diff, and `.amap-logo`
  and `.amap-copyright` remain visible and unaltered.

## Merge Danger

Describe risks, AMap quota impact, compatibility notes, and how to revert this change.
