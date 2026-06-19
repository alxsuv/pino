// Tally real token usage from a directory of *.resp.log files (the streamed,
// gzipped upstream responses pino-proxy writes when LOG_BODIES=1).
//
// Use it to compare a proxy-ON run against a proxy-OFF (direct) run on the
// same workload: point each run at its own LOG_DIR, then:
//
//   node scripts/usage-tally.mjs logs/run-proxy-on logs/run-direct
//
// With one dir it just prints that dir's totals. With two (or more) it diffs
// the first against each of the rest. Token counts are ground truth from the
// API's usage events; the cost line weights them by Anthropic's cache pricing
// (read 0.1x, 5m-write 1.25x, 1h-write 2.0x, input 1.0x base-input units) and
// uses the per-TTL cache_creation breakdown when the response provides it.

import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

const dirs = process.argv.slice(2);
if (dirs.length === 0) {
  console.error("usage: node scripts/usage-tally.mjs <logDir> [<logDir2> ...]");
  process.exit(1);
}

const num = (re, s) => { const m = s.match(re); return m ? +m[1] : 0; };

function tally(dir) {
  const t = { n: 0, input: 0, cacheCreate: 0, cacheRead: 0, create5m: 0, create1h: 0, output: 0, missingBreakdown: 0 };
  let files;
  try {
    files = fs.readdirSync(dir).filter((f) => f.endsWith(".resp.log"));
  } catch {
    console.error(`! cannot read ${dir}`);
    return t;
  }
  for (const f of files) {
    const raw = fs.readFileSync(path.join(dir, f));
    const sep = raw.indexOf("\n\n");
    if (sep < 0) continue;
    let text;
    try { text = zlib.gunzipSync(raw.subarray(sep + 2)).toString("utf8"); } catch { continue; }

    // message_start carries the input-side usage
    const start = text.match(/"message_start"[\s\S]*?"usage":\{[\s\S]*?\}\s*\}/);
    if (!start) continue;
    const u = start[0];
    const input = num(/"input_tokens":(\d+)/, u);
    const cr = num(/"cache_read_input_tokens":(\d+)/, u);
    const cc = num(/"cache_creation_input_tokens":(\d+)/, u);
    const c5 = num(/"ephemeral_5m_input_tokens":(\d+)/, u);
    const c1 = num(/"ephemeral_1h_input_tokens":(\d+)/, u);

    t.n++;
    t.input += input;
    t.cacheRead += cr;
    t.cacheCreate += cc;
    if (c5 || c1) { t.create5m += c5; t.create1h += c1; }
    else if (cc) { t.missingBreakdown += cc; } // no per-ttl split available

    // output tokens: take the largest output_tokens seen (cumulative in deltas)
    let out = 0;
    for (const m of text.matchAll(/"output_tokens":(\d+)/g)) out = Math.max(out, +m[1]);
    t.output += out;
  }
  return t;
}

// cost in base-input-token-equivalents. Unsplit creation is assumed 1h (2.0),
// the proxy's default — noted in output when it applies.
function cost(t) {
  const split = t.create5m * 1.25 + t.create1h * 2.0;
  return t.cacheRead * 0.1 + t.input * 1.0 + split + t.missingBreakdown * 2.0;
}

const fmt = (n) => Math.round(n).toLocaleString("en-US");
const pctOf = (a, b) => (b ? ((100 * a) / b).toFixed(1) + "%" : "—");

function report(dir, t) {
  const totalIn = t.input + t.cacheCreate + t.cacheRead;
  console.log(`\n${path.relative(process.cwd(), dir) || dir}  (${t.n} responses)`);
  console.log(`  input (uncached) : ${fmt(t.input)}`);
  console.log(`  cache_create     : ${fmt(t.cacheCreate)}${(t.create5m || t.create1h) ? `  (5m ${fmt(t.create5m)} / 1h ${fmt(t.create1h)})` : t.missingBreakdown ? "  (no per-ttl split; assumed 1h)" : ""}`);
  console.log(`  cache_read       : ${fmt(t.cacheRead)}   cached% ${pctOf(t.cacheRead, totalIn)}`);
  console.log(`  output           : ${fmt(t.output)}`);
  console.log(`  fresh (in+create): ${fmt(t.input + t.cacheCreate)}`);
  console.log(`  weighted cost    : ${fmt(cost(t))}  (base-input units, input side only)`);
  return { totalIn, fresh: t.input + t.cacheCreate, cost: cost(t) };
}

const base = tally(dirs[0]);
const baseR = report(dirs[0], base);

for (let i = 1; i < dirs.length; i++) {
  const t = tally(dirs[i]);
  const r = report(dirs[i], t);
  const dCost = r.cost - baseR.cost;
  const dFresh = r.fresh - baseR.fresh;
  console.log(`\n  vs ${path.relative(process.cwd(), dirs[0]) || dirs[0]}:`);
  console.log(`    fresh tokens Δ : ${dFresh >= 0 ? "+" : ""}${fmt(dFresh)} (${pctOf(Math.abs(dFresh), baseR.fresh)})`);
  console.log(`    weighted cost Δ: ${dCost >= 0 ? "+" : ""}${fmt(dCost)} (${pctOf(Math.abs(dCost), baseR.cost)}) → ${dCost < 0 ? "this dir is CHEAPER" : "this dir is DEARER"}`);
  console.log(`    (note: compare runs of the SAME workload; output tokens excluded from cost — they price separately and should be ~equal across on/off)`);
}
