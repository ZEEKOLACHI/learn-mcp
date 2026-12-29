import { requireMcpAuth } from "@better-auth/mcp";
import { createInsufficientScopeError } from "better-auth/oauth2";
import { type Auth, type AuthEnv, COMPANY_CLAIM, mcpResource } from "./auth.ts";
import { findMembership } from "./company.ts";

/** Who is calling. Every part of it is checked by the server, never sent as a tool input. */
export type Identity = {
	userId: string;
	organizationId: string;
	/** Read from the database on every request, so a change counts at the next call. */
	role: string;
};

// What the user must have allowed for a tool, besides notes:read, which every
// request needs.
const TOOL_SCOPES = new Map([
	["create_note", "notes:write"],
	["delete_note", "notes:write"],
	["list_company_members", "members:read"],
]);

function neededScopes(body: unknown) {
	const scopes = new Set<string>();
	// Older apps may send several messages together, so look at each one.
	for (const message of [body].flat()) {
		const { method, params } = (message ?? {}) as { method?: unknown; params?: { name?: unknown } };
		const scope = method === "tools/call" && TOOL_SCOPES.get(String(params?.name));
		if (scope) scopes.add(scope);
	}
	return [...scopes];
}

function refuse(status: number, message: string) {
	return Response.json({ jsonrpc: "2.0", id: null, error: { code: -32000, message } }, { status });
}

/** Lets a request through to `serve` only with a valid token, and tells it who is calling. */
export function guard(
	auth: Auth,
	env: AuthEnv,
	serve: (request: Request, identity: Identity, body: unknown) => Promise<Response>,
) {
	// Checks the token's signature, its expiry, who made it and that it was made for
	// this address. Without a good one it answers 401 and says where to sign in.
	return requireMcpAuth(
		auth,
		async (request, claims) => {
			const body: unknown = await request.clone().json().catch(() => undefined);
			// 403 and the missing permission's name, so the app can ask the user for it.
			const allowed = String(claims.scope).split(" ");
			const missing = neededScopes(body).filter((scope) => !allowed.includes(scope));
			if (missing.length > 0) throw createInsufficientScopeError(missing);

			const userId = claims.sub;
			const organizationId = claims[COMPANY_CLAIM];
			if (!userId || typeof organizationId !== "string") {
				return refuse(403, "This sign-in names no person or company. Please connect again.");
			}
			let membership: Awaited<ReturnType<typeof findMembership>>;
			try {
				membership = await findMembership(env.AUTH_DB, userId, organizationId);
			} catch (error) {
				// When we can't check, the door stays closed.
				console.error("guard: the sign-in database failed", error);
				return refuse(503, "Your access could not be checked. Please try again in a moment.");
			}
			if (!membership) return refuse(403, "You no longer belong to this company.");
			// The body that was checked is the body that is used.
			return serve(request, { userId, organizationId, role: membership.role }, body);
		},
		{
			resource: mcpResource(env),
			requiredScopes: ["notes:read"],
			// What an app should ask for at the first sign-in.
			challengeScopes: ["notes:read", "notes:write", "members:read"],
		},
	);
}
