import { env, exports } from "cloudflare:workers";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { z } from "zod";

// The parts of a reply these tests look at.
const replySchema = z.object({
	result: z
		.object({
			isError: z.boolean().optional(),
			content: z.array(z.object({ type: z.literal("text"), text: z.string() })),
			structuredContent: z.unknown().optional(),
		})
		.optional(),
	error: z.object({ message: z.string() }).optional(),
});
const pageSchema = z.object({
	notes: z.array(
		z.object({ id: z.string(), customer: z.string(), type: z.string(), preview: z.string() }),
	),
	nextCursor: z.string().optional(),
	unreadableIds: z.array(z.string()).optional(),
});

const toolListSchema = z.object({
	result: z.object({
		tools: z.array(
			z.object({
				name: z.string(),
				annotations: z.record(z.string(), z.boolean()),
				outputSchema: z.object({ type: z.literal("object") }),
			}),
		),
	}),
});

// Sends one real MCP request to our Worker, the way an AI app would.
async function sendRequest(method: string, params: Record<string, unknown>, toolName?: string) {
	const response = await exports.default.fetch("https://example.com/mcp", {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			Accept: "application/json, text/event-stream",
			"MCP-Protocol-Version": "2026-07-28",
			"Mcp-Method": method,
			...(toolName ? { "Mcp-Name": toolName } : {}),
		},
		body: JSON.stringify({
			jsonrpc: "2.0",
			id: 1,
			method,
			params: {
				...params,
				_meta: {
					"io.modelcontextprotocol/protocolVersion": "2026-07-28",
					"io.modelcontextprotocol/clientInfo": { name: "test", version: "1.0.0" },
					"io.modelcontextprotocol/clientCapabilities": {},
				},
			},
		}),
	});
	return response.json();
}

async function callTool(name: string, args: Record<string, unknown>) {
	return replySchema.parse(await sendRequest("tools/call", { name, arguments: args }, name));
}

// For calls that should work: fails the test on any error, else gives both forms of the answer.
async function callOk(name: string, args: Record<string, unknown>) {
	const { result, error } = await callTool(name, args);
	expect(error).toBeUndefined();
	expect(result?.isError).not.toBe(true);
	return { text: result?.content[0]?.text ?? "", data: result?.structuredContent };
}

// For calls that should fail: fails the test unless isError is set, else gives the text.
async function callFail(name: string, args: Record<string, unknown>) {
	const { result, error } = await callTool(name, args);
	expect(error).toBeUndefined();
	expect(result?.isError).toBe(true);
	return result?.content[0]?.text ?? "";
}

async function createNote(customer: string, text: string) {
	const { data } = await callOk("create_note", { customer, text, type: "call" });
	return z.object({ id: z.string() }).parse(data).id;
}

const listPage = async (args: Record<string, unknown> = {}) =>
	pageSchema.parse((await callOk("list_notes", args)).data);

const storedKeys = async () => (await env.NOTES.list()).keys.map((key) => key.name);

// Start every test with empty storage, so tests can't affect each other.
beforeEach(async () => {
	for (const key of await storedKeys()) await env.NOTES.delete(key);
});

// Put the real storage back after a test that made it fail on purpose.
afterEach(() => {
	vi.restoreAllMocks();
});

it("reads back in one request the note created in another", async () => {
	const id = await createNote("  Karachi Foods ", "Wants a price list on Friday");
	const { text, data } = await callOk("get_note", { id });
	expect(text).toContain("Wants a price list on Friday");
	expect(data).toEqual({
		id,
		customer: "Karachi Foods",
		text: "Wants a price list on Friday",
		type: "call",
		createdAt: expect.stringMatching(/^\d{4}-\d\d-\d\dT.*Z$/),
	});
});

it("uses the type other when none is given", async () => {
	const { text, data } = await callOk("create_note", {
		customer: "Karachi Foods",
		text: "Moved office",
	});
	const { id } = z.object({ id: z.string() }).parse(data);
	expect(text).toContain(id);
	expect(data).toEqual({
		id,
		customer: "Karachi Foods",
		type: "other",
		createdAt: expect.any(String),
	});
	const { notes } = await listPage();
	expect(notes).toMatchObject([{ type: "other" }]);
});

it("lists a short preview, not the full text", async () => {
	const id = await createNote("Lahore Traders", "a".repeat(60) + "THE REST");
	const reply = await callOk("list_notes", {});
	expect(JSON.stringify(reply)).not.toContain("THE REST");
	expect(pageSchema.parse(reply.data).notes).toMatchObject([
		{ id, customer: "Lahore Traders", preview: "a".repeat(60) },
	]);
});

it("puts what the AI needs in the text of list_notes too", async () => {
	expect((await callOk("list_notes", {})).text).toBe("There are no notes to show.");

	const ids = [await createNote("Shop A", "Line one\nLine two"), await createNote("Shop B", "Hi")];
	const full = await callOk("list_notes", {});
	for (const id of ids) expect(full.text).toContain(id);
	expect(full.text.split("\n")).toHaveLength(2);

	const first = await callOk("list_notes", { limit: 1 });
	const { nextCursor } = pageSchema.parse(first.data);
	expect(nextCursor).toBeDefined();
	expect(first.text).toContain(`nextCursor: ${nextCursor}`);
});

it("accepts the longest customer and text, even in a script that uses more bytes", async () => {
	const id = await createNote("字".repeat(80), "字".repeat(2000));
	expect((await listPage()).notes).toMatchObject([{ id, preview: "字".repeat(60) }]);
});

