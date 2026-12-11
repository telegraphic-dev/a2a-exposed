import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite";
import { applyLandingTheme, applyWorkerTheme } from "./theme-build.mjs";

export default defineConfig({
	environments: { ssr: { build: { sourcemap: true } } },
	plugins: [
		{
			name: "inbox-theme",
			enforce: "pre",
			transform(_code, id) {
				const next = applyWorkerTheme(id, process.env.WORKER_THEME)
					?? applyLandingTheme(id, process.env.WORKER_LANDING_THEME, process.env.WORKER_BRAND);
				return next ? { code: next, map: null } : null;
			},
		},
		cloudflare(),
	],
});
