#!/usr/bin/env node
// Batch solver for regression tests. It runs the engine and level parser
// straight out of web/index.html, so it always tests what the page runs.
//
//   node tools/solve.js --samples levels            solve the page's samples and every level file
//   node tools/solve.js --samples --expect tools/expected.json
//   node tools/solve.js levels --save my-baseline.json
//   node tools/solve.js - < level.txt               one level from stdin (nothing is written)
//
// Run with no arguments for the full list of options.
"use strict";
const fs = require("fs");
const path = require("path");

const USAGE = `Usage: node tools/solve.js [options] [level files or folders | -]

Solves each level the way the page does and checks that the answer replays
to a win. Folders are searched for .txt files. "-" reads one level from stdin.

Options:
  --samples          also solve the samples built into the page
  --expect FILE      compare with a baseline saved by --save; exit 1 on a change
  --save FILE        write the results as a baseline
  --time-limit S     split solver time limit in seconds (default 180)
  --limit N          state limit (default 3000000)
  --fast             fast mode: stop at the first solution (several starts); answers
                     can be slower than a baseline saved without it
  --max-len N        max time steps, 0 = none (default 0)
  --page FILE        page to load the engine from (default web/index.html)
  --quiet            print only changes and failures
  -h, --help         show this help`;

function parseArgs(argv) {
  const o = { inputs: [], samples: false, expect: null, save: null, timeLimit: 180, fast: false, limit: 3000000, maxLen: 0,
    page: path.join(__dirname, "..", "web", "index.html"), quiet: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i], next = () => {
      if (i + 1 >= argv.length) fail(`${a} needs a value.`);
      return argv[++i];
    };
    if (a === "-h" || a === "--help") { console.log(USAGE); process.exit(0); }
    else if (a === "--samples") o.samples = true;
    else if (a === "--expect") o.expect = next();
    else if (a === "--save") o.save = next();
    else if (a === "--time-limit") o.timeLimit = +next();
    else if (a === "--fast") o.fast = true;
    else if (a === "--limit") o.limit = +next();
    else if (a === "--max-len") o.maxLen = +next();
    else if (a === "--page") o.page = next();
    else if (a === "--quiet") o.quiet = true;
    else if (a.startsWith("--")) fail(`Unknown option ${a}. Run with --help for the list.`);
    else o.inputs.push(a);
  }
  if (!o.samples && !o.inputs.length) { console.log(USAGE); process.exit(2); }
  return o;
}

function fail(msg) { console.error(msg); process.exit(2); }

// Pull the engine script and the level-text code out of the page.
function loadPage(file, inputs) {
  const html = fs.readFileSync(file, "utf8");
  const eng = html.match(/<script id="engine-src">([\s\S]*?)<\/script>/);
  if (!eng) fail(`${file} has no <script id="engine-src">.`);
  // The engine posts progress to its worker; there's nowhere to send it here.
  const self = { postMessage() {} };
  const Engine = new Function("self", `${eng[1]}\nreturn Engine;`)(self);

  // Level text -> L: from "const VAL" up to the drawing code (parseLevel,
  // buildLevel, SAMPLES). buildLevel reads the solve inputs from the page.
  const a = html.indexOf("const VAL = "), b = html.indexOf("/* ---------- drawing ---------- */");
  if (a < 0 || b < a) fail(`Can't find the level code in ${file} (looked for "const VAL = " and the drawing comment).`);
  const document = { getElementById: (id) => ({ value: String(inputs[id] ?? ""), checked: !!inputs[id] }) };
  const Level = new Function("document", "Engine",
    `"use strict";\n${html.slice(a, b)}\nreturn { SAMPLES, build(text) { M = parseLevel(text); return buildLevel(); } };`)(document, Engine);
  return { Engine, Level };
}

function levelFiles(p) {
  const st = fs.statSync(p);
  if (!st.isDirectory()) return [p];
  return fs.readdirSync(p).sort().flatMap((f) => {
    const q = path.join(p, f);
    return fs.statSync(q).isDirectory() ? levelFiles(q) : f.endsWith(".txt") ? [q] : [];
  });
}

const fmtSecs = (ms) => (ms / 1000).toFixed(ms < 10000 ? 2 : 1) + "s";

function solveOne(Engine, Level, text) {
  let L;
  try { L = Level.build(text); } catch (e) { return { type: "bad level", message: e.message }; }
  const t0 = Date.now();
  let r;
  try { r = Engine.solveLevel(L); } catch (e) { return { type: "error", message: String(e && e.message || e), ms: Date.now() - t0 }; }
  const ms = Date.now() - t0;
  if (r.type !== "done") return { type: r.type, message: r.message, nodes: r.nodes, ms };
  // Every answer has to replay to a win in the same engine.
  const G = Engine.makeEngine(L), sim = G.simulate(r.full);
  const won = !sim.error && G.isWin(sim.frames[sim.frames.length - 1]);
  return { type: won ? "done" : "bad replay", moves: r.moves, ticks: r.ticks, paths: r.paths, split: !!r.split, starts: L.players, ms };
}

