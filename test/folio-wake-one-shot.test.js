import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { runWakeHook } from "../src/hooks.js";
import { isOneShotCommand, isOneShotRun, processArgs, splitWindowsCommandLine } from "../src/one-shot-run.js";
import { SessionStore } from "../src/session-store.js";

// Issue #77: Claude Code runs the `asyncRewake` Stop hook of a `claude -p "<prompt>"` run in the
// foreground, so a wake hook that waits there keeps the run alive until its 24-hour timeout.

const CLI = fileURLToPath(new URL("../bin/folio-axi.js", import.meta.url));

test("a one-shot run is print mode without a stream of prompts", () => {
  const cases = /** @type {[boolean, string[]][]} */ ([
    [true, ["-p", "hi"]],
    [true, ["--print", "hi"]],
    [true, ["hi", "--model", "haiku", "-p"]],
    [true, ["-cp", "hi"]],
    [true, ["-p", "hi", "--output-format", "stream-json"]],
    [true, ["-p", "--input-format", "text"]],
    [true, ["-p", "explain --input-format stream-json"]],
    [false, ["-p", "--input-format", "stream-json"]],
    [false, ["--print", "--input-format=stream-json"]],
    [false, ["--input-format", "stream-json", "--permission-prompt-tool=stdio"]],
    [false, []],
    [false, ["explain the -p flag"]],
    [false, ["--plugin-dir", "x", "--permission-mode", "plan"]],
    [false, ["--", "-p"]],
  ]);
  for (const [expected, args] of cases) {
    assert.equal(isOneShotCommand(["claude", ...args]), expected, args.join(" "));
  }
  // Without a terminal, `claude "<prompt>" > out.txt` ends with its turn too, print flag or not.
  assert.equal(isOneShotCommand(["claude", "hi"], { unattended: true }), true);
  assert.equal(isOneShotCommand(["claude", "--input-format", "stream-json"], { unattended: true }), false);
});

test("a Windows command line splits into its arguments, quotes and escaped quotes included", () => {
  const split = (/** @type {string} */ line) => splitWindowsCommandLine(line);
  assert.deepEqual(split(String.raw`"C:\Program Files\claude.exe" -p "say hi"`), [
    String.raw`C:\Program Files\claude.exe`,
    "-p",
    "say hi",
  ]);
  assert.ok(isOneShotCommand(split(String.raw`claude.exe "a \"quoted\" word" -p`)));
  assert.ok(isOneShotCommand(split(String.raw`claude.exe --add-dir C:\work\ -p hi`)));
  assert.ok(isOneShotCommand(split(String.raw`claude.exe --add-dir "C:\my work\\" -p hi`)));
  assert.ok(isOneShotCommand(split(`claude.exe -p "use --input-format stream-json"`)));
  assert.ok(!isOneShotCommand(split(`claude.exe "what does -p do"`)));
  assert.ok(!isOneShotCommand(split(`claude.exe -p "--input-format" "stream-json"`)));
});

test("an attended session waits without its command line being read; any other is read, and doubt means no wait", async () => {
  const oneShot = async () => ["claude", "-p", "hi"];
  const stream = async () => ["claude", "-p", "--input-format", "stream-json"];
  const unread = async () => assert.fail("the command line is not needed");
  const attended = { CLAUDE_CODE_SESSION_ATTENDED: "1", CLAUDE_PID: "42" };
  assert.equal(await isOneShotRun(attended, unread), false);
  for (const env of [{ CLAUDE_CODE_SESSION_ATTENDED: "0", CLAUDE_PID: "42" }, { CLAUDE_PID: "42" }]) {
    assert.equal(await isOneShotRun(env, oneShot), true);
    assert.equal(await isOneShotRun(env, stream), false);
    assert.equal(await isOneShotRun(env, async () => []), true, "nothing read");
    assert.equal(await isOneShotRun(env, () => Promise.reject(new Error("denied"))), true, "not readable");
  }
  const bare = async () => ["claude", "hi"];
  assert.equal(await isOneShotRun({ CLAUDE_CODE_SESSION_ATTENDED: "0", CLAUDE_PID: "42" }, bare), true);
  assert.equal(await isOneShotRun({ CLAUDE_PID: "42" }, bare), false);
  assert.equal(await isOneShotRun({}), true, "no process to look at");
  assert.equal(await isOneShotRun({ CLAUDE_PID: "1; whoami" }), true, "not a process id");
});

