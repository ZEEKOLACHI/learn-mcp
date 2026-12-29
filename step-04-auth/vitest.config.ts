import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Runs the tests inside the same engine Cloudflare uses in production.
// config: true reads the Worker's settings from cloudflare.config.ts.
export default defineConfig({
	plugins: [
		cloudflareTest(async () => ({
			config: true,
			miniflare: {
				// Made-up values, so the tests never depend on the private .dev.vars file.
				bindings: {
					BETTER_AUTH_URL: "https://example.com",
					BETTER_AUTH_SECRET: "a-made-up-secret-used-only-by-the-tests",
					GOOGLE_CLIENT_ID: "a-made-up-google-id",
					GOOGLE_CLIENT_SECRET: "a-made-up-google-secret",
					TEST_MIGRATIONS: await readD1Migrations("./migrations"),
				},
			},
		})),
	],
});
