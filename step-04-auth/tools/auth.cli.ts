import { DatabaseSync } from "node:sqlite";
import { createAuth } from "../src/auth.ts";

// Used only by Better Auth's command-line tool, to write the migration (the SQL that
// sets up the tables). The tool can't open a D1 database, so it gets an empty one in
// memory. Nothing here runs on the server, and the secret below is a made-up value.
const database = new DatabaseSync(":memory:");

export const auth = createAuth(
	{
		// Never used while writing the migration.
		AUTH_DB: undefined as unknown as D1Database,
		BETTER_AUTH_URL: "https://example.com",
		BETTER_AUTH_SECRET: "only-for-generating-the-tables-not-a-real-secret",
	},
	database,
);
