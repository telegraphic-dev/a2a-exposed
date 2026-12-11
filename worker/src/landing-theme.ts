/**
 * Optional look for the public agent page (`GET /`).
 * `LANDING_STYLE` is CSS appended after the page's built-in style, so a theme can override its custom properties
 * and rules. `BRAND` replaces the `a2a.exposed_` mark in the page header. Both are empty here.
 * `WORKER_LANDING_THEME` (a CSS file path) and `WORKER_BRAND` (plain text) replace this module at `cf build`.
 * See `theme-build.mjs`.
 */
export const LANDING_STYLE = "";
export const BRAND = "";
