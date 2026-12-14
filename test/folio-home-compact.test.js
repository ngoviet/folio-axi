import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  createHomeOutput,
  HOME_RECENT_DAYS,
  HOME_ROW_LIMIT,
  POLL_WAKE_PATH_RULES,
  selectHomeSessions,
} from "../src/cli.js";
import { playbookIds } from "../src/playbooks.js";

// Folio: a bare `folio-axi` printed about 11,000 characters in a folder with one page and far more
// in a busy project, most of it the help block `--help` repeats and one row per old page. The home
// view now lists the pages that matter and the few next steps; `--help` keeps the full text.

const CLI = fileURLToPath(new URL("../bin/folio-axi.js", import.meta.url));
const DAY = 24 * 60 * 60 * 1000;

function runCli(args, { cwd, env }) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });
}

const page = (name, ageDays, extra = {}) => ({
  key: name,
  file: `/project/.folio/${name}.html`,
  status: "open",
  url: `http://127.0.0.1:4388/session/${name}`,
  pending_prompts: 0,
  updated_at: new Date(Date.UTC(2026, 10, 21) - ageDays * DAY).toISOString(),
  ...extra,
});
const NOW = Date.UTC(2026, 10, 21);

test("the home view keeps pages with feedback waiting and pages used this week, newest first", () => {
  const sessions = [
    page("old", 30),
    page("yesterday", 1),
    page("old-waiting", 40, { pending_prompts: 2 }),
    page("today", 0),
    page("old-unacked", 50, { unacked_delivery: { id: "d", prompts: [{ prompt: "x" }] } }),
    page("edge", HOME_RECENT_DAYS - 0.5),
    page("just-out", HOME_RECENT_DAYS + 0.5),
    page("undated", 0, { updated_at: undefined }),
  ];
  const { shown, hidden } = selectHomeSessions(sessions, { now: NOW });
  assert.deepEqual(
    shown.map((session) => session.key),
    ["old-waiting", "old-unacked", "today", "yesterday", "edge"],
  );
  assert.equal(hidden, 3);

  const everything = selectHomeSessions(sessions, { now: NOW, all: true });
  assert.equal(everything.shown.length, sessions.length);
  assert.equal(everything.hidden, 0);
});

test("the home view is capped, and says how many pages it left out", () => {
  const sessions = Array.from({ length: 25 }, (_, index) => page(`p${index}`, index * 0.1));
  const { shown, hidden } = selectHomeSessions(sessions, { now: NOW });
  assert.equal(shown.length, HOME_ROW_LIMIT);
  assert.equal(shown[0].key, "p0");
  assert.equal(hidden, 25 - HOME_ROW_LIMIT);
});

test("the compact home output carries only the next steps and points at --help for the rest", () => {
  const session = { ...page("report", 0), listener: "none" };
  const output = createHomeOutput({ bin: "folio-axi", sessions: [session], compact: true });
  assert.deepEqual(Object.keys(output), ["bin", "description", "sessions", "help"]);
  assert.deepEqual(output.sessions, [
    { file: session.file, status: "open", url: session.url, pending_prompts: 0, listener: "none" },
  ]);
  assert.ok(output.help.length <= 5, `help has ${output.help.length} items`);
  assert.ok(output.help.some((item) => item.includes("`folio-axi <html-file>`") && item.includes("`.folio/`")));
  assert.ok(output.help.some((item) => item.includes("`folio-axi --help`")));
  const playbook = output.help.find((item) => item.includes("folio-axi playbook <playbook_id>"));
  for (const id of playbookIds()) assert.ok(playbook.includes(id), id);

  // Wake-path guidance is the rule text itself, never a paraphrase of it.
  const poll = output.help.find((item) => item.includes("`folio-axi poll <html-file>`"));
  assert.ok(poll.includes(POLL_WAKE_PATH_RULES[0]));
  assert.ok(poll.includes(POLL_WAKE_PATH_RULES[1]));
  assert.ok(poll.includes(POLL_WAKE_PATH_RULES[2]));
  assert.doesNotMatch(poll, /Codex/);
  const codex = createHomeOutput({ bin: "folio-axi", sessions: [], compact: true, agent: "codex" });
  assert.match(codex.help.join(" "), /Codex detected/);

  assert.ok(JSON.stringify(output).length < 3000, `compact home is ${JSON.stringify(output).length} characters`);
});

