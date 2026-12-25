import { bindings, defineConfig } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

export default defineConfig({
	worker: {
		// The name becomes part of the public URL.
		name: "learn-mcp-step-02",
		// Which day's version of Cloudflare's runtime rules to use (UTC date).
		compatibilityDate: "2026-12-25",
		entrypoint,
		env: {
			// The code reaches the notes storage as env.NOTES.
			// Tests and local dev use a simulated copy on this computer.
			NOTES: bindings.kv({ id: "af953f0fec564a07bde6442938475dde" }),
		},
	},
});
