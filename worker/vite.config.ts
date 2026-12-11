import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite";
import { applyFavicon, applyLandingTheme, applySocialCardTheme, applyWorkerTheme } from "./theme-build.mjs";

export default defineConfig({
	environments: { ssr: { build: { sourcemap: true } } },
	plugins: [
		{
			name: "inbox-theme",
			enforce: "pre",
			transform(_code, id) {
				const next = applyWorkerTheme(id, process.env.WORKER_THEME)
					?? applyLandingTheme(id, process.env.WORKER_LANDING_THEME, process.env.WORKER_BRAND)
					?? applySocialCardTheme(id, process.env.WORKER_SOCIAL_CARD)
					?? applyFavicon(id, process.env.WORKER_FAVICON);
				return next ? { code: next, map: null } : null;
			},
		},
		cloudflare(),
	],
});
