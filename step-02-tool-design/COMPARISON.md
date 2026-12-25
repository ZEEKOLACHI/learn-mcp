# A badly designed tool and a good one

Both tools save a note about a customer. The AI never sees the code inside a tool. It sees only the tool's name, description, inputs and labels, and later the reply. So those words are all it has to go on.

**Bad** ([examples/bad-create-note.ts](examples/bad-create-note.ts), never connected to the server):

```ts
"save",
{ inputSchema: z.object({ data: z.string() }) }
```

**Good** (from [src/index.ts](src/index.ts), shortened where you see `...`):

```ts
"create_note",
{
	title: "Create a customer note",
	description: "Save a new note about a customer, such as what was said in a call or meeting. Returns the new note's ID. ...",
	inputSchema: z.object({
		customer: noteSchema.shape.customer, // 1 to 80 characters
		text: noteSchema.shape.text, // 1 to 2000 characters
		type: noteSchema.shape.type.default("other") ... // call, meeting or other
	}),
	outputSchema: noteSchema.omit({ text: true }),
	annotations: { readOnlyHint: false, destructiveHint: false, ... },
}
```

| Part of the tool | Bad version | Good version | Why it matters to the AI |
| --- | --- | --- | --- |
| Name | `save` | `create_note` | "Save" could mean a file, a setting or a note. Some apps, claude.ai among them, find tools by searching their names and descriptions, so a tool without the user's words may never be found. |
| Description | None | Says what it does, what it returns, when to use it, and when `list_notes` fits better | Without one, the AI has to guess what the tool is for. |
| Inputs | One text called `data`, with no explanation | `customer`, `text` and `type`, each explained and limited | Separate fields show the AI what to collect. With `data`, it can leave out the customer and nothing stops it. |
| Reply | `ok` | The new note's ID, customer, type and date | With the ID, the AI can read or delete that note later. "ok" gives it nothing to use. |
| Safety labels | None | Adds a note, destroys nothing, not safe to repeat | The app can use these hints to decide when to ask the user first. |
| Errors | An empty note is accepted, and a storage failure shows its raw error | Bad input is refused with the field and the rule, and a storage failure says what can be done next | A clear error lets the AI correct itself. |

## One example

A sales rep says: "Ali at Karachi Foods wants a price list on Friday."

To the bad tool, the AI could send any of these, and all would be accepted:

```json
{ "data": "price list Friday" }
{ "data": "Ali, Karachi Foods, price list, Friday" }
```

The first one has lost the customer, and nobody is told.

To the good tool, the AI could send:

```json
{ "customer": "Karachi Foods", "text": "Ali wants a price list on Friday", "type": "other" }
```

The customer has its own place, so it can't be left out. The type is "other" because the rep didn't say whether it was a call or a meeting.

These are reasons from how tools are designed. We didn't measure the two versions against each other.
