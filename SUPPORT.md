# Support

Use this guide to fix common setup problems and select the correct support channel.

## Common Troubleshooting Checklist

- **Error `10009` (invalid key type)**: Create a key of type `Web端(JS API)` in the AMap console. Server-side Web Service
  keys do not work in the browser SDK.
- **Error `10006` (Referer mismatch)**: Keep the AMap Referer whitelist empty on private LAN or Tailnet networks. Home
  Assistant sends `Referrer-Policy: no-referrer`.
- **Error `10008` (security code mismatch)**: Make sure that `security_js_code` matches `amap_key`. When `use_proxy` is
  `true`, restart Home Assistant after credential changes so `/_AMapService` uses the new values.
- **Error `10003` (daily quota limit)**: AMap stopped requests for the current day. Check the AMap console quota and
  wait for the daily reset. Keep the account balance at `0.00` RMB without automatic billing to prevent fees.
- **Old UI after a HACS update**: Hard-refresh the browser cache or clear site data for your Home Assistant URL so the
  browser loads the new `ha-amap.js` bundle.

## Where to Get Help

- **Questions and ideas**: Use [GitHub Discussions](https://github.com/Gaotity/ha-amap/discussions).
- **Bugs and scoped feature requests**: Open an issue with the matching template in
  [GitHub Issues](https://github.com/Gaotity/ha-amap/issues).
- **Security vulnerabilities**: Do not open a public issue. Follow [SECURITY.md](SECURITY.md) and use
  [Private Vulnerability Reporting](https://github.com/Gaotity/ha-amap/security/advisories/new).

## Privacy Reminder

Remove `amap_key`, `security_js_code`, Home Assistant tokens, LAN or Tailnet URLs, real entity IDs, and personal
coordinates from every log, message, and screenshot before you post publicly.
