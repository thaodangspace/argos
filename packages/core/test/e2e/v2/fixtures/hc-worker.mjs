#!/usr/bin/env node
/**
 * Phase 11 deterministic local hc worker fixture (no model, no network, no ARGOS_* names).
 *
 * hc starts it as a template command in a fresh terminal. It reports `idle` (OSC 7501) so hc
 * delivers the step prompt, reads that prompt from the terminal without echo, reports `working`,
 * and prints exactly one independently framed bounded JSON result on the cleared screen:
 *
 *   ARGOS_V2_RESULT_BEGIN bytes=<N> sha256=<hex>
 *   {"step":<1|2>,"ok":true}
 *   ARGOS_V2_RESULT_END
 *
 * The step number comes from the prompt text ("Call one..." or "Call two..."), so the two
 * sequential workflow calls prove real prompt delivery and result parsing. The same fixture also
 * serves the §2 review workflow deterministically: a planner goal returns bounded areas, and
 * `Review <area> for: <goal>` returns `{blocked, summary}` (billing/risk areas block). No template body,
 * command echo or progress text is left on the screen; `complete: true` from a terminal window is
 * never treated as proof of full output because the frame's byte length and SHA-256 are verified
 * by the adapter parser.
 */

import { createHash } from "node:crypto";
import { appendFileSync, readFileSync, writeFileSync, writeSync } from "node:fs";

const OSC_END = "\u001b\\";
const PASTE_START = Buffer.from("\u001b[200~");
const PASTE_END = Buffer.from("\u001b[201~");
const QUIET_MS = 2_000;
const CLEAR = "\u001b[3J\u001b[H\u001b[2J";

const osc = (state) => writeSync(1, `\u001b]7501;state=${state}${OSC_END}`);
const say = (text) => writeSync(1, text);

function normalize(text) {
  return Buffer.isBuffer(text) ? text.toString("utf8") : String(text);
}

function readTerminalPrompt() {
  const stdin = process.stdin;
  stdin.setRawMode(true);
  stdin.resume();
  return new Promise((resolve) => {
    let buffer = Buffer.alloc(0);
    let quiet = null;
    const finish = (part) => {
      if (quiet !== null) clearTimeout(quiet);
      stdin.off("data", onData);
      stdin.off("end", onEnd);
      stdin.setRawMode(false);
      stdin.pause();
      say("\u001b[?2004l");
      resolve(normalize(part).trim());
    };
    const onEnd = () => finish(buffer);
    const onData = (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      const start = buffer.indexOf(PASTE_START);
      if (start !== -1) {
        if (quiet !== null) {
          clearTimeout(quiet);
          quiet = null;
        }
        const end = buffer.indexOf(PASTE_END, start + PASTE_START.length);
        if (end !== -1) {
          finish(buffer.subarray(start + PASTE_START.length, end));
          return;
        }
      } else {
        if (quiet !== null) clearTimeout(quiet);
        quiet = setTimeout(() => finish(buffer), QUIET_MS);
      }
    };
    stdin.on("data", onData);
    stdin.on("end", onEnd);
  });
}

async function readPrompt() {
  if (process.stdin.isTTY) {
    say("\u001b[?2004h");
    osc("idle");
    return await readTerminalPrompt();
  }
  osc("idle");
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
  return normalize(Buffer.concat(chunks)).trim();
}

function frame(body) {
  const bytes = Buffer.from(body, "utf8");
  const digest = createHash("sha256").update(bytes).digest("hex");
  return (
    `ARGOS_V2_RESULT_BEGIN bytes=${String(bytes.byteLength)} sha256=${digest}\n` +
    `${body}\nARGOS_V2_RESULT_END\n`
  );
}

async function main() {
  let prompt;
  try {
    prompt = await readPrompt();
  } catch (error) {
    writeSync(2, `hc-worker: ${error instanceof Error ? error.message : String(error)}\n`);
    return 2;
  }
  osc("working");
  let body = null;
  const w12Writer = /^W12-WRITER\s+marker=(\S+)\s+ledger=(\S+)$/u.exec(prompt);
  const w12Reader = /^W12-READER\s+marker=(\S+)$/u.exec(prompt);
  const review = /^Review\s+(.+?)\s+for:\s*(.*)$/isu.exec(prompt);
  if (w12Writer) {
    const markerPath = w12Writer[1];
    const ledgerPath = w12Writer[2];
    appendFileSync(ledgerPath, "writer-launch\n", { mode: 0o600 });
    try {
      writeFileSync(markerPath, "written-once\n", { flag: "wx", mode: 0o600 });
      body = JSON.stringify({ written: true });
    } catch {
      body = JSON.stringify({ written: false });
    }
  } else if (w12Reader) {
    let marker = "";
    try {
      marker = readFileSync(w12Reader[1], "utf8");
    } catch {
      marker = "";
    }
    body = JSON.stringify({ marker });
  } else if (/\bcall\s+one\b/iu.test(prompt)) {
    body = JSON.stringify({ step: 1, ok: true });
  } else if (/\bcall\s+two\b/iu.test(prompt)) {
    body = JSON.stringify({ step: 2, ok: true });
  } else if (review) {
    const area = review[1].trim();
    const blocked = /billing|risk|blocked/iu.test(area);
    body = JSON.stringify({ blocked, summary: `${area}:${blocked ? "risk" : "ok"}` });
  } else if (prompt.trim().length > 0) {
    // Planner prompt in the §2 review workflow is the goal text itself.
    let areas;
    if (/zero|nothing/iu.test(prompt)) areas = [];
    else if (/blocked|risk/iu.test(prompt)) areas = ["login", "billing"];
    else if (/failure|fail/iu.test(prompt)) areas = ["good", "bad"];
    else areas = ["login", "session"];
    body = JSON.stringify({ areas });
  }
  if (body === null) {
    writeSync(2, "hc-worker: expected Call one/Call two or a review prompt\n");
    osc("done");
    return 2;
  }
  say(CLEAR);
  say(frame(body));
  osc("done");
  return 0;
}

main().then(
  (code) => process.exit(code),
  (error) => {
    writeSync(2, `hc-worker: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(2);
  },
);
