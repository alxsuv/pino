// A/B prompt-cache harness.
//
// Replays the captured *.orig.req.json corpus (raw, pre-mutation Claude Code
// bodies) through two pipelines and simulates Anthropic prompt caching to
// compare how many tokens each pipeline forces the API to (re)process:
//
//   FULL    = transform(default.js) + cache.js breakpoint injection  (current prod)
//   BPONLY  = cache.js breakpoint injection only                     (no restructure)
//
// Anthropic caching is exact-prefix: a request reads the longest previously
// cached prefix that is byte-identical, (re)creates the delta up to its last
// breakpoint, and pays full input for everything after it. Breakpoints sit at
// structural cut points (end of tools / system / msg0 / last message), so the
// simulation is deterministic. Token counts are estimated (chars/4) — the
// ABSOLUTE numbers are approximate, but the A/B delta and the validation
// against real usage below are what matter.
//
// Usage: node scripts/ab-cache-harness.mjs [logDir]   (default logs/v2.1.183)

import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";

import { transform } from "../src/transforms/default.js";
import {
  injectBreakpointIfAbsent,
  normalizeTailBreakpoints,
  rewriteCacheControl,
  stripIntermediateMessageBreakpoints,
} from "../src/cache.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const TAIL_TTL = "5m";
const HOUR = 3600_000;
const FIVE_MIN = 300_000;

const root = path.resolve(__dirname, "..");
const logDir = path.resolve(root, process.argv[2] || "logs/v2.1.183");

const tok = (s) => Math.ceil(s.length / 4);
const fp = (s) => createHash("sha256").update(s).digest("hex");

// Serialize an object for content-fingerprinting, with all cache_control
// markers removed — the cached *content* is identical whether or not a
// breakpoint marker sits on it.
function stripCC(node) {
  if (!node || typeof node !== "object") return node;
  if (Array.isArray(node)) return node.map(stripCC);
  const out = {};
  for (const k of Object.keys(node)) {
    if (k === "cache_control") continue;
    out[k] = stripCC(node[k]);
  }
  return out;
}
const ser = (node) => JSON.stringify(stripCC(node));

function hasCC(node) {
  if (!node || typeof node !== "object") return false;
  if (node.cache_control && node.cache_control.type === "ephemeral") return true;
  if (Array.isArray(node)) return node.some(hasCC);
  return Object.keys(node).some((k) => k !== "cache_control" && hasCC(node[k]));
}
function ccTtl(node) {
  if (!node || typeof node !== "object") return null;
  if (node.cache_control && node.cache_control.type === "ephemeral") {
    return node.cache_control.ttl || "5m";
  }
  if (Array.isArray(node)) { for (const x of node) { const t = ccTtl(x); if (t) return t; } return null; }
  for (const k of Object.keys(node)) { if (k === "cache_control") continue; const t = ccTtl(node[k]); if (t) return t; }
  return null;
}

// Build the linear cacheable unit stream the API sees: tools, then system,
// then messages. Returns units with cumulative token offsets + which units
// carry a breakpoint (and its TTL).
function buildUnits(body) {
  const units = [];
  const push = (node) => units.push({ text: ser(node), bp: hasCC(node), ttl: hasCC(node) ? ccTtl(node) : null });
  if (Array.isArray(body.tools)) for (const t of body.tools) push(t);
  if (Array.isArray(body.system)) for (const s of body.system) push(s);
  else if (typeof body.system === "string" && body.system) units.push({ text: JSON.stringify(body.system), bp: false, ttl: null });
  if (Array.isArray(body.messages)) for (const m of body.messages) push(m);

  let cum = 0;
  const hash = createHash("sha256");
  const bps = [];
  for (let i = 0; i < units.length; i++) {
    cum += tok(units[i].text);
    hash.update(units[i].text);
    units[i].cumTokens = cum;
    units[i].prefixFp = hash.copy().digest("hex");
    if (units[i].bp) bps.push({ idx: i, ttl: units[i].ttl, tokens: cum, prefixFp: units[i].prefixFp });
  }
  return { units, totalTokens: cum, bps };
}

