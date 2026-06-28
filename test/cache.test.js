import { test } from "node:test";
import assert from "node:assert/strict";

import {
  injectBreakpointIfAbsent,
  countCacheBreakpoints,
  rewriteCacheControl,
  normalizeTailBreakpoints,
  stripIntermediateMessageBreakpoints,
  ensureBetaHeader,
} from "../src/cache.js";
import { BETA_FLAG, BREAKPOINT_CEILING, MIN_SYSTEM_CACHE_CHARS } from "../src/config.js";

const longText = (n) => "x".repeat(n);

function baseBody() {
  return {
    system: [{ type: "text", text: longText(MIN_SYSTEM_CACHE_CHARS + 100) }],
    tools: [{ name: "Read", description: "Read a file." }],
    messages: [
      { role: "user", content: [{ type: "text", text: longText(600) }] },
      { role: "assistant", content: [{ type: "text", text: "ok" }] },
      { role: "user", content: [{ type: "text", text: "thanks" }] },
    ],
  };
}

test("injectBreakpointIfAbsent places real breakpoints on tools, system, msg0 and the tail", () => {
  const body = baseBody();
  const { tag } = injectBreakpointIfAbsent(body, { tailTtl: "5m" });

  // Assert the actual cache_control markers landed, not just the tag string.
  assert.ok(body.tools.at(-1).cache_control, "last tool block cached");
  assert.ok(body.system.at(-1).cache_control, "last system block cached");
  assert.ok(body.messages[0].content.at(-1).cache_control, "messages[0] anchor cached");
  assert.equal(
    body.messages.at(-1).content.at(-1).cache_control?.ttl,
    "5m",
    "tail cached at the configured TTL",
  );
  assert.equal(tag, "tools+system+msg0+tail:5m");
});

test("injection respects the 4-breakpoint ceiling under pressure", () => {
  // Seed a body already AT the cap (client breakpoints on tools, system, and two
  // messages) so the ceiling is actually exercised — baseBody only ever reaches
  // exactly 4 and can never overflow.
  const cc = () => ({ type: "ephemeral" });
  const body = {
    tools: [{ name: "Read", description: "x", cache_control: cc() }],
    system: [{ type: "text", text: longText(600), cache_control: cc() }],
    messages: [
      { role: "user", content: [{ type: "text", text: longText(600), cache_control: cc() }] },
      { role: "assistant", content: [{ type: "text", text: "ok" }] },
      { role: "user", content: [{ type: "text", text: longText(600), cache_control: cc() }] },
    ],
  };
  assert.equal(countCacheBreakpoints(body), 4, "precondition: already at the cap");

  const { tag } = injectBreakpointIfAbsent(body, { tailTtl: "5m" });

  assert.ok(countCacheBreakpoints(body) <= BREAKPOINT_CEILING, "must not exceed the ceiling");
  assert.ok(!tag.includes("msg0") && !tag.includes("tail"), "no extra breakpoints added at the cap");
});

test("tail breakpoint uses the configured tail TTL and is returned for skip", () => {
  const body = baseBody();
  const { tailBlocks } = injectBreakpointIfAbsent(body, { tailTtl: "5m" });
  assert.equal(tailBlocks.size, 1);
  const [tail] = [...tailBlocks];
  assert.equal(tail.cache_control.ttl, "5m");
});

test("small system blocks have their client-sent breakpoint stripped", () => {
  const body = {
    system: [
      // Tiny block with a wasteful client breakpoint — should be reclaimed and
      // stay stripped because it is not the last system block.
      { type: "text", text: longText(MIN_SYSTEM_CACHE_CHARS - 1), cache_control: { type: "ephemeral" } },
      // Large trailing block that the "system" pass is allowed to cache.
      { type: "text", text: longText(MIN_SYSTEM_CACHE_CHARS + 100) },
    ],
    messages: [{ role: "user", content: "hi" }],
  };
  const { tag } = injectBreakpointIfAbsent(body, { tailTtl: "5m" });
  assert.ok(tag.includes("strip-sys:1"));
  assert.equal(body.system[0].cache_control, undefined, "tiny non-last block stays uncached");
  assert.ok(body.system[1].cache_control, "large trailing block is cached");
});

test("rewriteCacheControl bumps non-tail ephemeral breakpoints to 1h and skips the tail", () => {
  const body = baseBody();
  // Client placed a default (5m) breakpoint on the system block — rewrite must
  // bump it to 1h. Without this seed every breakpoint is already 1h from
  // injection and the "bumps to 1h" behavior is never actually exercised.
  body.system[0].cache_control = { type: "ephemeral" };
  const { tailBlocks } = injectBreakpointIfAbsent(body, { tailTtl: "5m" });
  const counter = { rewritten: 0, alreadySet: 0, skipped: 0 };
  rewriteCacheControl(body, counter, tailBlocks);

  assert.equal(body.system.at(-1).cache_control.ttl, "1h", "system bumped to 1h");
  assert.equal(body.tools.at(-1).cache_control.ttl, "1h", "tools at 1h");
  assert.equal(body.messages[0].content.at(-1).cache_control.ttl, "1h", "msg0 at 1h");
  const [tail] = [...tailBlocks];
  assert.equal(tail.cache_control.ttl, "5m", "skipped tail keeps its short TTL");
  assert.equal(counter.skipped, 1, "exactly the rolling tail is skipped");
});

test("normalizeTailBreakpoints forces TTL only on the last message", () => {
  const body = {
    messages: [
      { role: "user", content: [{ type: "text", text: "a", cache_control: { type: "ephemeral", ttl: "1h" } }] },
      { role: "user", content: [{ type: "text", text: "b", cache_control: { type: "ephemeral", ttl: "1h" } }] },
    ],
  };
  const tail = normalizeTailBreakpoints(body, "5m");
  assert.equal(tail.size, 1);
  assert.equal(body.messages[0].content[0].cache_control.ttl, "1h", "non-tail untouched");
  assert.equal(body.messages[1].content[0].cache_control.ttl, "5m", "tail normalized");
});

test("stripIntermediateMessageBreakpoints clears breakpoints on middle messages only", () => {
  const body = {
    messages: [
      { role: "user", content: [{ type: "text", text: "first", cache_control: { type: "ephemeral" } }] },
      { role: "assistant", content: [{ type: "text", text: "mid", cache_control: { type: "ephemeral" } }] },
      { role: "user", content: [{ type: "text", text: "last", cache_control: { type: "ephemeral" } }] },
    ],
  };
  const stripped = stripIntermediateMessageBreakpoints(body);
  assert.equal(stripped, 1);
  assert.ok(body.messages[0].content[0].cache_control, "first message kept");
  assert.equal(body.messages[1].content[0].cache_control, undefined, "middle stripped");
  assert.ok(body.messages[2].content[0].cache_control, "last message kept");
});

test("ensureBetaHeader adds, appends, and is idempotent", () => {
  const added = {};
  assert.equal(ensureBetaHeader(added), "added");
  assert.equal(added["anthropic-beta"], BETA_FLAG);

  const appended = { "anthropic-beta": "other-flag" };
  assert.equal(ensureBetaHeader(appended), "appended");
  assert.ok(appended["anthropic-beta"].split(",").map((s) => s.trim()).includes(BETA_FLAG));

  assert.equal(ensureBetaHeader(appended), "present");
});
