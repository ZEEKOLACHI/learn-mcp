import { env } from "cloudflare:workers";
import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";

const PREVIEW_LENGTH = 60;

// One description of a note. It gives us the TypeScript type, the rules for
// new notes, and the check on what comes back from storage.
const noteSchema = z.object({
	id: z
		.uuid("This is not a full note ID. list_notes shows the ID of each note.")
		.describe("The note's ID, as returned by create_note or list_notes"),
	// 80 characters also keeps the KV metadata below its 1024-byte limit.
	customer: z
		.string()
		.trim()
		.min(1)
		.max(80)
		.describe("The customer the note is about, for example Karachi Foods"),
	text: z
		.string()
		.trim()
		.min(1)
		.max(2000)
		.describe("What happened or what to remember, for example: Wants a price list on Friday"),
	type: z
		.enum(["call", "meeting", "other"])
		.describe("What the note records: a phone call, a meeting, or anything else"),
	createdAt: z.iso.datetime().describe("When the note was saved, in UTC"),
});
type Note = z.infer<typeof noteSchema>;

// The short version of a note, kept beside it as KV metadata.
const noteSummarySchema = noteSchema
	.pick({ customer: true, type: true, createdAt: true })
	.extend({ preview: z.string().describe("The first words of the note's text") });
type NoteSummary = z.infer<typeof noteSummarySchema>;

// KV metadata leaves the ID out, because the key already holds it.
const listedNoteSchema = noteSummarySchema.extend({ id: noteSchema.shape.id });
type ListedNote = z.infer<typeof listedNoteSchema>;

// The prefix leaves room for other kinds of data in the same storage later.
const KEY_PREFIX = "note:";
const noteKey = (id: string) => `${KEY_PREFIX}${id}`;

// Stored data can be old or damaged, so check it before trusting it.
// Gives null when the note can't be read.
function parseNote(stored: string): Note | null {
	try {
		return noteSchema.safeParse(JSON.parse(stored)).data ?? null;
	} catch {
		// JSON.parse throws when the text isn't JSON at all.
		return null;
	}
}

// The same answer twice: text for the chat, and data for programs and widgets.
function success<T extends Record<string, unknown>>(text: string, data: T) {
	return { content: [{ type: "text" as const, text }], structuredContent: data };
}

// isError tells the AI the call failed. It also lets us leave out the data,
// which a tool with an outputSchema must otherwise return. The text says what
// went wrong and what can be done next, so the AI can recover.
function failure(text: string) {
	return { isError: true, content: [{ type: "text" as const, text }] };
}

function noteNotFound(id: string) {
	return failure(
		`No note has the ID ${id}. It may have been deleted, or the ID may be mistyped. list_notes shows the current IDs.`,
	);
}

// The real error goes to the developer's log. The reply leaves it out, because
// it can hold internal details that the AI and the user can't act on.
function storageFailure(tool: string, error: unknown, text: string) {
	console.error(`${tool}: the notes storage failed`, error);
	return failure(text);
}

// One line per note, for apps that show the AI only the text. JSON.stringify
// adds quotes and keeps a line break inside a note from starting a new line.
function summaryLine({ id, customer, type, createdAt, preview }: ListedNote) {
	return `- ${id} | ${JSON.stringify(customer)} | ${type} | ${createdAt} | ${JSON.stringify(preview)}`;
}

