import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";

// The factory: builds a brand-new MCP server each time it is called.
// The handler calls it once per request, so requests never share a server.
function createServer(): McpServer {
	const server = new McpServer({
		name: "learn-mcp-step-01",
		version: "1.0.0",
	});

	server.registerTool(
		"greet",
		{
			title: "Greet a person",
			// The AI reads this description to decide when to use the tool.
			description:
				"Return a friendly greeting for one person. Use this when the user asks to greet or say hello to someone by name.",
			inputSchema: z.object({
				name: z
					.string()
					.trim()
					.min(1)
					.max(100)
					.describe("The name of the person to greet, for example Sara"),
			}),
			outputSchema: z.object({ greeting: z.string() }),
			// Tells the AI app that this tool only reads and never changes anything.
			annotations: { readOnlyHint: true, openWorldHint: false },
		},
		async ({ name }) => {
			const greeting = `Hello, ${name}! Welcome to Stockroom.`;
			return {
				// Plain text for the chat, and the same answer as data for programs.
				content: [{ type: "text", text: greeting }],
				structuredContent: { greeting },
			};
		},
	);

	server.registerTool(
		"get_time",
		{
			title: "Get the current time",
			description:
				"Return the current date and time in one timezone. Use this when the user asks what time or date it is now, in a place or in general. Returns UTC if no timezone is given.",
			inputSchema: z.object({
				timezone: z
					.string()
					.max(64)
					.optional()
					.describe(
						"An IANA timezone name, for example Asia/Karachi or Europe/London. Leave it out for UTC.",
					),
			}),
			outputSchema: z.object({ timezone: z.string(), time: z.string() }),
			annotations: { readOnlyHint: true, openWorldHint: false },
		},
		async ({ timezone = "UTC" }) => {
			try {
				const time = new Intl.DateTimeFormat("en-GB", {
					dateStyle: "full",
					timeStyle: "long",
					timeZone: timezone,
				}).format(new Date());
				return {
					content: [{ type: "text", text: `${time} (${timezone})` }],
					structuredContent: { timezone, time },
				};
			} catch {
				// An unknown timezone lands here. Say how to fix it, so the AI can retry.
				return {
					isError: true,
					content: [
						{
							type: "text",
							text: `Unknown timezone "${timezone}". Use an IANA name such as Asia/Karachi or Europe/London.`,
						},
					],
				};
			}
		},
	);

	return server;
}

// The handler: created once, when the Worker starts. It holds no request data.
// It answers at /mcp, which is its default path.
const handler = createMcpHandler(createServer);

export default {
	fetch(request, env, ctx) {
		return handler(request, env, ctx);
	},
} satisfies ExportedHandler;
