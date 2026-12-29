import { env, exports } from "cloudflare:workers";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { createAuth } from "../src/auth.ts";
import { guard, type Identity } from "../src/guard.ts";
import { claims, connectNewPerson, ORIGIN, setUpTables } from "./sign-in.ts";

beforeAll(setUpTables);
afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

const LIST = { method: "tools/list", params: {} };
const CREATE = {
	method: "tools/call",
	params: { name: "create_note", arguments: { customer: "Shop", text: "Hello" } },
};

function mcpRequest(token?: string, { method, params }: { method: string; params: object } = LIST) {
	return new Request(`${ORIGIN}/mcp`, {
		method: "POST",
		headers: {
			...(token !== undefined && { Authorization: `Bearer ${token}` }),
			"Content-Type": "application/json",
			Accept: "application/json, text/event-stream",
			"MCP-Protocol-Version": "2026-07-28",
			"Mcp-Method": method,
			...("name" in params && { "Mcp-Name": String(params.name) }),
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
const send = (token?: string, message = LIST) => exports.default.fetch(mcpRequest(token, message));

async function expectSignInFirst(response: Response) {
	expect(response.status).toBe(401);
	const challenge = response.headers.get("WWW-Authenticate") ?? "";
	expect(challenge).toContain(
		`resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/mcp"`,
	);
	expect(await response.text()).not.toContain("create_note");
}

it("refuses a request with no token, and says where to sign in", async () => {
	const response = await send();
	expect(response.headers.get("WWW-Authenticate")).toContain('scope="notes:read notes:write members:read"');
	await expectSignInFirst(response);
});

it("refuses made-up tokens", async () => {
	for (const token of ["", "hello", "a.b.c"]) await expectSignInFirst(await send(token));
});

it("refuses a token whose contents were changed", async () => {
	const { tokens } = await connectNewPerson();
	const [header, , signature] = tokens.access_token.split(".");
	const changed = btoa(JSON.stringify({ ...claims(tokens.access_token), tenant: "another-company" }))
		.replaceAll("+", "-")
		.replaceAll("/", "_")
		.replaceAll("=", "");
	await expectSignInFirst(await send(`${header}.${changed}.${signature}`));
});

it("refuses a real token that was made for another address", async () => {
	const { tokens } = await connectNewPerson();
	const serve = vi.fn(async () => new Response("inside"));
	// The same keys and maker, but this guard stands at another door.
	const elsewhere = { ...env, BETTER_AUTH_URL: "https://other.example" };
	const response = await guard(createAuth(env), elsewhere, serve)(mcpRequest(tokens.access_token));
	expect(response.status).toBe(401);
	expect(serve).not.toHaveBeenCalled();
});

it("accepts a token for ten minutes, and refuses it afterwards", async () => {
	const { tokens } = await connectNewPerson();
	expect((await send(tokens.access_token)).status).toBe(200);
	vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 11 * 60 * 1000 });
	await expectSignInFirst(await send(tokens.access_token));
});

it("tells the tools who is calling, with the role as it is now", async () => {
	const { browser, tokens } = await connectNewPerson();
	const userId = await browser.userId();
	const seen: Identity[] = [];
	const call = () =>
		guard(createAuth(env), env, async (_request, identity) => {
			seen.push(identity);
			return new Response("inside");
		})(mcpRequest(tokens.access_token));
	await call();
	await env.AUTH_DB.prepare(`UPDATE member SET role = 'member' WHERE userId = ?`).bind(userId).run();
	await call();
	const organizationId = claims(tokens.access_token).tenant;
	expect(seen).toEqual([
		{ userId, organizationId, role: "admin" },
		{ userId, organizationId, role: "member" },
	]);
});

it("refuses a removed person at the next request, though their token is still good", async () => {
	const { browser, tokens } = await connectNewPerson();
	expect((await send(tokens.access_token)).status).toBe(200);
	await env.AUTH_DB.prepare(`DELETE FROM member WHERE userId = ?`).bind(await browser.userId()).run();
	const response = await send(tokens.access_token);
	expect(response.status).toBe(403);
	expect(await response.text()).toContain("no longer belong");
});

it("keeps the door closed when the membership can't be checked", async () => {
	vi.spyOn(console, "error").mockImplementation(() => {});
	const { tokens } = await connectNewPerson();
	const broken = {
		...env,
		AUTH_DB: {
			prepare: () => {
				throw new Error("database down");
			},
		} as unknown as D1Database,
	};
	const serve = vi.fn(async () => new Response("inside"));
	const response = await guard(createAuth(env), broken, serve)(mcpRequest(tokens.access_token));
	expect(response.status).toBe(503);
	expect(serve).not.toHaveBeenCalled();
});

it("lets an app that may only read list the tools, but not add a note", async () => {
	const { tokens } = await connectNewPerson("notes:read");
	expect((await send(tokens.access_token)).status).toBe(200);
	const response = await send(tokens.access_token, CREATE);
	expect(response.status).toBe(403);
	const challenge = response.headers.get("WWW-Authenticate") ?? "";
	expect(challenge).toContain("insufficient_scope");
	expect(challenge).toContain("notes:write");
	expect((await env.NOTES.list()).keys).toEqual([]);
});

it("also stops a write that is hidden in a group of messages", async () => {
	const { tokens } = await connectNewPerson("notes:read");
	const request = new Request(`${ORIGIN}/mcp`, {
		method: "POST",
		headers: {
			Authorization: `Bearer ${tokens.access_token}`,
			"Content-Type": "application/json",
			Accept: "application/json, text/event-stream",
		},
		body: JSON.stringify([
			{ jsonrpc: "2.0", id: 1, ...LIST },
			{ jsonrpc: "2.0", id: 2, ...CREATE },
		]),
	});
	expect((await exports.default.fetch(request)).status).toBe(403);
	expect((await env.NOTES.list()).keys).toEqual([]);
});

it("refuses an app that wasn't allowed to read notes", async () => {
	const { tokens } = await connectNewPerson("notes:write");
	expect((await send(tokens.access_token)).status).toBe(403);
});

it("answers a browser's first question without a token, and gives it no data", async () => {
	const response = await exports.default.fetch(new Request(`${ORIGIN}/mcp`, { method: "OPTIONS" }));
	expect(response.status).toBe(200);
	expect(await response.text()).toBe("");
});
