import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite";

// cf uses this file to bundle our code the way Cloudflare will run it.
export default defineConfig({
	plugins: [cloudflare()],
	// The sign-in address names this port, so stop with an error if it is taken.
	server: { port: 5173, strictPort: true },
});
