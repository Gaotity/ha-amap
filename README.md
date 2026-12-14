# ha-amap-card

`ha-amap-card` is a custom map card for Home Assistant that uses AMap JS API 2.0.

## Scope

This repository contains the frontend source code, tests, and HACS metadata for `custom:ha-amap-card`.

The card renders `person`, `device_tracker`, and `zone` entities on an AMap vector map in panel views and dashboard
grids.

## Planned Functions

- Responsive layout for phone bottom sheets, tablet views, and desktop panels.
- Dark and light map styles from the Home Assistant theme.
- Offline coordinate conversion for `wgs84`, `gcj02`, and `bd09` entities.
- Layer controls for satellite imagery, road networks, and traffic.
- Client-side quota limits and a map circuit breaker.

## Quota Notice

Client-side limits operate for each browser. These limits reset when you clear browser storage. Keep your AMap account
balance at `0.00` RMB without traffic packs or automatic payments to prevent charges.

## Status

This repository is in initial development.
