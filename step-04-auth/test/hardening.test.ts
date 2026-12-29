import { env, exports } from "cloudflare:workers";
import { beforeAll, expect, it } from "vitest";
import { listMemberships } from "../src/company.ts";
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
	registerApp,
	setUpTables,
} from "./sign-in.ts";

beforeAll(setUpTables);

const plain = (path: string, init?: RequestInit) =>
	exports.default.fetch(new Request(`http://example.com${path}`, { redirect: "manual", ...init }));

it("sends every page to its locked address", async () => {
	const response = await plain("/sign-in?a=1");
	expect(response.status).toBe(301);
	expect(response.headers.get("Location")).toBe(`${ORIGIN}/sign-in?a=1`);
	const page = await new Browser().fetch("/sign-in");
	expect(page.headers.get("Strict-Transport-Security")).toContain("max-age=");
});

it("refuses a password or a token sent over an unlocked connection", async () => {
	const { browser, tokens } = await connectNewPerson();
	const signIn = await plain("/api/auth/sign-in/email", {
		method: "POST",
		headers: { "Content-Type": "application/json", Origin: ORIGIN },
		body: JSON.stringify({ email: browser.email, password: "a made-up password" }),
	});
	expect(signIn.status).toBe(403);
	expect(signIn.headers.getSetCookie()).toEqual([]);
	const mcp = await plain("/mcp", {
		method: "POST",
		headers: { Authorization: `Bearer ${tokens.access_token}`, "Content-Type": "application/json" },
		body: "{}",
	});
	expect(mcp.status).toBe(403);
});

it("keeps the company actions we don't use closed, also for an admin", async () => {
	const { browser, tokens } = await connectNewPerson();
	const organizationId = claims(tokens.access_token).tenant;
	const tries: [string, object][] = [
		["/organization/delete", { organizationId }],
		["/organization/create", { name: "Another", slug: "another" }],
		["/organization/invite-member", { organizationId, email: "x@example.com", role: "admin" }],
		["/organization/update-member-role", { organizationId, memberId: "x", role: "member" }],
		["/organization/leave", { organizationId }],
	];
	for (const [path, body] of tries) {
		expect([path, (await browser.post(path, body)).status]).toEqual([path, 404]);
	}
	expect((await browser.fetch("/api/auth/organization/list")).status).toBe(404);
	expect((await browser.fetch("/api/auth/organization/get-full-organization")).status).toBe(404);
	expect(await listMemberships(env.AUTH_DB, await browser.userId())).toHaveLength(1);
});

it("signs out, and lets another account go on with the same app request", async () => {
	const first = new Browser();
	const clientId = await registerApp();
	const signIn = location(await first.fetch(await authorizeUrl(clientId)));
	const consent = await nextUrl(await first.signUp(signIn.search.slice(1)));
	expect(await (await first.fetch(consent.href)).text()).toContain("Sign out");
	const firstId = await first.userId();

	expect((await first.post("/sign-out", {})).status).toBe(200);
	expect(await first.userId()).toBe("");
	expect(location(await first.fetch(consent.href)).pathname).toBe("/sign-in");

	// The same browser, with another person at the keyboard.
	first.email = `second-${first.email}`;
	const next = await nextUrl(await first.signUp(consent.search.slice(1)));
	const tokens = await allow(first, next, clientId);
	expect(claims(tokens.access_token).sub).toBe(await first.userId());
	expect(claims(tokens.access_token).sub).not.toBe(firstId);
});

it("keeps a connected app working after the browser signs out", async () => {
	const { browser, clientId, tokens } = await connectNewPerson();
	await browser.post("/sign-out", {});
	const renewed = await askForToken({
		grant_type: "refresh_token",
		refresh_token: tokens.refresh_token,
		client_id: clientId,
		resource: `${ORIGIN}/mcp`,
	});
	expect(renewed.status).toBe(200);
});
