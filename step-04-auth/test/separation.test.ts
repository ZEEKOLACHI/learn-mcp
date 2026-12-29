import { createExecutionContext } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { beforeAll, expect, it, vi } from "vitest";
import worker from "../src/index.ts";
import { claims, connectNewPerson, connectToCompany, ORIGIN, setUpTables } from "./sign-in.ts";

// Two people from two companies.
type Person = Awaited<ReturnType<typeof connect>>;
let ali: Person;
let sara: Person;

type Reply = {
	result: {
		isError?: boolean;
		content: { text: string }[];
		structuredContent: Record<string, unknown>;
		resources: { uri: string }[];
	};
	error?: { message: string };
};

async function connect(scope?: string) {
	const { browser, clientId, tokens } = await connectNewPerson(scope);
	return person(browser, clientId, tokens);
}

function person(
	browser: Awaited<ReturnType<typeof connectNewPerson>>["browser"],
	clientId: string,
	tokens: { access_token: string },
) {
	const token = claims(tokens.access_token) as { sub: string; tenant: string };
	const request = (method: string, params: Record<string, unknown>, target?: string) =>
		new Request<unknown, IncomingRequestCfProperties>(`${ORIGIN}/mcp`, {
			method: "POST",
			headers: {
				Authorization: `Bearer ${tokens.access_token}`,
				"Content-Type": "application/json",
				Accept: "application/json, text/event-stream",
				"MCP-Protocol-Version": "2026-07-28",
				"Mcp-Method": method,
				...(target && { "Mcp-Name": target }),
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
	const send = (method: string, params: Record<string, unknown>, target?: string) =>
		exports.default.fetch(request(method, params, target));
	const read = async (method: string, params: Record<string, unknown>, target?: string) =>
		(await (await send(method, params, target)).json()) as Reply;
	return {
		browser,
		clientId,
		email: browser.email,
		userId: token.sub,
		companyId: token.tenant,
		request,
		send,
		read,
		tool: (name: string, args: Record<string, unknown> = {}) =>
			read("tools/call", { name, arguments: args }, name),
		addNote: async (text: string) => {
			const { result } = await read(
				"tools/call",
				{ name: "create_note", arguments: { customer: "Shop", text } },
				"create_note",
			);
			return String(result.structuredContent.id);
		},
	};
}

const setMember = (person: Person, companyId: string, role: string) =>
	env.AUTH_DB.prepare(`UPDATE member SET organizationId = ?, role = ? WHERE userId = ?`)
		.bind(companyId, role, person.userId)
		.run();

beforeAll(async () => {
	await setUpTables();
	ali = await connect();
	sara = await connect();
});

it("stores each note under its company and its owner", async () => {
	const id = await ali.addNote("Ali's note");
	expect(await env.NOTES.get(`org:${ali.companyId}:user:${ali.userId}:note:${id}`)).toContain("Ali's note");
});

it("lists only your own notes, in the tool and in the resources", async () => {
	const mine = await ali.addNote("Only for Ali");
	const theirs = await sara.addNote("Only for Sara");
	const listed = JSON.stringify(await sara.tool("list_notes", { limit: 50 }));
	expect(listed).toContain(theirs);
	expect(listed).not.toContain(mine);
	const uris = (await sara.read("resources/list", {})).result.resources.map(({ uri }) => uri);
	expect(uris).toContain(`note://${theirs}`);
	expect(uris).not.toContain(`note://${mine}`);
});

it("never opens or deletes another person's note, even with the right ID", async () => {
	const id = await ali.addNote("Ali's secret plan");
	const made = await sara.tool("get_note", { id: crypto.randomUUID() });
	const opened = await sara.tool("get_note", { id });
	expect(opened.result.isError).toBe(true);
	// The answer is the same as for a note that doesn't exist, so it gives nothing away.
	const withoutIds = (reply: Reply) => reply.result.content[0]?.text.replace(/[0-9a-f-]{36}/, "ID");
	expect(withoutIds(opened)).toBe(withoutIds(made));

	const resource = await sara.read("resources/read", { uri: `note://${id}` }, `note://${id}`);
	expect(resource.error).toBeDefined();
	expect(JSON.stringify(resource)).not.toContain("secret plan");

	expect((await sara.tool("delete_note", { id })).result.isError).toBe(true);
	expect(JSON.stringify(await ali.tool("get_note", { id }))).toContain("secret plan");
});

it("ignores a company or user that is sent as a tool input", async () => {
	const id = await ali.addNote("Not reachable");
	const reply = await sara.tool("get_note", {
		id,
		organizationId: ali.companyId,
		userId: ali.userId,
		orgId: ali.companyId,
	});
	expect(JSON.stringify(reply)).not.toContain("Not reachable");
});

it("doesn't let one person's page cursor open another person's notes", async () => {
	const ids = await Promise.all(["one", "two", "three"].map((text) => ali.addNote(text)));
	const { result } = await ali.tool("list_notes", { limit: 1 });
	const cursor = result.structuredContent.nextCursor;
	expect(cursor).toBeTypeOf("string");
	const reply = JSON.stringify(await sara.tool("list_notes", { limit: 50, cursor }));
	for (const id of ids) expect(reply).not.toContain(id);
});

it("drops a wrong key even if the storage returns one", async () => {
	const other = `org:${ali.companyId}:user:${ali.userId}:note:${crypto.randomUUID()}`;
	const metadata = { customer: "Ali's shop", type: "call", createdAt: new Date().toISOString(), preview: "x" };
	const spy = vi.spyOn(env.NOTES, "list").mockResolvedValue({
		keys: [{ name: other, metadata }],
		list_complete: true,
		cacheStatus: null,
	} as never);
	try {
		const reply = await worker.fetch(
			sara.request("tools/call", { name: "list_notes", arguments: {} }, "list_notes"),
			env,
			createExecutionContext(),
		);
		expect(await reply.text()).not.toContain("Ali's shop");
		expect(spy).toHaveBeenCalled();
	} finally {
		spy.mockRestore();
	}
});

it("tells only your own apps that your notes changed", async () => {
	const listen = async (person: Person) => {
		const response = await worker.fetch(
			person.request("subscriptions/listen", { notifications: { resourcesListChanged: true } }),
			env,
			createExecutionContext(),
		);
		const reader = (response.body as ReadableStream<Uint8Array>).getReader();
		let text = "";
		const finished = (async () => {
			for (;;) {
				const { done, value } = await reader.read();
				if (done) return;
				text += new TextDecoder().decode(value);
			}
		})();
		await vi.waitFor(() => expect(text).toContain("acknowledged"));
		return {
			heard: () => text.includes("list_changed"),
			close: async () => {
				await reader.cancel();
				await finished;
			},
		};
	};
	const aliHears = await listen(ali);
	const saraHears = await listen(sara);
	try {
		await ali.addNote("A new note");
		await vi.waitFor(() => expect(aliHears.heard()).toBe(true));
		expect(saraHears.heard()).toBe(false);
		// Sara's stream does work: it hears about her own note.
		await sara.addNote("Another note");
		await vi.waitFor(() => expect(saraHears.heard()).toBe(true));
	} finally {
		await aliHears.close();
		await saraHears.close();
	}
});

it("shows an admin the people in their own company only, page by page", async () => {
	const boss = await connect();
	const worker1 = await connect();
	await setMember(worker1, boss.companyId, "member");
	const { result } = await boss.tool("list_company_members");
	expect(result.structuredContent).toEqual({
		members: [
			{ name: "Test Person", email: boss.email, role: "admin" },
			{ name: "Test Person", email: worker1.email, role: "member" },
		],
	});
	const first = (await boss.tool("list_company_members", { limit: 1 })).result.structuredContent;
	expect(first).toMatchObject({ members: [{ email: boss.email }], nextOffset: 1 });
	const second = (await boss.tool("list_company_members", { limit: 1, offset: 1 })).result.structuredContent;
	expect(second).toEqual({ members: [{ name: "Test Person", email: worker1.email, role: "member" }] });
});

it("refuses a member with a clear 403, and an admin who was demoted, at the next call", async () => {
	const someone = await connect();
	expect((await someone.tool("list_company_members")).result.isError).not.toBe(true);
	await setMember(someone, someone.companyId, "member");
	const { result } = await someone.tool("list_company_members");
	expect(result.isError).toBe(true);
	expect(result.content[0]?.text).toContain("403 Forbidden");
	expect(JSON.stringify(result)).not.toContain(someone.email);
});

it("keeps notes separate inside one company, also from its admin", async () => {
	const boss = await connect();
	const before = await connect();
	await setMember(before, boss.companyId, "member");
	const colleague = person(
		before.browser,
		before.clientId,
		await connectToCompany(before.browser, before.clientId, boss.companyId),
	);
	expect(colleague.companyId).toBe(boss.companyId);

	const bossNote = await boss.addNote("The boss's note");
	const colleagueNote = await colleague.addNote("The colleague's note");
	expect((await colleague.tool("get_note", { id: bossNote })).result.isError).toBe(true);
	expect((await boss.tool("get_note", { id: colleagueNote })).result.isError).toBe(true);
	expect(JSON.stringify(await boss.tool("list_notes"))).not.toContain(colleagueNote);
	expect(JSON.stringify(await colleague.tool("list_notes"))).not.toContain(bossNote);
});

it("needs the user's permission for the list of people", async () => {
	const someone = await connect("notes:read notes:write");
	const response = await someone.send(
		"tools/call",
		{ name: "list_company_members", arguments: {} },
		"list_company_members",
	);
	expect(response.status).toBe(403);
	expect(response.headers.get("WWW-Authenticate")).toContain("members:read");
});
