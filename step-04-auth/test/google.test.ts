import { env } from "cloudflare:workers";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { hasGoogle } from "../src/auth.ts";
import { listMemberships } from "../src/company.ts";
import { showPage } from "../src/pages.ts";
import { Browser, location, nextUrl, ORIGIN, setUpTables } from "./sign-in.ts";

let publicKey: CryptoKey;
let privateKey: CryptoKey;
beforeAll(async () => {
	await setUpTables();
	({ publicKey, privateKey } = (await crypto.subtle.generateKey(
		{ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
		true,
		["sign", "verify"],
	)) as CryptoKeyPair);
});
afterEach(() => vi.restoreAllMocks());

// Plays Google: it answers with whoever the test says is signed in there. Any other
// address fails, so the tests never reach the internet.
async function pretendGoogle(email: string) {
	const encode = (data: string | ArrayBuffer) =>
		btoa(typeof data === "string" ? data : String.fromCharCode(...new Uint8Array(data)))
			.replaceAll("+", "-")
			.replaceAll("/", "_")
			.replaceAll("=", "");
	const kid = crypto.randomUUID();
	const now = Math.floor(Date.now() / 1000);
	const text = `${encode(JSON.stringify({ alg: "RS256", kid }))}.${encode(
		JSON.stringify({
			iss: "https://accounts.google.com",
			aud: "a-made-up-google-id",
			sub: `google-${email}`,
			email,
			email_verified: true,
			name: "Google Person",
			iat: now,
			exp: now + 600,
		}),
	)}`;
	const signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", privateKey, new TextEncoder().encode(text));
	const jwk = (await crypto.subtle.exportKey("jwk", publicKey)) as JsonWebKey;
	vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
		const address = input instanceof Request ? input.url : String(input);
		if (address.startsWith("https://oauth2.googleapis.com/token")) {
			return Response.json({
				access_token: "made-up",
				token_type: "Bearer",
				expires_in: 600,
				id_token: `${text}.${encode(signature)}`,
			});
		}
		if (address.startsWith("https://www.googleapis.com/oauth2/v3/certs")) {
			return Response.json({ keys: [{ ...jwk, kid, alg: "RS256", use: "sig" }] });
		}
		throw new Error(`The tests don't expect a request to ${address}`);
	});
}

async function signInWithGoogle(browser: Browser) {
	const google = await nextUrl(
		await browser.post("/sign-in/social", {
			provider: "google",
			callbackURL: "/signed-in",
			errorCallbackURL: "/sign-in",
		}),
	);
	const state = google.searchParams.get("state") ?? "";
	const back = location(await browser.fetch(`/api/auth/callback/google?${new URLSearchParams({ code: "x", state })}`));
	return { google, back };
}

it("shows the button only when both values from Google are set", async () => {
	expect(await (await new Browser().fetch("/sign-in")).text()).toContain("Continue with Google");
	const without = { ...env, GOOGLE_CLIENT_SECRET: "" };
	expect(hasGoogle(without)).toBe(false);
	const page = await showPage(new Request(`${ORIGIN}/sign-in`), without);
	expect(await page?.text()).not.toContain("Continue with Google");
});

it("still answers when a sign-in starts right after the page was opened", async () => {
	// This once waited forever (see createAuth in src/pages.ts).
	for (let i = 0; i < 5; i++) {
		const browser = new Browser();
		await browser.fetch("/sign-in");
		const response = await browser.post("/sign-in/social", { provider: "google", callbackURL: "/signed-in" });
		expect(response.status).toBe(200);
	}
});

it("signs a new person in with Google and gives them their own company", async () => {
	const browser = new Browser();
	await pretendGoogle(browser.email);
	const { google, back } = await signInWithGoogle(browser);
	expect(google.origin).toBe("https://accounts.google.com");
	expect(google.searchParams.get("redirect_uri")).toBe(`${ORIGIN}/api/auth/callback/google`);
	expect(google.href).not.toContain("a-made-up-google-secret");
	expect(back.pathname).toBe("/signed-in");
	expect(await listMemberships(env.AUTH_DB, await browser.userId())).toMatchObject([{ role: "admin" }]);
});

it("doesn't let Google open an account that was made with a password", async () => {
	const owner = new Browser();
	await owner.signUp();
	const browser = new Browser();
	await pretendGoogle(owner.email);
	const { back } = await signInWithGoogle(browser);
	expect(back.pathname).toBe("/sign-in");
	expect(back.searchParams.has("error")).toBe(true);
	expect(await browser.userId()).toBe("");
	expect(await (await browser.fetch(back.href)).text()).toContain("use that password");
});