// How a result differs from its baseline, or "" when it matches. Exact answers
// (proven fastest) have to keep the same paths; split answers aren't proven, so
// only getting slower counts as a change, and a faster one is reported as better.
function compare(r, e) {
  if (!e) return { kind: "new", text: "not in the baseline" };
  if (r.type !== e.type) return { kind: "changed", text: `was ${e.type}${e.ticks ? ` (${e.ticks} time steps)` : ""}` };
  if (r.type !== "done") return null;
  if (r.split || e.split) {
    if (r.ticks > e.ticks) return { kind: "changed", text: `slower: was ${e.ticks} time steps` };
    if (r.ticks < e.ticks) return { kind: "better", text: `faster: was ${e.ticks} time steps` };
    return null;
  }
  if (r.ticks !== e.ticks || r.moves !== e.moves) return { kind: "changed", text: `was ${e.moves} moves, ${e.ticks} time steps` };
  if (r.paths.join(" ") !== e.paths.join(" ")) return { kind: "changed", text: `same length, different paths: was ${e.paths.join(" ")}` };
  return null;
}

function describe(r) {
  if (r.type === "done") {
    const len = r.starts > 1 ? `${r.moves} moves, ${r.ticks} time steps` : `${r.moves} moves`;
    return `${len}${r.split ? " (split)" : ""}  ${r.paths.join(" ")}`;
  }
  if (r.type === "bad replay") return `answer doesn't replay to a win: ${r.paths.join(" ")}`;
  if (r.type === "limit") return `no answer within the limits (${(r.nodes || 0).toLocaleString()} states or branches)`;
  if (r.type === "none") return "no solution";
  return `${r.type}: ${r.message}`;
}

function main() {
  const o = parseArgs(process.argv.slice(2));
  const { Engine, Level } = loadPage(o.page, { maxLen: o.maxLen, limit: o.limit, timeLimit: o.timeLimit, fast: o.fast });

  const jobs = [];
  if (o.samples) for (const s of Level.SAMPLES) jobs.push({ name: `sample: ${s.name}`, text: s.text });
  for (const p of o.inputs) {
    if (p === "-") { jobs.push({ name: "stdin", text: fs.readFileSync(0, "utf8") }); continue; }
    if (!fs.existsSync(p)) fail(`${p} doesn't exist.`);
    for (const f of levelFiles(p)) jobs.push({ name: path.relative(process.cwd(), f), text: fs.readFileSync(f, "utf8") });
  }
  if (!jobs.length) fail("No levels found (folders are searched for .txt files).");

  const expected = o.expect ? JSON.parse(fs.readFileSync(o.expect, "utf8")) : null;
  const results = {};
  const count = { ok: 0, changed: 0, better: 0, new: 0, failed: 0 };
  const width = Math.min(48, Math.max(...jobs.map((j) => j.name.length)));
  for (const job of jobs) {
    if (!o.quiet && process.stderr.isTTY) process.stderr.write(`solving ${job.name}…\r`);
    const r = solveOne(Engine, Level, job.text);
    if (!o.quiet && process.stderr.isTTY) process.stderr.write(" ".repeat(job.name.length + 12) + "\r");
    results[job.name] = r.type === "done"
      ? { type: r.type, moves: r.moves, ticks: r.ticks, paths: r.paths, split: r.split }
      : { type: r.type };
    const bad = r.type === "bad replay" || r.type === "error" || r.type === "bad level";
    const diff = expected ? compare(r, expected[job.name]) : null;
    let mark = "ok";
    if (bad) { mark = "FAIL"; count.failed++; }
    else if (diff) { mark = diff.kind.toUpperCase(); count[diff.kind]++; }
    else count.ok++;
    if (o.quiet && mark === "ok") continue;
    const time = r.ms !== undefined ? fmtSecs(r.ms).padStart(7) : "".padStart(7);
    console.log(`${mark.padEnd(7)} ${job.name.padEnd(width)} ${time}  ${describe(r)}${diff ? `  [${diff.text}]` : ""}`);
  }
  if (expected) {
    const missing = Object.keys(expected).filter((k) => !(k in results));
    if (missing.length && !o.quiet) console.log(`(${missing.length} baseline entries weren't run: ${missing.join(", ")})`);
  }

  const parts = [`${jobs.length} levels`, `${count.ok} ok`];
  for (const k of ["changed", "better", "new", "failed"]) if (count[k]) parts.push(`${count[k]} ${k}`);
  console.log(parts.join(", "));

  if (o.save) {
    fs.writeFileSync(o.save, JSON.stringify(results, null, 1) + "\n");
    console.log(`Saved the results to ${o.save}.`);
  }
  process.exit(count.failed || count.changed ? 1 : 0);
}

main();
