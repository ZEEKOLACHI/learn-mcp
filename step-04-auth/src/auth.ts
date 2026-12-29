import { cimd } from "@better-auth/cimd";
import { mcp } from "@better-auth/mcp";
import { type BetterAuthOptions, betterAuth } from "better-auth";
import { APIError, createAuthMiddleware } from "better-auth/api";
import { jwt, organization } from "better-auth/plugins";
import { adminAc, memberAc } from "better-auth/plugins/organization/access";
import { fetchClientMetadataResource, isMetadataDocumentUrlAllowed } from "./client-metadata.ts";
import { ensureCompany, findMembership, listMemberships } from "./company.ts";

export type AuthEnv = {
	AUTH_DB: D1Database;
	/** This server's own public address, without a path. */
	BETTER_AUTH_URL: string;
	/** The sealing key. It protects cookies, sign-in links and the signing keys. */
	BETTER_AUTH_SECRET: string;
	// The Google button appears only when both values are set.
	GOOGLE_CLIENT_ID?: string;
	GOOGLE_CLIENT_SECRET?: string;
};

/** What an app may ask for. The consent page shows these words to the user. */
export const SCOPES: Record<string, string> = {
	"notes:read": "Read your notes",
	"notes:write": "Add and delete your notes",
	"members:read": "See the people in your company, if you are its admin",
	offline_access: "Stay connected, so you don't have to sign in every time",
};

/** The name, inside the token, of the company the user chose. */
export const COMPANY_CLAIM = "tenant";

/** The address a token is made for. A token made for another address is refused. */
export const mcpResource = (env: Pick<AuthEnv, "BETTER_AUTH_URL">) => `${env.BETTER_AUTH_URL}/mcp`;

export const hasGoogle = (env: AuthEnv) => Boolean(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET);

function activeCompany(session: Record<string, unknown>) {
	const id = session.activeOrganizationId;
	return typeof id === "string" ? id : undefined;
}

// Built once per request, because on Workers a database connection made in one
// request can't be used by another. `database` is separate only so that the tool
// that writes the migrations can pass its own (see tools/auth.cli.ts).
export function createAuth(env: AuthEnv, database: BetterAuthOptions["database"] = env.AUTH_DB) {
	const db = env.AUTH_DB;
	return betterAuth({
		database,
		baseURL: env.BETTER_AUTH_URL,
		secret: env.BETTER_AUTH_SECRET,
		telemetry: { enabled: false },
		// This route hands out a different kind of token, signed with the same key.
		disabledPaths: ["/token"],
		emailAndPassword: { enabled: true, minPasswordLength: 12 },
		...(hasGoogle(env) && {
			socialProviders: {
				google: {
					clientId: env.GOOGLE_CLIENT_ID as string,
					clientSecret: env.GOOGLE_CLIENT_SECRET as string,
				},
			},
		}),
		// We don't check that an email address is real. So someone could sign up with
		// your address first, and joining accounts by address would let them into yours.
		account: { accountLinking: { enabled: false } },
		// Slows down password guessing. Counted in the database, because a Worker's
		// memory is not shared. Cloudflare sets this header, so a caller can't fake it.
		rateLimit: { enabled: true, storage: "database" },
		advanced: { ipAddress: { ipAddressHeaders: ["cf-connecting-ip"] } },
		hooks: {
			// The organization plugin brings about 30 actions, such as deleting a company.
			// Our pages use one of them, so the others stay closed until a step needs them.
			before: createAuthMiddleware(async ({ path }) => {
				if (path.startsWith("/organization/") && path !== "/organization/set-active") {
					throw new APIError("NOT_FOUND");
				}
			}),
		},
		databaseHooks: {
			session: {
				create: {
					// Every sign-in starts in a company, and the first one creates it.
					before: async (session) => ({
						data: { ...session, activeOrganizationId: await ensureCompany(db, session.userId) },
					}),
				},
			},
		},
		plugins: [
			organization({
				roles: { admin: adminAc, member: memberAc },
				creatorRole: "admin",
				// Without checked email addresses, anyone could sign up with an invited
				// person's address and take their place.
				requireEmailVerificationOnInvitation: true,
			}),
			// Makes the keys that sign tokens, and publishes the public half.
			jwt({ disableSettingJwtHeader: true }),
			// The OAuth server itself: it sends people to sign in, asks for consent and
			// gives out tokens that work only at our /mcp address.
			mcp({
				resource: mcpResource(env),
				loginPage: "/sign-in",
				consentPage: "/consent",
				scopes: Object.keys(SCOPES),
				// No machine-only sign-in: there is always a person behind a token.
				grantTypes: ["authorization_code", "refresh_token"],
				accessTokenExpiresIn: 10 * 60,
				postLogin: {
					page: "/choose-company",
					shouldRedirect: async ({ user, session, isContinuation }) => {
						const memberships = await listMemberships(db, user.id);
						const active = activeCompany(session);
						if (!memberships.some((m) => m.organizationId === active)) return true;
						return memberships.length > 1 && !isContinuation;
					},
					// The company is remembered together with the user's "Allow".
					consentReferenceId: async ({ user, session }) => {
						const active = activeCompany(session);
						if (!active || !(await findMembership(db, user.id, active))) {
							throw new APIError("FORBIDDEN", { message: "Choose a company you belong to." });
						}
						return active;
					},
				},
				// Runs for every new token, also when an app renews one. So a person who was
				// removed from the company gets no new token.
				customAccessTokenClaims: async ({ user, referenceId }) => {
					if (!user || !referenceId || !(await findMembership(db, user.id, referenceId))) {
						throw new APIError("BAD_REQUEST", {
							error: "invalid_grant",
							error_description: "This person no longer belongs to the company.",
						});
					}
					return { [COMPANY_CLAIM]: referenceId };
				},
				// The older way for an app to introduce itself, kept as a fallback for apps
				// that can't use a metadata document. Anyone can register, but an app still
				// gets nothing until a person signs in and clicks Allow.
				allowDynamicClientRegistration: true,
				allowUnauthenticatedClientRegistration: true,
				clientRegistrationDefaultApplicationType: "infer",
				// Nobody manages apps or addresses through the website.
				clientPrivileges: async () => false,
				resourcePrivileges: async () => false,
			}),
			// The preferred way for an app to introduce itself.
			cimd({
				metadataProfile: "mcp-2026-07-28",
				fetchClientMetadataResource,
				isMetadataDocumentUrlAllowed,
			}),
		],
	});
}

export type Auth = ReturnType<typeof createAuth>;