// The factory: builds a brand-new MCP server each time it is called.
// The handler calls it once per request, so requests never share a server.
// That is why the notes live in KV and not in a variable in this file.
function createServer(): McpServer {
	const server = new McpServer({
		name: "learn-mcp-step-02",
		version: "1.0.0",
	});

	server.registerTool(
		"create_note",
		{
			title: "Create a customer note",
			description:
				"Save a new note about a customer, such as what was said in a call or meeting. Returns the new note's ID. Use this when the user wants to add, write down or remember something about a customer. To look at notes that are already saved, use list_notes.",
			inputSchema: z.object({
				customer: noteSchema.shape.customer,
				text: noteSchema.shape.text,
				type: noteSchema.shape.type
					.default("other")
					.describe("What the note records: call, meeting or other. Leave it out for other."),
			}),
			outputSchema: noteSchema.omit({ text: true }),
			// Adds a note and changes no other. Calling it twice saves two notes,
			// so it isn't idempotent (safe to repeat).
			annotations: {
				readOnlyHint: false,
				destructiveHint: false,
				idempotentHint: false,
				openWorldHint: false,
			},
		},
		async ({ customer, text, type }) => {
			// The server picks the ID and time, so a caller can't overwrite a note.
			const note: Note = {
				id: crypto.randomUUID(),
				customer,
				text,
				type,
				createdAt: new Date().toISOString(),
			};
			// KV returns metadata when listing, so list_notes needs no read per note.
			const metadata: NoteSummary = {
				customer,
				type,
				createdAt: note.createdAt,
				preview: text.slice(0, PREVIEW_LENGTH),
			};
			const value = JSON.stringify(note);
			// Each try holds only the storage call, so our own mistakes aren't hidden.
			try {
				await env.NOTES.put(noteKey(note.id), value, { metadata });
			} catch (error) {
				return storageFailure(
					"create_note",
					error,
					"The notes storage had a temporary problem, so the note may not have been saved. list_notes can show whether it was, which avoids saving it twice. A saved note can take about a minute to appear there. If it isn't there, it can be saved again.",
				);
			}
			return success(`Saved the note about ${customer}. ID: ${note.id}`, {
				id: note.id,
				customer,
				type,
				createdAt: note.createdAt,
			});
		},
	);

	server.registerTool(
		"list_notes",
		{
			title: "List customer notes",
			description:
				"List saved customer notes, one page at a time and in no particular order. Returns each note's ID, customer, type, date and the first words of its text, plus a cursor if there are more notes. Use this to browse notes or to find a note's ID. To read the full text of one note, use get_note.",
			inputSchema: z.object({
				limit: z
					.number()
					.int()
					.min(1)
					.max(50)
					.default(20)
					.describe("How many notes to return, from 1 to 50. Leave it out for 20."),
				cursor: z
					.string()
					.min(1)
					.optional()
					.describe("The nextCursor from the previous page. Leave it out for the first page."),
			}),
			outputSchema: z.object({
				notes: z.array(listedNoteSchema),
				nextCursor: z
					.string()
					.optional()
					.describe("Pass this as cursor to get the next page. Missing on the last page."),
				unreadableIds: z
					.array(z.string())
					.optional()
					.describe("IDs of notes on this page whose summary is damaged. Missing if there are none."),
			}),
			// openWorldHint is false on every tool: they only touch our own storage.
			annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
		},
		async ({ limit, cursor }) => {
			let page: KVNamespaceListResult<object>;
			try {
				page = await env.NOTES.list<object>({ prefix: KEY_PREFIX, limit, cursor });
			} catch (error) {
				// Online, KV throws for a wrong cursor, which looks the same as a storage
				// problem. The cursor comes first, because retrying can't fix a wrong one.
				return storageFailure(
					"list_notes",
					error,
					cursor
						? "This page of notes could not be listed. The cursor may be wrong or too old, and leaving it out starts from the first page. If that fails too, the notes storage has a temporary problem and the call can be tried again later."
						: "The notes could not be listed. This is usually temporary, and the call can be tried again.",
				);
			}

			// One damaged entry must not hide the healthy notes, so set it aside.
			const notes: ListedNote[] = [];
			const unreadableIds: string[] = [];
			for (const key of page.keys) {
				const id = key.name.slice(KEY_PREFIX.length);
				const entry = listedNoteSchema.safeParse({ ...key.metadata, id });
				if (entry.success) notes.push(entry.data);
				else unreadableIds.push(id);
			}

			const lines = notes.map(summaryLine);
			if (page.keys.length === 0) {
				// A wrong cursor can give an empty page, so don't claim there are no notes.
				lines.push(
					cursor
						? "There are no notes on this page. If that is unexpected, the cursor may be wrong or too old. Leaving it out starts from the first page."
						: "There are no notes to show.",
				);
			}
			if (unreadableIds.length > 0) {
				lines.push(
					`Some notes have a damaged summary and are not shown above. get_note may still read them. IDs: ${unreadableIds.join(", ")}`,
				);
			}
			if (!page.list_complete) lines.push(`There are more notes. nextCursor: ${page.cursor}`);

			return success(lines.join("\n"), {
				notes,
				...(page.list_complete ? {} : { nextCursor: page.cursor }),
				...(unreadableIds.length > 0 ? { unreadableIds } : {}),
			});
		},
	);

	server.registerTool(
		"get_note",
		{
			title: "Read one customer note",
			description:
				"Read one saved customer note in full, by its ID. Returns the customer, the whole text, the type and the date. Use this when the user wants the details of a particular note. If the ID isn't known, list_notes shows it.",
			inputSchema: z.object({ id: noteSchema.shape.id }),
			outputSchema: noteSchema,
			annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
		},
		async ({ id }) => {
			let stored: string | null;
			try {
				stored = await env.NOTES.get(noteKey(id));
			} catch (error) {
				return storageFailure(
					"get_note",
					error,
					"The notes storage had a temporary problem, so the note could not be read. The call can be tried again.",
				);
			}
			if (stored === null) return noteNotFound(id);

			const note = parseNote(stored);
			if (note === null) {
				// Log the ID only, never what the note says.
				console.error(`get_note: note ${id} is damaged`);
				return failure(
					`The note ${id} exists, but its stored data is damaged and can't be read. Trying again won't help. Other notes are not affected.`,
				);
			}
			return success(
				`Customer: ${note.customer}\nType: ${note.type}\nSaved: ${note.createdAt}\nID: ${note.id}\n\n${note.text}`,
				note,
			);
		},
	);

	server.registerTool(
		"delete_note",
		{
			title: "Delete a customer note",
			description:
				"Delete one saved customer note for good, by its ID. Returns a short confirmation. Use this when the user asks to remove a particular note. To check what a note says first, use get_note.",
			inputSchema: z.object({ id: noteSchema.shape.id }),
			outputSchema: noteSchema.pick({ id: true }),
			// destructiveHint lets the AI app ask the user first. It is idempotent
			// because deleting the same ID again changes nothing more.
			annotations: {
				readOnlyHint: false,
				destructiveHint: true,
				idempotentHint: true,
				openWorldHint: false,
			},
		},
		async ({ id }) => {
			try {
				// KV reports success even for a missing key, so look for the note first.
				// This checks only that it exists, so a damaged note can still be deleted.
				if ((await env.NOTES.get(noteKey(id))) === null) return noteNotFound(id);
				await env.NOTES.delete(noteKey(id));
			} catch (error) {
				return storageFailure(
					"delete_note",
					error,
					"The notes storage had a temporary problem, so the note may not have been deleted. The call can safely be tried again.",
				);
			}
			return success(`Deleted note ${id}.`, { id });
		},
	);

	return server;
}

// The handler: created once, when the Worker starts. It holds no request data.
// It answers at /mcp, which is its default path.
const handler = createMcpHandler(createServer);

export default {
	fetch(request, env, ctx) {
		return handler(request, env, ctx);
	},
} satisfies ExportedHandler;
