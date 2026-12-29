import { applyD1Migrations } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { expect } from "vitest";
import { createAuth } from "../src/auth.ts";

// Shared by the test files: a pretend person with a browser, and a pretend AI app,
// who go through the real sign-in to get a real token.

export const ORIGIN = "https://example.com";
const CALLBACK = "https://app.example/callback";
export const SCOPE = "notes:read notes:write members:read offline_access";
export const PASSWORD = "a made-up password";

/** Sets up the empty tables. Call it once in each test file. */
export async function setUpTables() {
	const { TEST_MIGRATIONS } = env as unknown as {
		TEST_MIGRATIONS: Parameters<typeof applyD1Migrations>[1];
	};
	await applyD1Migrations(env.AUTH_DB, TEST_MIGRATIONS);
}

let people = 0;

// A pretend browser: it remembers cookies and has its own internet address, so the
// limit on password tries counts each pretend person separately.
export class Browser {
	cookies = new Map<string, string>();
	ip = `192.0.2.${++people}`;
	email = `person${people}@example.com`;

	async fetch(address: string, init: RequestInit = {}) {
		const response = await exports.default.fetch(
			new Request(new URL(address, ORIGIN), {
				redirect: "manual",
				...init,
				headers: {
					Origin: ORIGIN,
					"cf-connecting-ip": this.ip,
					Cookie: [...this.cookies].map(([name, value]) => `${name}=${value}`).join("; "),
					...(init.headers as Record<string, string>),
				},
			}),
		);
		for (const cookie of response.headers.getSetCookie()) {
			const [pair = ""] = cookie.split(";");
			const at = pair.indexOf("=");
			this.cookies.set(pair.slice(0, at), pair.slice(at + 1));
		}
		return response;
	}

	post(path: string, body: unknown) {
		return this.fetch(`/api/auth${path}`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(body),
		});
	}

	signUp(oauth_query?: string, name = "Test Person") {
		return this.post("/sign-up/email", { email: this.email, password: PASSWORD, name, oauth_query });
	}

	async userId() {
		const session = await createAuth(env).api.getSession({
			headers: { Cookie: [...this.cookies].map(([n, v]) => `${n}=${v}`).join("; ") },
		});
		return session?.user.id ?? "";
	}
}

const base64url = (bytes: ArrayBuffer) =>
	btoa(String.fromCharCode(...new Uint8Array(bytes)))
		.replaceAll("+", "-")
		.replaceAll("/", "_")
		.replaceAll("=", "");
const VERIFIER = "v".repeat(64);

export async function registerApp(name = "Test app") {
	const response = await new Browser().post("/oauth2/register", {
		client_name: name,
		redirect_uris: [CALLBACK],
		token_endpoint_auth_method: "none",
		grant_types: ["authorization_code", "refresh_token"],
	});
	expect(response.status).toBeLessThan(300);
	return ((await response.json()) as { client_id: string }).client_id;
}

export async function authorizeUrl(clientId: string, changes: Record<string, string> = {}) {
	const challenge = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(VERIFIER));
	return `/api/auth/oauth2/authorize?${new URLSearchParams({
		response_type: "code",
		client_id: clientId,
		redirect_uri: CALLBACK,
		scope: SCOPE,
		state: "test-state",
		resource: `${ORIGIN}/mcp`,
		code_challenge: base64url(challenge),
		code_challenge_method: "S256",
		...changes,
	})}`;
}

export const nextUrl = async (response: Response) => {
	expect(response.status).toBe(200);
	return new URL(((await response.json()) as { url: string }).url, ORIGIN);
};
export const location = (response: Response) => new URL(response.headers.get("Location") ?? "", ORIGIN);

export function askForToken(body: Record<string, string>) {
	return new Browser().fetch("/api/auth/oauth2/token", {
		method: "POST",
		headers: { "Content-Type": "application/x-www-form-urlencoded" },
		body: new URLSearchParams(body).toString(),
	});
}

export type Tokens = { access_token: string; refresh_token: string; expires_in: number };
export const claims = (token: string) =>
	JSON.parse(atob((token.split(".")[1] ?? "").replaceAll("-", "+").replaceAll("_", "/")));

// Goes from the consent page to the finished tokens.
export async function allow(browser: Browser, consent: URL, clientId: string) {
	expect(consent.pathname).toBe("/consent");
	const back = await nextUrl(
		await browser.post("/oauth2/consent", { accept: true, oauth_query: consent.search.slice(1) }),
	);
	expect(back.origin + back.pathname).toBe(CALLBACK);
	expect(back.searchParams.get("state")).toBe("test-state");
	const response = await askForToken({
		grant_type: "authorization_code",
		code: back.searchParams.get("code") ?? "",
		client_id: clientId,
		redirect_uri: CALLBACK,
		code_verifier: VERIFIER,
		resource: `${ORIGIN}/mcp`,
	});
	expect(response.status).toBe(200);
	return (await response.json()) as Tokens;
}

export async function connectNewPerson(scope = SCOPE) {
	const browser = new Browser();
	const clientId = await registerApp();
	const signIn = location(await browser.fetch(await authorizeUrl(clientId, { scope })));
	expect(signIn.pathname).toBe("/sign-in");
	const consent = await nextUrl(await browser.signUp(signIn.search.slice(1)));
	return { browser, clientId, consent, tokens: await allow(browser, consent, clientId) };
}

/** Connects an app again for someone who was moved to another company. */
export async function connectToCompany(browser: Browser, clientId: string, organizationId: string) {
	const choose = location(await browser.fetch(await authorizeUrl(clientId)));
	expect(choose.pathname).toBe("/choose-company");
	expect((await browser.post("/organization/set-active", { organizationId })).status).toBe(200);
	const consent = await nextUrl(
		await browser.post("/oauth2/continue", { postLogin: true, oauth_query: choose.search.slice(1) }),
	);
	return allow(browser, consent, clientId);
}
