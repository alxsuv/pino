// Synthetic, fully anonymized request fixtures for tests.
//
// Nothing here references a real session, user, file path, or API key — these
// are hand-built to mirror the *shape* of a Claude Code /v1/messages body
// (the static scaffolding Claude Code injects, plus a few conversational
// turns) so the transforms can be exercised without shipping redacted logs.

const SYSTEM_REMINDER_CLAUDEMD =
  "<system-reminder>\n# claudeMd\nProject instructions live here. " +
  "Adhere to them exactly.\n</system-reminder>";

const DEFERRED_TOOLS_NOTICE =
  "The following deferred tools are now available via ToolSearch. Their " +
  "schemas are NOT loaded — use ToolSearch to load them:\nCronCreate\n" +
  "TaskCreate\nWebFetch";

const FILE_OPENED_REMINDER =
  "<system-reminder>The user opened a file in the editor. This may or may " +
  "not be relevant.</system-reminder>";

// A multi-turn body where an assistant turn contains the literal word
// "ToolSearch" in ordinary prose — the exact trap that used to get the whole
// turn vacuumed into messages[0] and deleted, orphaning the system reminder
// before it (API 400: role 'system' must precede an 'assistant' message).
export function buildToolSearchTrapBody() {
  return {
    model: "claude-opus-4-8",
    system: [
      { type: "text", text: "You are a helpful assistant. ".repeat(40) },
    ],
    tools: [
      { name: "Read", description: "Read a file." },
      { name: "Write", description: "Write a file." },
    ],
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: SYSTEM_REMINDER_CLAUDEMD },
          { type: "text", text: "Help me draft a blog post." },
        ],
      },
      { role: "assistant", content: [{ type: "text", text: "Sure, what's it about?" }] },
      { role: "user", content: "It's about progressive tool disclosure." },
      // role:"system" notice that genuinely IS static scaffolding to hoist.
      { role: "system", content: [{ type: "text", text: DEFERRED_TOOLS_NOTICE }] },
      // The trap: an ordinary assistant reply that happens to mention ToolSearch.
      {
        role: "assistant",
        content: [
          {
            type: "text",
            text:
              "Added a section describing the ToolSearch meta-tool and how the " +
              "core toolset ships inline. Want me to expand it?",
          },
        ],
      },
      { role: "user", content: "Yes please." },
      // A trailing system reminder that legitimately ends the array.
      { role: "system", content: [{ type: "text", text: FILE_OPENED_REMINDER }] },
    ],
  };
}

// A body whose role:"system" message is followed by a user message (no
// assistant between them). Exercises the safety-net relabel pass directly.
export function buildOrphanedSystemBody() {
  return {
    model: "claude-opus-4-8",
    messages: [
      { role: "user", content: "First question." },
      { role: "system", content: [{ type: "text", text: "A stale standalone note." }] },
      { role: "user", content: "Second question." },
      { role: "assistant", content: [{ type: "text", text: "Answer." }] },
    ],
  };
}

// Assert the Anthropic ordering invariant: every role:"system" message must be
// immediately followed by an assistant message, or be the last message.
export function findOrphanedSystem(messages) {
  const bad = [];
  for (let i = 0; i < messages.length; i++) {
    if (messages[i].role !== "system") continue;
    const next = messages[i + 1];
    if (next && next.role !== "assistant") bad.push({ index: i, nextRole: next.role });
  }
  return bad;
}
