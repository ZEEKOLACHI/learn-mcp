import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Runs the tests inside the same engine Cloudflare uses in production.
// config: true reads the Worker's settings from cloudflare.config.ts.
export default defineConfig({
	plugins: [cloudflareTest({ config: true })],
});
