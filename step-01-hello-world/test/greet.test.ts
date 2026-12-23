import { exports } from "cloudflare:workers";
import { expect, it } from "vitest";

// Sends one real MCP request to our Worker, the way an AI app would.
async function callGreet(name: string) {
	const response = await exports.default.fetch("https://example.com/mcp", {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			Accept: "application/json, text/event-stream",
			"MCP-Protocol-Version": "2026-07-28",
			"Mcp-Method": "tools/call",
			"Mcp-Name": "greet",
		},
		body: JSON.stringify({
			jsonrpc: "2.0",
			// Every request uses the same id on purpose, so only the name differs.
			id: 1,
			method: "tools/call",
			params: {
				name: "greet",
				arguments: { name },
				_meta: {
					"io.modelcontextprotocol/protocolVersion": "2026-07-28",
					"io.modelcontextprotocol/clientInfo": { name: "test", version: "1.0.0" },
					"io.modelcontextprotocol/clientCapabilities": {},
				},
			},
		}),
	});
	expect(response.status).toBe(200);
	return response.json();
}

it("gives each of 20 requests sent at once its own name", async () => {
	const names = Array.from({ length: 20 }, (_, i) => `Person ${i + 1}`);

	// Promise.all sends all 20 without waiting for each one to finish first.
	const replies = await Promise.all(names.map((name) => callGreet(name)));

	replies.forEach((reply, i) => {
		expect(reply).toMatchObject({
			result: {
				structuredContent: {
					greeting: `Hello, ${names[i]}! Welcome to Stockroom.`,
				},
			},
		});
	});
});
