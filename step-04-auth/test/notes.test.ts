import { createExecutionContext } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { z } from "zod";
import worker from "../src/index.ts";
import { claims, connectNewPerson, setUpTables } from "./sign-in.ts";

// One pretend person signs in, and every request below carries their token.
let accessToken = "";
let notePrefix = "";
beforeAll(async () => {
	await setUpTables();
	accessToken = (await connectNewPerson()).tokens.access_token;
	const { sub, tenant } = claims(accessToken);
	notePrefix = `org:${tenant}:user:${sub}:note:`;
});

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
// target is what the request is about, a tool's name or a resource's address. MCP wants it as a header too.
function mcpRequest(method: string, params: Record<string, unknown>, target?: string) {
	return new Request<unknown, IncomingRequestCfProperties>("https://example.com/mcp", {
		method: "POST",
		headers: {
			Authorization: `Bearer ${accessToken}`,
			"Content-Type": "application/json",
			Accept: "application/json, text/event-stream",
			"MCP-Protocol-Version": "2026-07-28",
			"Mcp-Method": method,
			...(target ? { "Mcp-Name": target } : {}),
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
}

async function sendRequest(method: string, params: Record<string, unknown>, target?: string) {
	const response = await exports.default.fetch(mcpRequest(method, params, target));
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
		list_company_members: readOnly,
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
	await env.NOTES.put(`${notePrefix}${id}`, stored);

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
	await env.NOTES.put(`${notePrefix}${broken}`, "{}", { metadata });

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
	await env.NOTES.put(`${notePrefix}${someId}`, "{}");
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

// The parts of the resource replies these tests look at.
const resourceListSchema = z.object({
	result: z.object({
		ttlMs: z.number(),
		cacheScope: z.string(),
		resources: z.array(
			z.object({
				uri: z.string(),
				name: z.string(),
				title: z.string(),
				description: z.string(),
				mimeType: z.string(),
			}),
		),
	}),
});
const errorSchema = z.object({ error: z.object({ code: z.number(), message: z.string() }) });

const listResources = async () =>
	resourceListSchema.parse(await sendRequest("resources/list", {})).result;
const readResource = (uri: string) => sendRequest("resources/read", { uri }, uri);
const readError = async (uri: string) => errorSchema.parse(await readResource(uri)).error;

it("offers one address pattern for notes", async () => {
	expect(await sendRequest("resources/templates/list", {})).toMatchObject({
		result: {
			resourceTemplates: [
				{
					name: "note",
					uriTemplate: "note://{id}",
					title: "Customer note",
					description: expect.any(String),
					mimeType: "text/plain",
				},
			],
		},
	});
});

it("lists a note as a resource and reads back its exact text", async () => {
	const noteText = "Line one\nLine two: 字 <b>& more</b>";
	const id = await createNote("Karachi Foods", noteText);
	const uri = `note://${id}`;

	const list = await listResources();
	expect(list).toMatchObject({ ttlMs: 0, cacheScope: "private" });
	expect(list.resources).toEqual([
		{
			uri,
			name: `note-${id}`,
			title: "Karachi Foods (call)",
			description: expect.stringContaining("Line one"),
			mimeType: "text/plain",
		},
	]);
	expect(await readResource(uri)).toMatchObject({
		result: {
			contents: [{ uri, mimeType: "text/plain", text: noteText }],
			ttlMs: 0,
			cacheScope: "private",
		},
	});
});

it.each([
	["missing ID", `note://${crypto.randomUUID()}`],
	["malformed ID", "note://123"],
	["address with extra parts", `note://${crypto.randomUUID()}/more`],
])("answers not found for a %s", async (_kind, uri) => {
	expect((await readError(uri)).code).toBe(-32602);
});

it("can't read or list a deleted note as a resource", async () => {
	const id = await createNote("Shop A", "Remove me");
	await callOk("delete_note", { id });
	expect((await readError(`note://${id}`)).code).toBe(-32602);
	expect((await listResources()).resources).toEqual([]);
});

it("lists the healthy notes as resources when another is damaged", async () => {
	const log = vi.spyOn(console, "error").mockImplementation(() => {});
	const healthy = await createNote("Shop A", "Fine");
	const broken = crypto.randomUUID();
	await env.NOTES.put(`${notePrefix}${broken}`, "{private words", { metadata: { customer: 5 } });

	const { resources } = await listResources();
	expect(resources.map((resource) => resource.uri)).toEqual([`note://${healthy}`]);

	const error = await readError(`note://${broken}`);
	expect(error).toMatchObject({ code: -32603, message: expect.stringContaining("damaged") });
	expect(JSON.stringify([error, log.mock.calls])).not.toContain("private");
});

it.each([
	["resources/list", "list", {}],
	["resources/read", "get", { uri: `note://${someId}` }],
] as const)("%s hides the details of a storage failure", async (method, kvCall, params) => {
	const log = vi.spyOn(console, "error").mockImplementation(() => {});
	const problem = new Error("internal detail");
	vi.spyOn(env.NOTES, kvCall).mockRejectedValue(problem);

	const reply = await sendRequest(method, params, "uri" in params ? params.uri : undefined);
	const { error } = errorSchema.parse(reply);
	expect(error).toMatchObject({ code: -32603, message: expect.stringContaining("tried again") });
	expect(JSON.stringify(reply)).not.toContain("internal detail");
	expect(log.mock.calls.flat()).toContain(problem);
});

it("lists at most 100 resources, and the rest still open by address", async () => {
	const ids = await Promise.all(
		Array.from({ length: 101 }, (_, i) => createNote(`Shop ${i}`, `Note ${i}`)),
	);
	const listed = new Set((await listResources()).resources.map((resource) => resource.uri));
	expect(listed.size).toBe(100);

	const left = ids.findIndex((id) => !listed.has(`note://${id}`));
	expect(await readResource(`note://${ids[left]}`)).toMatchObject({
		result: { contents: [{ text: `Note ${left}` }] },
	});
});

// Opens a stream like an app that waits for news, and keeps the name of each message it gets.
async function listenForChanges() {
	const request = mcpRequest("subscriptions/listen", {
		notifications: { resourcesListChanged: true },
	});
	// Calls the Worker directly, because the test tool's exports.default can't pass
	// on a message that another request writes to this stream.
	const response = await worker.fetch(request, env, createExecutionContext());
	if (!response.body) throw new Error("The server opened no stream.");
	const reader = response.body.getReader();
	const decoder = new TextDecoder();
	let received = "";
	const finished = (async () => {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) return;
			received += decoder.decode(value, { stream: true });
		}
	})();
	const methods = () => [...received.matchAll(/"method":"([^"]+)"/g)].map((match) => match[1]);
	// The server confirms first, so nothing sent after this line can be missed.
	await vi.waitFor(() => expect(methods()).toEqual([CONFIRMED]));
	return {
		methods,
		close: async () => {
			await reader.cancel();
			await finished;
		},
	};
}
const CONFIRMED = "notifications/subscriptions/acknowledged";
const LIST_CHANGED = "notifications/resources/list_changed";

it("tells a listening app when a note is created and when one is deleted", async () => {
	const stream = await listenForChanges();
	try {
		const id = await createNote("Shop A", "Hello");
		await vi.waitFor(() => expect(stream.methods()).toEqual([CONFIRMED, LIST_CHANGED]));
		await callOk("delete_note", { id });
		await vi.waitFor(() =>
			expect(stream.methods()).toEqual([CONFIRMED, LIST_CHANGED, LIST_CHANGED]),
		);
	} finally {
		await stream.close();
	}
});

it("stays silent when nothing was created or deleted", async () => {
	vi.spyOn(console, "error").mockImplementation(() => {});
	const stream = await listenForChanges();
	try {
		await callFail("delete_note", { id: crypto.randomUUID() });
		await callFail("create_note", { customer: "", text: "Hello" });
		const put = vi.spyOn(env.NOTES, "put").mockRejectedValue(new Error("internal detail"));
		await callFail("create_note", { customer: "Shop A", text: "Hello" });
		put.mockRestore();
		// Give a wrong message time to arrive before checking that none did.
		await new Promise((resolve) => setTimeout(resolve, 100));
		expect(stream.methods()).toEqual([CONFIRMED]);

		// The stream was working all along: a real change still gets through.
		await createNote("Shop A", "Hello");
		await vi.waitFor(() => expect(stream.methods()).toEqual([CONFIRMED, LIST_CHANGED]));
	} finally {
		await stream.close();
	}
});

const promptReplySchema = z.object({
	result: z.object({
		messages: z.tuple([
			z.object({
				role: z.literal("user"),
				content: z.object({ type: z.literal("text"), text: z.string() }),
			}),
		]),
	}),
});
const getPrompt = (args?: Record<string, string>) =>
	sendRequest("prompts/get", { name: "summarize_notes", arguments: args }, "summarize_notes");
const promptText = async (args?: Record<string, string>) =>
	promptReplySchema.parse(await getPrompt(args)).result.messages[0].content.text;

it("offers one prompt, with a tag that can be left out", async () => {
	expect(await sendRequest("prompts/list", {})).toMatchObject({
		result: {
			prompts: [
				{
					name: "summarize_notes",
					title: "Summarize customer notes",
					description: expect.any(String),
					arguments: [
						{
							name: "tag",
							description: expect.stringContaining("call, meeting, other"),
							required: false,
						},
					],
				},
			],
		},
	});
});

it.each([
	["no arguments", undefined],
	["no tag", {}],
	["a blank tag", { tag: "" }],
])("asks for all notes when the prompt gets %s", async (_kind, args) => {
	const text = await promptText(args);
	expect(text).toContain("all my saved customer notes");
	expect(text).not.toContain("Keep only");
});

it("asks only for notes of the chosen type", async () => {
	const text = await promptText({ tag: "call" });
	expect(text).toContain('Keep only the notes whose type is "call"');
	expect(text).not.toMatch(/meeting|"other"/);
});

it.each([undefined, { tag: "call" }])("says how to find an attached note's customer and type (%o)", async (args) => {
	// An attached note holds only its text, so the AI must look the rest up.
	expect(await promptText(args)).toContain(
		"For an attached note, use get_note with the ID in its address to find its customer and type.",
	);
});

it("refuses a tag that isn't a note type", async () => {
	expect(errorSchema.parse(await getPrompt({ tag: "email" })).error.code).toBe(-32602);
});

it("names only tools that exist in the prompt", async () => {
	const { result } = toolListSchema.parse(await sendRequest("tools/list", {}));
	const named = new Set((await promptText()).match(/\b[a-z]+_notes?\b/g));
	expect([...named].sort()).toEqual(["get_note", "list_notes"]);
	expect(result.tools.map((tool) => tool.name)).toEqual(expect.arrayContaining([...named]));
});
