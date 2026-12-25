import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite";

// cf uses this file to bundle our code the way Cloudflare will run it.
export default defineConfig({
	plugins: [cloudflare()],
});
