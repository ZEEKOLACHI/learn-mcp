import { verifyOAuthQueryParams } from "@better-auth/oauth-provider";
import { type AuthEnv, createAuth, hasGoogle, SCOPES } from "./auth.ts";
import { findMembership, listMemberships } from "./company.ts";

// The web pages a person sees while connecting an AI app: sign in, choose a company
// (only when they have several) and allow the app. Each page sends its answer to
// Better Auth, which replies with the next address to go to.

// Names come from users and from apps, so nothing is put in a page without this.
function escape(text: string) {
	return text.replace(/[&<>"']/g, (character) => `&#${character.charCodeAt(0)};`);
}

// The only script on our pages. It sends a form to Better Auth without leaving the
// page, together with the signed details of the request that the app started.
const SCRIPT = `
const message = document.querySelector("#message");
async function send(path, body) {
	const query = location.search.slice(1);
	const response = await fetch("/api/auth" + path, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(new URLSearchParams(query).has("sig") ? { ...body, oauth_query: query } : body),
	});
	const data = await response.json().catch(() => null);
	if (response.ok) return data ?? {};
	if (response.status === 429) throw new Error("Too many tries. Wait a few seconds, then try again.");
	throw new Error(data?.message || data?.error_description || "That didn't work. Please try again.");
}
async function run(work) {
	const buttons = document.querySelectorAll("button");
	message.textContent = "";
	for (const button of buttons) button.disabled = true;
	try {
		const { url } = await work();
		location.assign(url || "/signed-in");
	} catch (error) {
		message.textContent = error.message;
		for (const button of buttons) button.disabled = false;
	}
}
const fields = (form) => Object.fromEntries(new FormData(form));
const on = (selector, event, work) =>
	document.querySelectorAll(selector).forEach((element) =>
		element.addEventListener(event, (e) => {
			e.preventDefault();
			run(() => work(element));
		}),
	);
on("#sign-in", "submit", (form) => send("/sign-in/email", fields(form)));
on("#sign-up", "submit", (form) => send("/sign-up/email", fields(form)));
on("#google", "click", () =>
	send("/sign-in/social", { provider: "google", callbackURL: "/signed-in", errorCallbackURL: "/sign-in" }),
);
on("[data-company]", "click", async (button) => {
	await send("/organization/set-active", { organizationId: button.dataset.company });
	return send("/oauth2/continue", { postLogin: true });
});
on("#sign-out", "click", async () => {
	await send("/sign-out", {});
	// Keep the app's request, so another account can go on with it.
	return { url: "/sign-in" + (new URLSearchParams(location.search).has("sig") ? location.search : "") };
});
on("[data-accept]", "click", (button) => send("/oauth2/consent", { accept: button.dataset.accept === "yes" }));
`;

const STYLE = `
:root { color-scheme: light dark; font: 16px/1.5 system-ui, sans-serif; }
body { max-width: 26rem; margin: 3rem auto; padding: 0 1rem; }
label { display: block; margin: .75rem 0; }
input { display: block; width: 100%; box-sizing: border-box; font: inherit; padding: .5rem; }
button { font: inherit; padding: .5rem 1rem; margin: .5rem .5rem .5rem 0; }
#message { color: light-dark(#a32d2d, #f09595); min-height: 1.5rem; }
summary { cursor: pointer; margin-top: 1.5rem; }
`;

function page(title: string, body: string, status = 200) {
	const nonce = crypto.randomUUID();
	return new Response(
		`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${title}</title><style nonce="${nonce}">${STYLE}</style></head><body><main><h1>${title}</h1>${body}<p id="message" role="alert"></p></main><script nonce="${nonce}">${SCRIPT}</script></body></html>`,
		{
			status,
			headers: {
				"Content-Type": "text/html; charset=utf-8",
				// Only our own script may run, and no other site may show our pages inside
				// its own (that trick makes people click Allow without knowing it).
				"Content-Security-Policy": `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
				"Cache-Control": "no-store",
				// Tells the browser to use only the locked address (https) from now on.
				"Strict-Transport-Security": "max-age=31536000",
				"Referrer-Policy": "no-referrer",
				"X-Content-Type-Options": "nosniff",
			},
		},
	);
}

const problem = (text: string) => page("Something is not right", `<p>${escape(text)}</p>`, 400);
const SIGN_OUT = `<p><button id="sign-out" type="button">Sign out</button></p>`;
const START_AGAIN = "This link is not valid or is too old. Go back to your AI app and connect again.";

function signInPage(env: AuthEnv, failed: boolean) {
	const account = (id: string, name: string, extra: string, password: string) =>
		`<form id="${id}">${extra}<label>Email <input name="email" type="email" autocomplete="email" required></label><label>Password <input name="password" type="password" ${password} required></label><button>${name}</button></form>`;
	return page(
		"Sign in to your notes",
		`${failed ? "<p>Google sign-in didn't work. If you made your account with a password, use that password.</p>" : ""}
		${account("sign-in", "Sign in", "", `autocomplete="current-password"`)}
		${hasGoogle(env) ? `<button id="google" type="button">Continue with Google</button>` : ""}
		<details><summary>New here? Create an account</summary>
		${account("sign-up", "Create account", `<label>Your name <input name="name" autocomplete="name" maxlength="80" required></label>`, `autocomplete="new-password" minlength="12"`)}
		<p>Use at least 12 characters, and a password you use nowhere else.</p></details>`,
	);
}

// The query was signed when the app's request arrived, so a changed one is refused.
async function verifiedQuery(url: URL, secret: string) {
	const signed = new Set(["sig", "ba_param", ...url.searchParams.getAll("ba_param")]);
	const query = new URLSearchParams([...url.searchParams].filter(([key]) => signed.has(key)));
	return (await verifyOAuthQueryParams(query.toString(), secret)) ? query : null;
}

// An app writes its own name, so the page also shows where the answer will be sent.
function destination(address: string) {
	const url = new URL(address);
	return url.host || address;
}

export async function showPage(request: Request, env: AuthEnv): Promise<Response | null> {
	const url = new URL(request.url);
	if (!["/sign-in", "/choose-company", "/consent", "/signed-in"].includes(url.pathname)) return null;
	if (request.method !== "GET") return new Response("Method not allowed", { status: 405 });
	if (url.pathname === "/sign-in") return signInPage(env, url.searchParams.has("error"));

	// Made only here, after the sign-in page, which doesn't need it. An auth instance
	// starts loading its parts at once. If the answer goes out before that is done,
	// Workers stops the loading halfway, and the next request can wait for it forever.
	const auth = createAuth(env);
	const signedIn = await auth.api.getSession({ headers: request.headers });
	if (!signedIn) return Response.redirect(new URL(`/sign-in${url.search}`, env.BETTER_AUTH_URL).href, 302);
	const { user, session } = signedIn;

	if (url.pathname === "/signed-in") {
		return page(
			"You are signed in",
			`<p>Signed in as ${escape(user.email)}. To use your notes, connect this server in your AI app.</p>${SIGN_OUT}`,
		);
	}

	const query = await verifiedQuery(url, env.BETTER_AUTH_SECRET);
	const clientId = query?.get("client_id");
	const redirectUri = query?.get("redirect_uri");
	if (!query || !clientId || !redirectUri) return problem(START_AGAIN);

	if (url.pathname === "/choose-company") {
		const memberships = await listMemberships(env.AUTH_DB, user.id);
		return page(
			"Choose a company",
			`<p>The app will work only with the company you choose.</p>${memberships
				.map(
					(m) =>
						`<button type="button" data-company="${escape(m.organizationId)}">${escape(m.name)} (${escape(m.role)})</button>`,
				)
				.join("")}`,
		);
	}

	const company = await findMembership(env.AUTH_DB, user.id, session.activeOrganizationId ?? "");
	const client = await auth.api
		.getOAuthClientPublic({ query: { client_id: clientId }, headers: request.headers })
		.catch(() => null);
	if (!company || !client) return problem(START_AGAIN);
	const scopes = (query.get("scope") ?? "").split(" ").filter(Boolean);
	return page(
		"Allow this app?",
		`<p>An app that calls itself <strong>${escape(client.client_name || "an unnamed app")}</strong> wants to use your notes server.</p>
		<ul>${scopes.map((scope) => `<li>${escape(SCOPES[scope] ?? scope)}</li>`).join("")}</ul>
		<p>You: ${escape(user.email)}<br>Company: ${escape(company.name)} (${escape(company.role)})<br>
		Your answer goes to: <strong>${escape(destination(redirectUri))}</strong></p>
		<p>Click Allow only if you started this yourself and you know that address.</p>
		<button type="button" data-accept="yes">Allow</button><button type="button" data-accept="no">Don't allow</button>
		<p>Not you? Sign out and use another account.</p>${SIGN_OUT}`,
	);
}
