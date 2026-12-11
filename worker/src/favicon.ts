/**
 * Optional icon for the Worker's HTML pages (the public agent page, /device and the other pages built with
 * `pageShell`). Empty here: pages link no icon and their CSP allows no images, as before.
 * `WORKER_FAVICON` (an SVG file path) replaces this module at `cf build`; see `applyFavicon` in `theme-build.mjs`.
 * With an icon, pages link `/favicon.svg` and their CSP adds `img-src 'self'`.
 */
export const FAVICON_SVG = "";
