import { test } from "node:test";
import assert from "node:assert/strict";

import { transform } from "../src/transforms/default.js";
import {
  buildToolSearchTrapBody,
  buildOrphanedSystemBody,
  findOrphanedSystem,
} from "./fixtures.js";

const textBlocks = (msg) =>
  Array.isArray(msg.content)
    ? msg.content.filter((b) => typeof b?.text === "string").map((b) => b.text)
    : typeof msg.content === "string"
      ? [msg.content]
      : [];

const bodyText = (body) =>
  body.messages.flatMap(textBlocks).join("\n");

test("regression: assistant prose mentioning ToolSearch is preserved in its turn", () => {
  const body = buildToolSearchTrapBody();
  transform(body);

  const trap =
    "Added a section describing the ToolSearch meta-tool";
  const owner = body.messages.find((m) =>
    textBlocks(m).some((t) => t.includes(trap)),
  );

  assert.ok(owner, "the assistant reply must survive the transform");
  assert.equal(owner.role, "assistant", "and stay in an assistant turn, not hoisted to msg0");
});

test("regression: no system message is orphaned (would be API 400)", () => {
  const body = buildToolSearchTrapBody();
  transform(body);

  const orphans = findOrphanedSystem(body.messages);
  assert.deepEqual(orphans, [], `orphaned system messages: ${JSON.stringify(orphans)}`);
});

test("regression: transform never produces empty messages", () => {
  const body = buildToolSearchTrapBody();
  transform(body);

  const empty = body.messages.filter((m) => !m.content || m.content.length === 0);
  assert.equal(empty.length, 0);
});

test("genuine role:system deferred-tools notice is hoisted into messages[0]", () => {
  const body = buildToolSearchTrapBody();
  transform(body);

  const msg0Text = textBlocks(body.messages[0]).join("\n");
  assert.match(
    msg0Text,
    /deferred tools are now available via ToolSearch/,
    "the static role:system scaffolding should be moved to msg0",
  );
});

test("conversational content is not lost by the transform", () => {
  const body = buildToolSearchTrapBody();
  const before = bodyText(body);
  transform(body);
  const after = bodyText(body);

  for (const phrase of ["draft a blog post", "progressive tool disclosure", "Yes please"]) {
    assert.ok(before.includes(phrase), `precondition: fixture contains "${phrase}"`);
    assert.ok(after.includes(phrase), `transform dropped user content: "${phrase}"`);
  }
});

test("safety net relabels an orphaned system message to user", () => {
  const body = buildOrphanedSystemBody();
  transform(body);

  assert.deepEqual(findOrphanedSystem(body.messages), []);
  // The standalone note must still be present somewhere, just under role:user.
  const note = body.messages.find((m) =>
    textBlocks(m).some((t) => t.includes("A stale standalone note")),
  );
  assert.ok(note, "content of the relabeled system message must be preserved");
  assert.equal(note.role, "user");
});

// Uncovered prod failure mode (ticket #17): Remote Control injects a plain-text
// "Message sent at <ts>" breadcrumb as a mid-conversation role:"system" message.
// After a plain assistant turn the array becomes …assistant -> system, which
// upstream rejects (400 ordering / assistant-prefill). The current successor-rule
// safety net does not repair this — left as a todo until the structural
// normalizer lands (see PR #18).
test(
  "mid-conversation system after a plain assistant turn must be repaired",
  { todo: "needs structural normalization — see ticket #17 / PR #18" },
  () => {
    const body = {
      model: "claude-opus-4-8",
      messages: [
        { role: "user", content: [{ type: "text", text: "Hi" }] },
        { role: "assistant", content: [{ type: "text", text: "ready" }] },
        { role: "system", content: [{ type: "text", text: "Message sent at <ts>" }] },
      ],
    };
    transform(body);

    assert.notEqual(body.messages.at(-1).role, "assistant", "must not end on an assistant turn");
    body.messages.forEach((m, i) => {
      if (m.role !== "system") return;
      const prev = body.messages[i - 1];
      const validPrev = prev && (prev.role === "user" ||
        (prev.role === "assistant" && prev.content?.at?.(-1)?.type === "tool_result"));
      assert.ok(validPrev, `system at ${i} must follow a user or assistant-with-tool_result`);
    });
  },
);