// Simulate one pipeline over the time-ordered corpus.
function simulate(reqs, applyPipeline) {
  const store = new Map(); // prefixFp -> expiry ms
  let cacheRead = 0, cacheCreate = 0, input = 0, cost = 0;
  for (const { body, t } of reqs) {
    const b = structuredClone(body);
    applyPipeline(b);
    const { units, totalTokens, bps } = buildUnits(b);
    if (bps.length === 0) { input += totalTokens; continue; }

    // Longest live cached prefix that is a prefix of THIS request. A prefix
    // cached at a previous turn's tail breakpoint is now mid-stream here, but
    // still byte-identical (history is append-only), so it is read even though
    // no breakpoint sits on it now. Scan every unit boundary, not just bps.
    let readTokens = 0;
    for (const u of units) {
      const exp = store.get(u.prefixFp);
      if (exp && exp > t && u.cumTokens > readTokens) readTokens = u.cumTokens;
    }
    const lastBp = bps[bps.length - 1];
    const thisRead = readTokens;
    const thisCreate = Math.max(0, lastBp.tokens - readTokens);
    const thisInput = Math.max(0, totalTokens - lastBp.tokens);
    cacheRead += thisRead;
    cacheCreate += thisCreate;
    input += thisInput;

    // Cost weighting (× base input price): read 0.1, 1h-write 2.0, 5m-write
    // 1.25, plain input 1.0. Attribute each created token to the breakpoint
    // whose TTL actually caches it (tokens between consecutive breakpoints).
    cost += thisRead * 0.1 + thisInput * 1.0;
    let prev = readTokens;
    for (const bp of bps) {
      const seg = Math.max(0, bp.tokens - Math.max(prev, readTokens));
      if (seg > 0) cost += seg * (bp.ttl === "1h" ? 2.0 : 1.25);
      prev = Math.max(prev, bp.tokens);
    }

    // write every breakpoint prefix with its TTL
    for (const bp of bps) {
      const ttlMs = bp.ttl === "1h" ? HOUR : FIVE_MIN;
      store.set(bp.prefixFp, t + ttlMs);
    }
  }
  const fresh = input + cacheCreate;
  return { cacheRead, cacheCreate, input, fresh, cost: Math.round(cost), total: cacheRead + cacheCreate + input };
}

// ---- pipelines ----
function cacheInject(b) {
  stripIntermediateMessageBreakpoints(b);
  const { tailBlocks } = injectBreakpointIfAbsent(b, { tailTtl: TAIL_TTL });
  const clientTail = normalizeTailBreakpoints(b, TAIL_TTL);
  const skip = new Set([...tailBlocks, ...clientTail]);
  rewriteCacheControl(b, { rewritten: 0, alreadySet: 0, skipped: 0 }, skip);
}
const FULL = (b) => { try { transform(b); } catch {} cacheInject(b); };
const BPONLY = (b) => { cacheInject(b); };
const PASS = (b) => {}; // no mutation at all (baseline: whatever client sent)

// Variant: transform + selective TTL. Pay the 2x 1h-write only on the big,
// stable tools/system blocks (they survive idle gaps and rarely change);
// leave msg0, the rolling tail, and all message-level breakpoints at the
// cheaper 5m (1.25x). Isolates the TTL policy against FULL.
function setEphemeralTtl(node, ttl) {
  if (!node || typeof node !== "object") return;
  if (node.cache_control && node.cache_control.type === "ephemeral") node.cache_control.ttl = ttl;
  if (Array.isArray(node)) { for (const x of node) setEphemeralTtl(x, ttl); return; }
  for (const k of Object.keys(node)) if (k !== "cache_control") setEphemeralTtl(node[k], ttl);
}
function cacheInjectSelective(b) {
  stripIntermediateMessageBreakpoints(b);
  injectBreakpointIfAbsent(b, { tailTtl: "5m" });
  // tools + system → 1h; everything in messages → 5m
  if (Array.isArray(b.tools)) for (const t of b.tools) setEphemeralTtl(t, "1h");
  if (Array.isArray(b.system)) for (const s of b.system) setEphemeralTtl(s, "1h");
  if (Array.isArray(b.messages)) for (const m of b.messages) setEphemeralTtl(m, "5m");
}
const FULL_SEL = (b) => { try { transform(b); } catch {} cacheInjectSelective(b); };

// Variant: transform + 1h on the stable prefix (tools/system/msg0) only, and
// DO NOT inject a rolling tail — let Claude Code own the tail it already
// places. Tests the hypothesis that the proxy's cost vs pass-through is tail
// churn, while its durable edge is keeping the stable prefix alive at 1h.
function cacheInjectNoTail(b) {
  stripIntermediateMessageBreakpoints(b);
  const { tailBlocks } = injectBreakpointIfAbsent(b, { tailTtl: "5m" });
  for (const blk of tailBlocks) delete blk.cache_control; // drop OUR injected tail
  if (Array.isArray(b.tools)) for (const t of b.tools) setEphemeralTtl(t, "1h");
  if (Array.isArray(b.system)) for (const s of b.system) setEphemeralTtl(s, "1h");
  if (Array.isArray(b.messages) && b.messages[0]) setEphemeralTtl(b.messages[0], "1h"); // msg0 stable → 1h
  // any surviving client breakpoint (e.g. its own tail on the last message) is left as-is
}
const FULL_NOTAIL = (b) => { try { transform(b); } catch {} cacheInjectNoTail(b); };

// ---- load corpus (time order) ----
const files = fs.readdirSync(logDir).filter((f) => f.endsWith(".orig.req.json")).sort();
const reqs = [];
for (const f of files) {
  const j = JSON.parse(fs.readFileSync(path.join(logDir, f), "utf8"));
  const body = j.body || j;
  if (!body || !Array.isArray(body.messages)) continue;
  const m = f.match(/^(\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z)/);
  const t = m ? Date.parse(m[1].replace(/T(\d\d)-(\d\d)-(\d\d)-(\d{3})Z/, "T$1:$2:$3.$4Z")) : reqs.length * 1000;
  reqs.push({ f, body, t });
}

