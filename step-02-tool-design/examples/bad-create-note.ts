// BAD ON PURPOSE. This is create_note designed badly, to compare with the good
// version in src/index.ts. The real server never imports or registers it, so
// no AI can call it. COMPARISON.md explains what is wrong with it.
import { env } from "cloudflare:workers";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

export function registerBadCreateNote(server: McpServer) {
	server.registerTool(
		"save",
		{ inputSchema: z.object({ data: z.string() }) },
		async ({ data }) => {
			await env.NOTES.put(crypto.randomUUID(), data);
			return { content: [{ type: "text", text: "ok" }] };
		},
	);
}
