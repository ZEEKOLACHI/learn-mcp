import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { fetchClientMetadataResource, isMetadataDocumentUrlAllowed } from "../src/client-metadata.ts";
import { ensureCompany, listMemberships } from "../src/company.ts";
import {
	allow,
	askForToken,
	authorizeUrl,
	Browser,
	claims,
	connectNewPerson,
	location,
	nextUrl,
	ORIGIN,
	PASSWORD,
	registerApp,
	SCOPE,
	setUpTables,
	type Tokens,
} from "./sign-in.ts";

beforeAll(setUpTables);

describe("finding the sign-in server", () => {
	it("publishes where to sign in and what an app may ask for", async () => {
		const resource = await new Browser().fetch("/.well-known/oauth-protected-resource/mcp");
		expect(await resource.json()).toMatchObject({
			resource: `${ORIGIN}/mcp`,
			authorization_servers: [`${ORIGIN}/api/auth`],
			scopes_supported: expect.arrayContaining(["notes:read", "notes:write"]),
		});
		const server = await new Browser().fetch("/.well-known/oauth-authorization-server/api/auth");
		expect(await server.json()).toMatchObject({
			issuer: `${ORIGIN}/api/auth`,
			client_id_metadata_document_supported: true,
			code_challenge_methods_supported: ["S256"],
			registration_endpoint: `${ORIGIN}/api/auth/oauth2/register`,
		});
	});

	it("publishes only the public half of the signing keys", async () => {
		await connectNewPerson();
		const { keys } = (await (await new Browser().fetch("/api/auth/jwks")).json()) as { keys: object[] };
		expect(keys.length).toBeGreaterThan(0);
		for (const key of keys) expect(key).not.toHaveProperty("d");
	});
});

describe("signing in", () => {
	it("gives a new person a company of their own, as its admin, and a token for it", async () => {
		const { browser, tokens } = await connectNewPerson();
		const userId = await browser.userId();
		const memberships = await listMemberships(env.AUTH_DB, userId);
		expect(memberships).toMatchObject([{ role: "admin", name: "Test Person (personal company)" }]);
		const token = claims(tokens.access_token);
		expect(token).toMatchObject({
			sub: userId,
			iss: `${ORIGIN}/api/auth`,
			tenant: memberships[0]?.organizationId,
			scope: SCOPE,
		});
		expect([token.aud].flat()).toContain(`${ORIGIN}/mcp`);
		expect(token.exp - token.iat).toBe(600);
	});

	it("keeps the same company at the next sign-in", async () => {
		const browser = new Browser();
		await browser.signUp();
		const before = await listMemberships(env.AUTH_DB, await browser.userId());
		browser.cookies.clear();
		expect((await browser.post("/sign-in/email", { email: browser.email, password: PASSWORD })).status).toBe(200);
		expect(await listMemberships(env.AUTH_DB, await browser.userId())).toEqual(before);
		expect(before).toHaveLength(1);
	});

	it("makes one company when two sign-ins happen at the same moment", async () => {
		const now = new Date().toISOString();
		await env.AUTH_DB.prepare(
			`INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES ('race', 'Race', 'race@example.com', 0, ?, ?)`,
		)
			.bind(now, now)
			.run();
		const ids = await Promise.all([1, 2, 3].map(() => ensureCompany(env.AUTH_DB, "race")));
		expect(new Set(ids).size).toBe(1);
		expect(await listMemberships(env.AUTH_DB, "race")).toHaveLength(1);
	});

	it("never puts a removed person back into the company they lost", async () => {
		const browser = new Browser();
		await browser.signUp();
		const userId = await browser.userId();
		const lost = await ensureCompany(env.AUTH_DB, userId);
		await env.AUTH_DB.prepare(`DELETE FROM member WHERE userId = ?`).bind(userId).run();
		expect(await ensureCompany(env.AUTH_DB, userId)).not.toBe(lost);
	});

	it("refuses a wrong password, and stores no readable password", async () => {
		const browser = new Browser();
		await browser.signUp();
		const wrong = await browser.post("/sign-in/email", { email: browser.email, password: "not the password" });
		expect(wrong.status).toBe(401);
		const { results } = await env.AUTH_DB.prepare(`SELECT password FROM account`).all<{ password: string }>();
		for (const { password } of results) expect(password).not.toContain(PASSWORD);
	});

	it("slows down password guessing", async () => {
		const browser = new Browser();
		const statuses = [];
		for (let i = 0; i < 5; i++) {
			statuses.push((await browser.post("/sign-in/email", { email: browser.email, password: "x" })).status);
		}
		expect(statuses).toContain(429);
	});

	it("refuses a short password", async () => {
		const browser = new Browser();
		const response = await browser.post("/sign-up/email", { email: browser.email, name: "A", password: "short" });
		expect(response.status).toBe(400);
	});
});