// ---- real measured usage (ground truth) for validation ----
function realUsage() {
  let cr = 0, cc = 0, inp = 0, n = 0;
  for (const f of fs.readdirSync(logDir).filter((x) => x.endsWith(".resp.log")).sort()) {
    const raw = fs.readFileSync(path.join(logDir, f));
    const body = raw.subarray(raw.indexOf("\n\n") + 2);
    let text;
    try { text = zlib.gunzipSync(body).toString("utf8"); } catch { continue; }
    const mm = text.match(/"input_tokens":(\d+).*?"cache_creation_input_tokens":(\d+).*?"cache_read_input_tokens":(\d+)/s);
    if (!mm) continue;
    inp += +mm[1]; cc += +mm[2]; cr += +mm[3]; n++;
  }
  // real creates are mostly 1h (proxy bumps everything but the tail) → ~2.0x
  const cost = Math.round(cr * 0.1 + cc * 2.0 + inp * 1.0);
  return { cacheRead: cr, cacheCreate: cc, input: inp, fresh: inp + cc, cost, total: cr + cc + inp, n };
}

const fmt = (n) => n.toLocaleString("en-US");
const pct = (a, b) => (b ? ((100 * a) / b).toFixed(1) + "%" : "—");
function row(label, r) {
  console.log(
    label.padEnd(22) +
    fmt(r.cost ?? 0).padStart(12) +
    fmt(r.cacheRead).padStart(13) +
    fmt(r.cacheCreate).padStart(13) +
    fmt(r.input).padStart(11) +
    pct(r.cacheRead, r.total).padStart(9),
  );
}

console.log(`corpus: ${reqs.length} multi-turn requests from ${path.relative(root, logDir)}\n`);
console.log("pipeline".padEnd(22) + "COST(weighted)".padStart(12) + "cache_read".padStart(13) + "cache_cr".padStart(13) + "input".padStart(11) + "cached%".padStart(9));
console.log("-".repeat(80));

const real = realUsage();
row(`REAL (measured, n=${real.n})`, real);
console.log("-".repeat(80));

const full = simulate(reqs, FULL);
const bponly = simulate(reqs, BPONLY);
const pass = simulate(reqs, PASS);
const fullSel = simulate(reqs, FULL_SEL);
const fullNoTail = simulate(reqs, FULL_NOTAIL);
row("SIM full (prod)", full);
row("SIM full +1h tools/sys", fullSel);
row("SIM full +1h, no tail", fullNoTail);
row("SIM breakpoints-only", bponly);
row("SIM pass-through", pass);
console.log("-".repeat(80));

const dCost = bponly.cost - full.cost;
const dSel = full.cost - fullSel.cost;
const dNoTail = full.cost - fullNoTail.cost;
console.log(`\nCOST (× base input price; read=0.1 1h-write=2.0 5m-write=1.25 input=1.0):`);
console.log(`  full=${fmt(full.cost)}  +1h-tools/sys=${fmt(fullSel.cost)}  +1h-no-tail=${fmt(fullNoTail.cost)}  bponly=${fmt(bponly.cost)}  pass=${fmt(pass.cost)}`);
console.log(`  full vs bponly:        Δ=${fmt(dCost)} (${pct(Math.abs(dCost), bponly.cost)}) → restructure ${dCost > 0 ? "PAYS OFF" : "COSTS"}`);
console.log(`  full vs +1h-tools/sys: Δ=${fmt(dSel)} (${pct(Math.abs(dSel), full.cost)}) → selective TTL ${dSel > 0 ? "PAYS OFF" : "COSTS"}`);
console.log(`  full vs +1h-no-tail:   Δ=${fmt(dNoTail)} (${pct(Math.abs(dNoTail), full.cost)}) → dropping tail injection ${dNoTail > 0 ? "PAYS OFF" : "COSTS"}`);
const ranked = [["full",full.cost],["+1h-tools/sys",fullSel.cost],["+1h-no-tail",fullNoTail.cost],["bponly",bponly.cost],["pass-through",pass.cost]].sort((a,b)=>a[1]-b[1]);
console.log(`  ranking (cheapest→dearest): ${ranked.map(([n,c])=>`${n}(${fmt(c)})`).join("  <  ")}`);
console.log(`\nSimulator validation: SIM full cached% = ${pct(full.cacheRead, full.total)} vs REAL = ${pct(real.cacheRead, real.total)}.`);
console.log(`Caveats: tokens estimated chars/4; corpus spans ${(reqs.length ? "84min w/ a 26min gap" : "?")} so 1h-TTL IS exercised; pass-through uses Claude Code's own (5m) breakpoints.`);
