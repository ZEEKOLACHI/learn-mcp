# Step 03 notes: Resources and Prompts

Live server: https://learn-mcp-step-03.zeekolachi.workers.dev/mcp
Route: FDE Hackathon
Hours: in class 0 · at home less than 2 · total less than 2

## What I built and how to run it

I built a few new features and saw them working in practice.

Commands, run inside `step-03-resources-and-prompts`:

- `npm install` installs the packages
- `npm run dev` runs the server on my computer
- `npm test` runs the tests
- `npm run typecheck` checks the code for type mistakes
- `npm run deploy` puts the server online at Cloudflare

## My decisions

I ran the server with the new prompt, resources and tool calls, and I used a tag.

## Tool, resource or prompt?

| Feature | What it is | Who chooses it | Why |
| --- | --- | --- | --- |
| `create_note` | Tool | The AI | It changes data, and resources are read-only. |
| `list_notes` | Tool | The AI | The AI needs to look for notes by itself, page by page. |
| `get_note` | Tool | The AI | The AI needs to open one note by itself once it knows the ID. |
| `delete_note` | Tool | The AI | It changes data. It is marked as destructive, so the app can ask the user first. |
| `note://{id}` | Resource | The app or the user | The user attaches a note they already want in the chat. |
| `summarize_notes` | Prompt | The user | The user starts a job they repeat often, without retyping it. |

**Why keep both `get_note` and the resource?** They read the same note, but a different party decides when. Some apps may not show resources, and the tool still works there.

**What might move:** `summarize_notes` could become a skill in step 10. Nothing needs to move now.

## Why MCP prompts are rarely used today

Prompts are still in the MCP spec and are not deprecated, but few servers use them. The user has to find the prompt in a menu and pick it, and not every app shows prompts. Servers now usually offer a repeated procedure as a skill, which is a set of instructions for the AI.

| | Prompt | Skill served over MCP (step 10) |
| --- | --- | --- |
| Who picks it | The user, from a menu | The AI, when the task matches |
| When it loads | When the user picks it | When the AI needs it |
| Across apps | Depends on each app having a menu for prompts | Needs no menu, but the app must support skills |

That is why a skill can work better across apps: the user doesn't have to know it exists. Support for skills over MCP is still rolling out, so it has to be checked in each app.

## How ChatGPT and Claude show resources and prompts

Tested with the live server on 27 December 2026. "Not seen" means my pictures don't show it, not that the app can't do it.

- **Claude, resources:** Claude's AI listed the `note://` resources and read them itself (`claude.png`, `claude-2.png`, `claude-3.png`). Not seen: a note attached by hand.
- **Claude, prompt:** typing "summarize my notes" made Claude use the `list_notes` and `get_note` tools (`claude-4.png`). Not seen: `summarize_notes` picked from a menu.
- **ChatGPT:** it showed the plugin and its four tools, and found both notes (`chatgpt.png`, `chatgpt-2.png`). Not seen: a `note://` resource being read, or the prompt being run.
- **MCP Inspector:** clicking a note opened its `note://` resource and showed its text (`inspector-resource.png`). `summarize_notes` with the tag `call` returned the ready-made message (`inspector-prompt.png`).

## Practice

Practice: 1 D, 2 A, 3 B, 4 D, 5 B, 6 D, 7 B, 8 C, 9 C, 10 C, 11 C, 12 D, 13 A, 14 D, 15 B

## Reflection

- What I learned: I learned a lot: creating tools, connecting resources and prompts, and summarizing the notes I write.
- What was hard, and how I got past it: There was no hard part in step 3.
- What I will learn next on my own: How sign-in protects each user's notes, because step 4 is about auth. I will also practise when to use a tool, a resource or a prompt, because the features I added and deployed today are so helpful. And I will learn how to test my server like a real app, because today I checked the live server's features, and I want to read more about the MCP Inspector.