describe("allowing an app", () => {
	it("shows who is asking and where the answer goes, with names made harmless", async () => {
		const browser = new Browser();
		const clientId = await registerApp("<script>alert(1)</script>");
		const signIn = location(await browser.fetch(await authorizeUrl(clientId)));
		const consent = await nextUrl(await browser.signUp(signIn.search.slice(1), "<img src=x>"));
		const response = await browser.fetch(consent.href);
		const html = await response.text();
		expect(html).toContain("app.example");
		expect(html).toContain(browser.email);
		expect(html).toContain("Read your notes");
		expect(html).not.toContain("<script>alert");
		expect(html).not.toContain("<img");
		expect(response.headers.get("Content-Security-Policy")).toContain("frame-ancestors 'none'");
	});

	it("refuses a consent link that was changed", async () => {
		const browser = new Browser();
		const signIn = location(await browser.fetch(await authorizeUrl(await registerApp())));
		const consent = await nextUrl(await browser.signUp(signIn.search.slice(1)));
		consent.searchParams.set("scope", "notes:read");
		expect((await browser.fetch(consent.href)).status).toBe(400);
		const answer = await browser.post("/oauth2/consent", { accept: true, oauth_query: consent.search.slice(1) });
		expect(answer.status).toBeGreaterThanOrEqual(400);
	});

	it("gives the app nothing when the person says no", async () => {
		const browser = new Browser();
		const signIn = location(await browser.fetch(await authorizeUrl(await registerApp())));
		const consent = await nextUrl(await browser.signUp(signIn.search.slice(1)));
		const back = await nextUrl(
			await browser.post("/oauth2/consent", { accept: false, oauth_query: consent.search.slice(1) }),
		);
		expect(back.searchParams.get("error")).toBe("access_denied");
		expect(back.searchParams.has("code")).toBe(false);
	});

	it("never sends the answer to an address the app didn't register", async () => {
		const response = await new Browser().fetch(
			await authorizeUrl(await registerApp(), { redirect_uri: "https://evil.example/callback" }),
		);
		expect(response.headers.get("Location") ?? "").not.toMatch(/^https:\/\/evil\.example/);
	});

	it("lets a person with two companies choose, and puts the choice in the token", async () => {
		const browser = new Browser();
		await browser.signUp();
		const second = crypto.randomUUID();
		const now = new Date().toISOString();
		await env.AUTH_DB.batch([
			env.AUTH_DB.prepare(
				`INSERT INTO organization (id, name, slug, createdAt) VALUES (?1, 'Second company', ?1, ?2)`,
			).bind(second, now),
			env.AUTH_DB.prepare(
				`INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?1, ?1, ?2, 'admin', ?3)`,
			).bind(second, await browser.userId(), now),
		]);
		const memberships = await listMemberships(env.AUTH_DB, await browser.userId());
		expect(memberships.map((m) => m.role)).toEqual(["admin", "admin"]);

		const clientId = await registerApp();
		const choose = location(await browser.fetch(await authorizeUrl(clientId)));
		expect(choose.pathname).toBe("/choose-company");
		expect(await (await browser.fetch(choose.href)).text()).toContain("Second company");
		await browser.post("/organization/set-active", { organizationId: second });
		const consent = await nextUrl(
			await browser.post("/oauth2/continue", { postLogin: true, oauth_query: choose.search.slice(1) }),
		);
		const tokens = await allow(browser, consent, clientId);
		expect(claims(tokens.access_token).tenant).toBe(second);
	});

	it("doesn't let anyone choose a company they don't belong to", async () => {
		const owner = new Browser();
		await owner.signUp();
		const [theirs] = await listMemberships(env.AUTH_DB, await owner.userId());
		const stranger = new Browser();
		await stranger.signUp();
		const response = await stranger.post("/organization/set-active", { organizationId: theirs?.organizationId });
		expect(response.status).toBeGreaterThanOrEqual(400);
	});
});