test("the compact home output counts what it does not list and says how to see it", () => {
  const output = createHomeOutput({ bin: "folio-axi", sessions: [], compact: true, hidden: 47, elsewhere: 12 });
  assert.equal(output.sessions_not_shown, 47);
  assert.equal(output.sessions_elsewhere, 12);
  assert.ok(output.help.some((item) => item.includes("`folio-axi --all`")));

  const nothingHidden = createHomeOutput({ bin: "folio-axi", sessions: [], compact: true });
  assert.equal("sessions_not_shown" in nothingHidden, false);
  assert.ok(!nothingHidden.help.some((item) => item.includes("--all")));
});

test("the full home output, which --help prints, is unchanged", () => {
  const output = createHomeOutput({ bin: "folio-axi", sessions: [], includeSessions: false });
  assert.ok(Array.isArray(output.visual_guidance) && output.visual_guidance.length > 0);
  assert.ok(Array.isArray(output.playbooks) && output.playbooks.length > 0);
  assert.equal(output.help.length, 14);
});

async function freePort() {
  const probe = createServer();
  await new Promise((resolve) => probe.listen({ port: 0, host: "127.0.0.1" }, () => resolve(undefined)));
  const { port } = /** @type {{ port: number }} */ (probe.address());
  await new Promise((resolve) => probe.close(() => resolve(undefined)));
  return port;
}

test("a bare folio-axi stays short; --all lists every page and --help keeps the full guidance", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "folio-home-"));
  try {
    const stateDir = path.join(dir, "state");
    const one = path.join(dir, "one");
    const many = path.join(dir, "many");
    for (const folder of [stateDir, one, many]) await mkdir(folder);
    const sessions = {};
    const add = async (file, ageDays, pending = 0) => {
      await writeFile(file, "<!doctype html><p>x</p>");
      const canonical = await realpath(file);
      const key = createHash("sha256").update(canonical).digest("hex").slice(0, 16);
      sessions[key] = {
        key,
        file: canonical,
        url: `http://127.0.0.1:4388/session/${key}`,
        status: pending ? "feedback" : "open",
        pending_prompts: pending,
        prompts: Array.from({ length: pending }, (_, index) => ({ prompt: `note ${index}` })),
        chat: [],
        delivery_seq: 0,
        updated_at: new Date(Date.now() - ageDays * DAY).toISOString(),
      };
    };
    await add(path.join(one, "report.html"), 0);
    for (let index = 0; index < 57; index++) {
      await add(
        path.join(many, `page-${String(index).padStart(2, "0")}.html`),
        index < 3 ? index : 8 + index,
        index === 40 ? 1 : 0,
      );
    }
    await writeFile(path.join(stateDir, "state.json"), JSON.stringify({ sessions }));
    const env = {
      ...process.env,
      FOLIO_AXI_STATE_DIR: stateDir,
      FOLIO_AXI_PORT: String(await freePort()),
      FOLIO_AXI_HOST: "127.0.0.1",
      FOLIO_AXI_NO_OPEN: "1",
    };

    const single = await runCli([], { cwd: one, env });
    assert.equal(single.status, 0, single.stderr || single.stdout);
    assert.match(single.stdout, /report\.html/);
    assert.match(single.stdout, /sessions_elsewhere: 57/);
    assert.doesNotMatch(single.stdout, /visual_guidance|playbooks\[/);
    assert.ok(single.stdout.length < 3000, `one-page home is ${single.stdout.length} characters`);

    const busy = await runCli([], { cwd: many, env });
    assert.equal(busy.status, 0, busy.stderr || busy.stdout);
    // Three pages used this week and the old one with a note waiting, which comes first.
    assert.match(busy.stdout, /sessions\[4\]/);
    assert.ok(busy.stdout.indexOf("page-40.html") < busy.stdout.indexOf("page-00.html"));
    assert.match(busy.stdout, /sessions_not_shown: 53/);
    assert.match(busy.stdout, /folio-axi --all/);
    assert.doesNotMatch(busy.stdout, /page-30\.html/);

    const all = await runCli(["--all"], { cwd: many, env });
    assert.equal(all.status, 0, all.stderr || all.stdout);
    assert.match(all.stdout, /sessions\[57\]/);
    assert.match(all.stdout, /page-30\.html/);
    assert.doesNotMatch(all.stdout, /sessions_not_shown|visual_guidance/);

    const help = await runCli(["--help"], { cwd: many, env });
    assert.equal(help.status, 0, help.stderr || help.stdout);
    assert.match(help.stdout, /visual_guidance\[/);
    assert.match(help.stdout, /help\[14\]/);
    assert.doesNotMatch(help.stdout, /page-00\.html/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
