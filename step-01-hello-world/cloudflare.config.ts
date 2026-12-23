import { defineConfig } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

export default defineConfig({
	worker: {
		// The name becomes part of the public URL.
		name: "learn-mcp-step-01",
		// Which day's version of Cloudflare's runtime rules to use (UTC date).
		compatibilityDate: "2026-12-23",
		entrypoint,
	},
});