test("the wake hook asks about the run only when the session owns a page, and never waits in a one-shot run", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "folio-one-shot-"));
  try {
    const page = { key: "a", file: path.join(dir, "a.html"), status: "open", owner_session_id: "s1", prompts: [] };
    const run = async (/** @type {any[]} */ sessions, /** @type {boolean} */ oneShot) => {
      const calls = { asked: 0, waits: 0 };
      const lines = /** @type {string[]} */ ([]);
      const result = await runWakeHook({
        input: { session_id: "s1" },
        env: {},
        stateDirectory: dir,
        readSessions: async () => sessions,
        isOneShot: async () => {
          calls.asked += 1;
          return oneShot;
        },
        waitForFeedback: async () => {
          calls.waits += 1;
          return { status: "superseded" };
        },
        take: async () => assert.fail("nothing to take"),
        log: (line) => lines.push(line),
      });
      assert.equal(result.exitCode, 0);
      return { ...calls, lines };
    };
    assert.deepEqual(await run([], true), { asked: 0, waits: 0, lines: [] });
    const stopped = await run([page], true);
    assert.deepEqual([stopped.asked, stopped.waits], [1, 0]);
    assert.match(stopped.lines.join("\n"), /one-shot/, "the trail says why nothing waited");
    const waited = await run([page], false);
    assert.deepEqual([waited.asked, waited.waits], [1, 1]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// The hook process against a real parent command line, read the way this platform reads it.
async function withHook(fn) {
  const dir = await mkdtemp(path.join(tmpdir(), "folio-one-shot-live-"));
  const page = path.join(dir, "page.html");
  await writeFile(page, "<!doctype html><title>t</title><p>x</p>");
  const fakeClaude = path.join(dir, "claude.mjs");
  await writeFile(fakeClaude, 'process.stdout.write("up"); setInterval(() => {}, 1000);');
  await new SessionStore(path.join(dir, "state.json")).upsertSession(page, "http://127.0.0.1:1/session/x", {
    ownerSessionId: "sess-p",
  });
  let waits = 0;
  const server = http.createServer((req, res) => {
    if (req.url?.startsWith("/api/agent-wait?")) waits += 1;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ status: "superseded" }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = /** @type {import("node:net").AddressInfo} */ (server.address()).port;
  const children = /** @type {import("node:child_process").ChildProcess[]} */ ([]);
  const claude = async (/** @type {string[]} */ args) => {
    const child = spawn(process.execPath, [fakeClaude, ...args], { stdio: ["ignore", "pipe", "ignore"] });
    children.push(child);
    await once(/** @type {import("node:stream").Readable} */ (child.stdout), "data");
    return String(child.pid);
  };
  const hook = async (/** @type {Record<string, string>} */ claudeEnv) => {
    waits = 0;
    const child = spawn(process.execPath, [CLI, "hook", "wake"], {
      cwd: dir,
      env: {
        ...process.env,
        CLAUDE_CODE_SESSION_ATTENDED: "",
        CLAUDE_PID: "",
        FOLIO_AXI_STATE_DIR: dir,
        FOLIO_AXI_PORT: String(port),
        FOLIO_AXI_WAKE_HOOK: "",
        ...claudeEnv,
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    children.push(child);
    let output = "";
    child.stdout.on("data", (chunk) => (output += chunk));
    child.stderr.on("data", (chunk) => (output += chunk));
    child.stdin.end(JSON.stringify({ hook_event_name: "Stop", session_id: "sess-p", cwd: dir }));
    const [code] = await once(child, "close");
    assert.equal(code, 0, output);
    assert.equal(output, "", "a hook that wakes nobody prints nothing");
    return waits;
  };
  try {
    await fn({ dir, claude, hook });
  } finally {
    for (const child of children) if (child.exitCode === null) child.kill();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await rm(dir, { recursive: true, force: true, maxRetries: 10 });
  }
}

test("the arguments of a running process are read whole", { timeout: 60_000 }, async () => {
  await withHook(async ({ claude }) => {
    const pid = await claude(["-p", "sửa “tiêu đề” and keep --input-format stream-json"]);
    const args = await processArgs(pid);
    assert.ok(args.includes("-p"), args.join("|"));
    assert.ok(isOneShotCommand(args) || process.platform === "darwin", args.join("|"));
  });
});

test("the wake hook of a claude -p run leaves at once, and every other run keeps it", { timeout: 60_000 }, async () => {
  await withHook(async ({ dir, claude, hook }) => {
    const secret = "prompt-text-that-stays-private";
    assert.equal(await hook({ CLAUDE_PID: await claude(["-p", secret]) }), 0);
    assert.equal(await hook({ CLAUDE_CODE_SESSION_ATTENDED: "0", CLAUDE_PID: await claude(["--print", secret]) }), 0);
    assert.equal(await hook({ CLAUDE_PID: await claude(["-p", "--input-format", "stream-json"]) }), 1);
    assert.equal(await hook({ CLAUDE_PID: await claude(["-p", "--input-format=stream-json"]) }), 1);
    assert.equal(await hook({ CLAUDE_PID: await claude([]) }), 1, "no print flag");
    assert.equal(await hook({ CLAUDE_CODE_SESSION_ATTENDED: "0", CLAUDE_PID: await claude([secret]) }), 0);
    assert.equal(await hook({ CLAUDE_CODE_SESSION_ATTENDED: "1" }), 1, "the desktop app or a terminal");
    assert.equal(await hook({}), 0, "no process to look at");
    const trail = await readFile(path.join(dir, "wake-hook.log"), "utf8");
    assert.match(trail, /one-shot/);
    assert.ok(!trail.includes(secret), "the command line holds the user's prompt and is never logged");
  });
});
