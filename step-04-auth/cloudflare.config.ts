import { bindings, defineConfig } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

export default defineConfig(({ mode }) => ({
	worker: {
		// The name becomes part of the public URL.
		name: "learn-mcp-step-04",
		// Which day's version of Cloudflare's runtime rules to use (UTC date).
		compatibilityDate: "2026-12-27",
		entrypoint,
		env: {
			// The code reaches the notes storage as env.NOTES.
			// Tests and local dev use a simulated copy on this computer.
			NOTES: bindings.kv({ id: "bcb9f8acc0a042018bf888e9faf7cbe6" }),
			// The sign-in database (users, companies, sign-ins). The code reaches it as env.AUTH_DB.
			// It holds only sign-in data. The notes stay in NOTES.
			AUTH_DB: bindings.d1({ id: "eedccc35-6304-4228-a186-1171ca03a5bb" }),
			// This server's own address. "development" is npm run dev, on your computer.
			BETTER_AUTH_URL: bindings.text(
				mode === "development"
					? "http://localhost:5173"
					: "https://learn-mcp-step-04.zeekolachi.workers.dev",
			),
			// The sealing key. Only its name is here. The value never goes in this file.
			BETTER_AUTH_SECRET: bindings.secret(),
			// What Google gave us for its sign-in button. The button shows when both are set.
			GOOGLE_CLIENT_ID: bindings.secret(),
			GOOGLE_CLIENT_SECRET: bindings.secret(),
		},
	},
}));