it("pages through every note exactly once", async () => {
	const created = [];
	for (let i = 1; i <= 5; i++) created.push(await createNote(`Shop ${i}`, `Note ${i}`));

	const pages: string[][] = [];
	let cursor: string | undefined;
	do {
		const page = await listPage({ limit: 2, cursor });
		pages.push(page.notes.map((note) => note.id));
		cursor = page.nextCursor;
	} while (cursor && pages.length < 10);

	expect(pages.map((ids) => ids.length)).toEqual([2, 2, 1]);
	expect(pages.flat().sort()).toEqual(created.sort());
});

it("deletes one note and leaves the other alone", async () => {
	const gone = await createNote("Shop A", "Remove me");
	const kept = await createNote("Shop B", "Keep me");
	const deleted = await callOk("delete_note", { id: gone });
	expect(deleted.text).toContain("Deleted");
	expect(deleted.data).toEqual({ id: gone });
	expect((await callTool("get_note", { id: gone })).result?.isError).toBe(true);
	expect((await callOk("get_note", { id: kept })).text).toContain("Keep me");
});

it.each(["get_note", "delete_note"])("%s says so when the note is missing", async (tool) => {
	const id = crypto.randomUUID();
	const text = await callFail(tool, { id });
	expect(text).toContain(id);
	expect(text).toContain("list_notes");
});

it.each([
	["empty text", "create_note", { customer: "Shop A", text: "   " }, /text: .*>=1 /],
	["empty customer", "create_note", { customer: "", text: "Hello" }, /customer: .*>=1 /],
	["customer too long", "create_note", { customer: "a".repeat(81), text: "Hello" }, /customer: .*<=80 /],
	["text too long", "create_note", { customer: "Shop A", text: "a".repeat(2001) }, /text: .*<=2000 /],
	["unknown type", "create_note", { customer: "Shop A", text: "Hello", type: "email" }, /type: .*meeting/],
	["limit too low", "list_notes", { limit: 0 }, /limit: .*>=1/],
	["limit too high", "list_notes", { limit: 51 }, /limit: .*<=50/],
	["bad ID", "get_note", { id: "123" }, /id: .*list_notes/],
	["bad ID", "delete_note", { id: "123" }, /id: .*list_notes/],
])("refuses %s in %s, says why and stores nothing", async (_reason, tool, args, reason) => {
	expect(await callFail(tool, args)).toMatch(reason);
	expect(await storedKeys()).toEqual([]);
});

it("labels each tool and describes its output", async () => {
	// toolListSchema also fails the test if any tool has no outputSchema.
	const { result } = toolListSchema.parse(await sendRequest("tools/list", {}));
	const labels = Object.fromEntries(result.tools.map((tool) => [tool.name, tool.annotations]));
	const readOnly = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
	expect(labels).toEqual({
		create_note: {
			readOnlyHint: false,
			destructiveHint: false,
			idempotentHint: false,
			openWorldHint: false,
		},
		list_notes: readOnly,
		get_note: readOnly,
		delete_note: {
			readOnlyHint: false,
			destructiveHint: true,
			idempotentHint: true,
			openWorldHint: false,
		},
	});
});

it("does not claim there are no notes when a made-up cursor gives an empty page", async () => {
	await createNote("Shop A", "Still here");
	const { text } = await callOk("list_notes", { cursor: "made-up" });
	expect(text).toContain("Leaving it out starts from the first page");
	expect(text).not.toContain("There are no notes to show");
});

it.each([
	["text that isn't JSON", "{private words"],
	["JSON that isn't a note", '{"customer":"private words"}'],
])("explains a damaged note (%s), and can still delete it", async (_kind, stored) => {
	const log = vi.spyOn(console, "error").mockImplementation(() => {});
	const id = crypto.randomUUID();
	await env.NOTES.put(`note:${id}`, stored);

	expect(await callFail("get_note", { id })).toMatch(/damaged.*won't help/);
	// The log must not repeat what the note says.
	expect(JSON.stringify(log.mock.calls)).not.toContain("private");
	expect((await callOk("delete_note", { id })).data).toEqual({ id });
});

it.each([
	["missing", undefined],
	["damaged", { customer: 5 }],
])("lists the healthy notes when another note's metadata is %s", async (_kind, metadata) => {
	const healthy = await createNote("Shop A", "Fine");
	const broken = crypto.randomUUID();
	await env.NOTES.put(`note:${broken}`, "{}", { metadata });

	const { text, data } = await callOk("list_notes", {});
	const page = pageSchema.parse(data);
	expect(page.notes.map((note) => note.id)).toEqual([healthy]);
	expect(page.unreadableIds).toEqual([broken]);
	expect(text).toContain(broken);
});

const someId = crypto.randomUUID();
it.each([
	["create_note", "put", { customer: "Shop A", text: "private words" }, /list_notes can show/],
	["list_notes", "list", {}, /tried again/],
	["list_notes", "list", { cursor: "old" }, /cursor may be wrong.*first page.*tried again/],
	["get_note", "get", { id: someId }, /tried again/],
	["delete_note", "get", { id: someId }, /tried again/],
	["delete_note", "delete", { id: someId }, /tried again/],
] as const)("%s explains a storage failure in KV %s", async (tool, kvCall, args, advice) => {
	await env.NOTES.put(`note:${someId}`, "{}");
	const log = vi.spyOn(console, "error").mockImplementation(() => {});
	const problem = new Error("internal detail");
	vi.spyOn(env.NOTES, kvCall).mockRejectedValue(problem);

	const text = await callFail(tool, args);
	expect(text).toMatch(advice);
	expect(text).not.toContain("internal detail");
	// The developer still gets the real error, without the note's text.
	expect(log.mock.calls.flat()).toContain(problem);
	expect(JSON.stringify(log.mock.calls)).not.toContain("private");
});
