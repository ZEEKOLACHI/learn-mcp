import { bindings, defineConfig } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

export default defineConfig({
	worker: {
		// The name becomes part of the public URL.
		name: "learn-mcp-step-03",
		// Which day's version of Cloudflare's runtime rules to use (UTC date).
		compatibilityDate: "2026-12-27",
		entrypoint,
		env: {
			// The code reaches the notes storage as env.NOTES.
			// Tests and local dev use a simulated copy on this computer.
			NOTES: bindings.kv({ id: "ff141e5424ef49edbdd806410c4c15c7" }),
		},
	},
});