describe("renewing a token", () => {
	it("works while the person belongs to the company, and stops when they are removed", async () => {
		const { browser, clientId, tokens } = await connectNewPerson();
		const renew = (refresh_token: string) =>
			askForToken({ grant_type: "refresh_token", refresh_token, client_id: clientId, resource: `${ORIGIN}/mcp` });
		const renewed = await renew(tokens.refresh_token);
		expect(renewed.status).toBe(200);
		const { refresh_token, access_token } = (await renewed.json()) as Tokens;
		expect(claims(access_token).tenant).toBe(claims(tokens.access_token).tenant);

		await env.AUTH_DB.prepare(`DELETE FROM member WHERE userId = ?`).bind(await browser.userId()).run();
		const refused = await renew(refresh_token);
		expect(refused.status).toBe(400);
		expect(await refused.text()).toContain("invalid_grant");
	});
});

describe("an app that introduces itself with a web address", () => {
	it("takes addresses only from the makers we listed", () => {
		expect(isMetadataDocumentUrlAllowed("https://claude.ai/oauth/mcp-oauth-client-metadata")).toBe(true);
		expect(isMetadataDocumentUrlAllowed("https://chatgpt.com/oauth/client.json")).toBe(true);
		for (const address of [
			"http://claude.ai/x",
			"https://claude.ai.evil.example/x",
			"https://claude.ai:8443/x",
			"https://127.0.0.1/x",
			"not an address",
		]) {
			expect(isMetadataDocumentUrlAllowed(address)).toBe(false);
		}
	});

	it.each([301, 302, 303, 307, 308])("refuses a redirect (%i)", async (status) => {
		const spy = vi
			.spyOn(globalThis, "fetch")
			.mockResolvedValue(new Response(null, { status, headers: { Location: "https://evil.example/" } }));
		try {
			await expect(fetchClientMetadataResource("https://claude.ai/x", {})).rejects.toThrow("redirect");
		} finally {
			spy.mockRestore();
		}
	});

	it("lets 304 Not Modified through, because it is not a redirect", async () => {
		const spy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 304 }));
		try {
			expect((await fetchClientMetadataResource("https://claude.ai/x", {})).status).toBe(304);
		} finally {
			spy.mockRestore();
		}
	});

	it("starts a sign-in for Claude from Claude's own document", async () => {
		const clientId = "https://claude.ai/oauth/mcp-oauth-client-metadata";
		const callback = "https://claude.ai/api/mcp/auth_callback";
		const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
			Response.json({
				client_id: clientId,
				client_name: "Claude",
				client_uri: "https://claude.ai",
				redirect_uris: [callback],
				grant_types: ["authorization_code", "refresh_token", "urn:ietf:params:oauth:grant-type:jwt-bearer"],
				response_types: ["code"],
				token_endpoint_auth_method: "none",
			}),
		);
		try {
			const response = await new Browser().fetch(await authorizeUrl(clientId, { redirect_uri: callback }));
			expect(location(response).pathname).toBe("/sign-in");
			expect(spy).toHaveBeenCalledOnce();
		} finally {
			spy.mockRestore();
		}
	});
});
