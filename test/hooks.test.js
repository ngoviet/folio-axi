import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import {
  agentSessionCwd,
  agentSessionId,
  computeClaudeHookUpdate,
  createSessionStartContext,
  folioHookEntries,
  formatHookFeedback,
  HOOK_CONTEXT_LIMIT,
  installedFolioHooks,
  isInsideDirectory,
  MAX_CONSECUTIVE_STOP_BLOCKS,
  readWakeGuard,
  runHookEvent,
  runWakeHook,
  WAKE_DEADLINE_MARGIN_MS,
  WAKE_HOOK_TIMEOUT_SECONDS,
  writeWakeGuard,
} from "../src/hooks.js";
import { NO_SYMLINKS } from "./helpers/symlinks.js";

const cwd = path.resolve(tmpdir(), "folio-project");
const page = (name, extra = {}) => ({
  key: name,
  file: path.join(cwd, ".folio", `${name}.html`),
  status: "open",
  prompts: [],
  ...extra,
});

async function withStateDir(fn) {
  const dir = await mkdtemp(path.join(tmpdir(), "folio-hooks-"));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("agentSessionId prefers FOLIO_SESSION_ID and rejects unsafe values", () => {
  assert.equal(agentSessionId({ FOLIO_SESSION_ID: "abc-123", CLAUDE_SESSION_ID: "zzz" }), "abc-123");
  assert.equal(agentSessionId({ CLAUDE_SESSION_ID: "zzz" }), "zzz");
  assert.equal(agentSessionId({ FOLIO_SESSION_ID: "a b; rm -rf" }), "");
  assert.equal(agentSessionId({}), "");
});

test("isInsideDirectory keeps sibling directories out", () => {
  assert.equal(isInsideDirectory(path.join(cwd, "a.html"), cwd), true);
  assert.equal(isInsideDirectory(path.join(cwd, "..draft", "a.html"), cwd), true);
  assert.equal(isInsideDirectory(path.dirname(cwd), cwd), false);
  assert.equal(isInsideDirectory(path.join(path.dirname(cwd), "a.html"), cwd), false);
  assert.equal(isInsideDirectory(`${cwd}-other${path.sep}a.html`, cwd), false);
});

test("SessionStart includes child directories whose names start with two dots", () => {
  const session = page("a", { file: path.join(cwd, "..draft", "a.html") });
  const context = createSessionStartContext({ sessions: [session], cwd, sessionId: "s1" });
  assert.match(context, /1 review page/);
  assert.ok(context.includes(path.join("..draft", "a.html")));
});

test("SessionStart context is empty when this directory has no pages", () => {
  const other = { ...page("x"), file: path.resolve(tmpdir(), "elsewhere", "x.html") };
  assert.equal(createSessionStartContext({ sessions: [other], cwd, sessionId: "s1" }), "");
});

test("SessionStart context lists this directory's pages within the size cap", () => {
  const sessions = Array.from({ length: 80 }, (_, i) =>
    page(`page-${i}-${"x".repeat(40)}`, { owner_session_id: i % 2 ? "s1" : "s2", prompts: [{ prompt: "p" }] }),
  );
  sessions.push(page("ended", { status: "ended" }));
  const context = createSessionStartContext({ sessions, cwd, sessionId: "s1" });
  assert.ok(context.length <= HOOK_CONTEXT_LIMIT, `context is ${context.length} chars`);
  assert.match(context, /80 review pages/);
  assert.match(context, /owner: this session/);
  assert.match(context, /owner: another session/);
  // A bare `folio-axi` lists only recent pages, so the rest is behind --all.
  assert.match(context, /more \(run `folio-axi --all`\)/);
  assert.doesNotMatch(context, /ended\.html/);
});

test("formatHookFeedback marks a batch handed out before and never acked as redelivered, like a poll does", () => {
  const response = {
    status: "feedback",
    delivery_id: "d1",
    prompts: [{ prompt: "make it blue", tag: "message" }],
    dom_snapshot: "",
    redelivered: true,
  };
  const again = formatHookFeedback("/p/a.html", response);
  assert.equal(again.complete, true);
  assert.equal(JSON.parse(again.text.split("\n")[1]).redelivered, true);
  assert.match(again.text, /delivered before/i);
  const first = formatHookFeedback("/p/a.html", { ...response, redelivered: undefined });
  assert.doesNotMatch(first.text, /redelivered|delivered before/i);
});

test("formatHookFeedback marks a batch that does not fit as incomplete", () => {
  const response = { status: "feedback", prompts: [{ prompt: "y".repeat(1500), tag: "message" }] };
  const whole = formatHookFeedback("/a.html", response, 5000);
  assert.equal(whole.complete, true);
  assert.match(whole.text, /folio-axi reply "\/a\.html"/);
  const cut = formatHookFeedback("/a.html", response, 600);
  assert.equal(cut.complete, false);
  assert.match(cut.text, /folio-axi poll "\/a\.html"/);
});

// The DOM snapshot is optional context with no size cap of its own. Counting it against the hook
// budget left a big page's batch forever "cut", so it was never acked and every Stop and prompt
// handed the same feedback over again.
test("formatHookFeedback trims an oversized DOM snapshot and keeps the batch complete", () => {
  const snapshot = `<main>${'<p class="row">"line"</p>\n'.repeat(800)}</main>`;
  const response = {
    status: "feedback",
    prompts: [{ prompt: "make the header sticky", tag: "message" }],
    artifact_failures: [{ kind: "asset", url: "logo.png" }],
    dom_snapshot: snapshot,
  };
  const result = formatHookFeedback("/a.html", response, 9000);
  assert.equal(result.complete, true);
  assert.ok(result.text.length <= 9000, String(result.text.length));
  const payload = JSON.parse(result.text.split("\n")[1]);
  assert.deepEqual(payload.prompts, response.prompts);
  assert.deepEqual(payload.artifact_failures, response.artifact_failures);
  assert.ok(payload.dom_snapshot.length < snapshot.length);
  assert.ok(payload.dom_snapshot.endsWith("[snapshot trimmed]"));
  assert.match(result.text, /folio-axi reply "\/a\.html"/);

  const prompts = formatHookFeedback("/a.html", { ...response, prompts: [{ prompt: "y".repeat(9000) }] }, 9000);
  assert.equal(prompts.complete, false, "prompts themselves are never trimmed");
});

test("a cut batch never ends in half an emoji", () => {
  // The budget counts UTF-16 code units, so for one of two neighbouring lengths the cut falls inside a pair.
  for (const pad of ["", "y"]) {
    const response = { status: "feedback", prompts: [{ prompt: pad + "\u{1F327}".repeat(1000) }] };
    const cut = formatHookFeedback("/a.html", response, 900);
    assert.equal(cut.complete, false);
    assert.ok(cut.text.length <= 900);
    assert.equal(cut.text.isWellFormed(), true, `pad ${pad.length}`);
    assert.match(cut.text, /\[cut\] Run/);
  }
});

test("a trimmed DOM snapshot never ends in half an emoji", () => {
  for (const pad of ["", "y"]) {
    const response = {
      status: "feedback",
      prompts: [{ prompt: "make the header sticky" }],
      // The escaped quote changes how far the trim backs off; without it the retry always lands between pairs.
      dom_snapshot: `${pad}"${"\u{1F327}".repeat(1000)}`,
    };
    const result = formatHookFeedback("/a.html", response, 1200);
    assert.equal(result.complete, true);
    assert.ok(result.text.length <= 1200);
    const payload = JSON.parse(result.text.split("\n")[1]);
    assert.deepEqual(payload.prompts, response.prompts);
    assert.match(payload.dom_snapshot, /\u{1F327}\[snapshot trimmed\]$/u);
    assert.equal(payload.dom_snapshot.isWellFormed(), true, `pad ${pad.length}`);
  }
});

test("hook commands quote paths and retain the complete recovery line", () => {
  const file = `C:\\work\\${"long directory ".repeat(20)}my page.html`;
  const quoted = `"${file.replaceAll("\\", "\\\\")}"`;
  const response = { status: "feedback", prompts: [{ prompt: "y".repeat(3000) }] };
  const whole = formatHookFeedback(file, response, 6000);
  assert.ok(whole.text.includes(`folio-axi reply ${quoted} --agent-reply`));
  const cut = formatHookFeedback(file, response, 600);
  assert.equal(cut.complete, false);
  assert.ok(cut.text.length <= 600);
  assert.ok(cut.text.endsWith(`[cut] Run \`folio-axi poll ${quoted}\` to read the whole batch.`));
  const tooSmall = formatHookFeedback(file, response, 100);
  assert.equal(tooSmall.complete, false);
  assert.ok(tooSmall.text.length <= 100);
});

test("Stop blocks with the owner's waiting feedback and acks only complete batches", async () => {
  await withStateDir(async (stateDirectory) => {
    const sessions = [
      page("mine", { owner_session_id: "s1", prompts: [{ prompt: "fix the header" }] }),
      page("theirs", { owner_session_id: "s2", prompts: [{ prompt: "not for s1" }] }),
    ];
    const polled = [];
    const result = await runHookEvent("stop", {
      input: { session_id: "s1", cwd },
      env: {},
      stateDirectory,
      readSessions: async () => sessions,
      pollOnce: async (file) => {
        polled.push(file);
        return { status: "feedback", prompts: [{ prompt: "fix the header" }], delivery_id: "d1" };
      },
    });
    assert.deepEqual(polled, [sessions[0].file]);
    const output = JSON.parse(result.output);
    assert.equal(output.decision, "block");
    assert.match(output.reason, /fix the header/);
    assert.deepEqual(result.acks, [{ key: "mine", deliveryId: "d1" }]);
  });
});

test("Stop stops blocking after the consecutive limit and can be turned off", async () => {
  await withStateDir(async (stateDirectory) => {
    const sessions = [page("mine", { owner_session_id: "s1", prompts: [{ prompt: "again" }] })];
    const options = {
      input: { session_id: "s1", cwd },
      env: {},
      stateDirectory,
      readSessions: async () => sessions,
      pollOnce: async () => ({ status: "feedback", prompts: [{ prompt: "again" }], delivery_id: "d" }),
    };
    for (let i = 0; i < MAX_CONSECUTIVE_STOP_BLOCKS; i++) {
      assert.notEqual((await runHookEvent("stop", options)).output, "");
    }
    assert.equal((await runHookEvent("stop", options)).output, "");
    const counters = JSON.parse(await readFile(path.join(stateDirectory, "hook-stop.json"), "utf8"));
    assert.equal(counters.s1, undefined);

    assert.equal((await runHookEvent("stop", { ...options, env: { FOLIO_AXI_STOP_HOOK: "0" } })).output, "");
  });
});

// Without a stored count the consecutive limit cannot hold, so an unwritable counter must let the
// agent stop rather than block forever. The feedback stays queued for `folio-axi poll`.
test("Stop does not block when it cannot record the block", async () => {
  await withStateDir(async (stateDirectory) => {
    await mkdir(path.join(stateDirectory, "hook-stop.json"));
    const result = await runHookEvent("stop", {
      input: { session_id: "s1", cwd },
      env: {},
      stateDirectory,
      readSessions: async () => [page("mine", { owner_session_id: "s1", prompts: [{ prompt: "again" }] })],
      pollOnce: async () => ({ status: "feedback", prompts: [{ prompt: "again" }], delivery_id: "d" }),
    });
    assert.equal(result.output, "");
    assert.deepEqual(result.acks, [], "nothing is acked when nothing was shown");
  });
});

test("Stop skips a page whose poll is already listening", async () => {
  await withStateDir(async (stateDirectory) => {
    const result = await runHookEvent("stop", {
      input: { session_id: "s1", cwd },
      env: {},
      stateDirectory,
      readSessions: async () => [page("mine", { owner_session_id: "s1", prompts: [{ prompt: "x" }] })],
      pollOnce: async () => {
        throw Object.assign(new Error("listener active"), { code: "LISTENER_ACTIVE" });
      },
    });
    assert.equal(result.output, "");
  });
});

test("UserPromptSubmit adds waiting feedback as additional context", async () => {
  await withStateDir(async (stateDirectory) => {
    const result = await runHookEvent("prompt-submit", {
      input: { session_id: "s1", cwd },
      env: {},
      stateDirectory,
      readSessions: async () => [page("mine", { owner_session_id: "s1", prompts: [{ prompt: "make it blue" }] })],
      pollOnce: async () => ({ status: "feedback", prompts: [{ prompt: "make it blue" }], delivery_id: "d2" }),
    });
    const output = JSON.parse(result.output);
    assert.equal(output.hookSpecificOutput.hookEventName, "UserPromptSubmit");
    assert.match(output.hookSpecificOutput.additionalContext, /make it blue/);
  });
});

test("SessionStart finds pages when the cwd is a link to the project", { skip: NO_SYMLINKS }, async () => {
  await withStateDir(async (dir) => {
    const project = path.join(dir, "project");
    const link = path.join(dir, "link");
    await mkdir(project);
    await symlink(project, link, "dir");
    const file = path.join(await realpath(project), "page.html");
    const result = await runHookEvent("session-start", {
      input: { cwd: link },
      env: {},
      stateDirectory: dir,
      readSessions: async () => [{ key: "k", file, status: "open", prompts: [] }],
      pollOnce: async () => assert.fail("SessionStart never takes feedback"),
    });
    assert.match(JSON.parse(result.output).hookSpecificOutput.additionalContext, /- page\.html · open/);
  });
});

test("SessionStart writes FOLIO_SESSION_ID to CLAUDE_ENV_FILE", async () => {
  await withStateDir(async (stateDirectory) => {
    const envFile = path.join(stateDirectory, "env.sh");
    const result = await runHookEvent("session-start", {
      input: { session_id: "s9", cwd },
      env: { CLAUDE_ENV_FILE: envFile },
      stateDirectory,
      readSessions: async () => [],
      pollOnce: async () => assert.fail("SessionStart never takes feedback"),
    });
    assert.equal(result.output, "");
    const written = await readFile(envFile, "utf8");
    assert.match(written, /^export FOLIO_SESSION_ID=s9\n/);
    // Folio: the session folder names the project of a page outside any project.
    assert.match(written, /export FOLIO_SESSION_CWD=/);
  });
});

// On Windows `bash` on PATH can be WSL's launcher, which hangs here; use Git Bash, as Claude Code does.
const GIT_BASH = "C:\\Program Files\\Git\\bin\\bash.exe";
const BASH = process.platform === "win32" ? (existsSync(GIT_BASH) ? GIT_BASH : "") : "bash";

test(
  "SessionStart's FOLIO_SESSION_CWD survives the shell for any folder name",
  { skip: !BASH && "no Git Bash" },
  async () => {
    await withStateDir(async (stateDirectory) => {
      const envFile = path.join(stateDirectory, "env.sh");
      const folder = path.join(stateDirectory, "it's a $HOME `x` folder");
      await runHookEvent("session-start", {
        input: { session_id: "s9", cwd: folder },
        env: { CLAUDE_ENV_FILE: envFile },
        stateDirectory,
        readSessions: async () => [],
        pollOnce: async () => assert.fail("SessionStart never takes feedback"),
      });
      // Claude Code sources this file in bash before each command.
      const sourced = spawnSync(BASH, ["-c", 'source "$1" && printf %s "$FOLIO_SESSION_CWD"', "bash", envFile], {
        encoding: "utf8",
        timeout: 15_000,
      });
      assert.equal(sourced.status, 0, sourced.stderr);
      assert.equal(sourced.stdout, folder);
    });
  },
);

// Claude Code hands the env file's variables to a PowerShell tool call only when every line is a
// plain assignment: `export NAME=value`, the value a mix of unquoted safe characters, single-quoted
// text, and double-quoted text whose `$`, backtick and `"` are escaped. One other line and
// PowerShell gets none of them, FOLIO_SESSION_ID included.
const PLAIN_ASSIGNMENT = /^export [A-Za-z_][A-Za-z0-9_]*=(?:[A-Za-z0-9_@%+=:,./-]+|'[^']*'|"(?:[^"$`\\]|\\[$`"])*")*$/;

test("every line SessionStart writes to CLAUDE_ENV_FILE is a plain assignment", async () => {
  await withStateDir(async (stateDirectory) => {
    for (const name of ["plain", "it's a $HOME `x` folder", 'a "quoted" name', "Báo cáo tháng 11"]) {
      const envFile = path.join(stateDirectory, "env.sh");
      await rm(envFile, { force: true });
      await runHookEvent("session-start", {
        input: { session_id: "s9", cwd: path.join(stateDirectory, name) },
        env: { CLAUDE_ENV_FILE: envFile },
        stateDirectory,
        readSessions: async () => [],
        pollOnce: async () => assert.fail("SessionStart never takes feedback"),
      });
      const lines = (await readFile(envFile, "utf8")).split("\n").filter(Boolean);
      assert.ok(lines.length >= 2, lines.join(" | "));
      for (const line of lines) assert.match(line, PLAIN_ASSIGNMENT, `not a plain assignment: ${line}`);
    }
  });
});

test("SessionStart also writes the session folder in a form a PowerShell tool call receives", async () => {
  await withStateDir(async (stateDirectory) => {
    const envFile = path.join(stateDirectory, "env.sh");
    const folder = path.join(stateDirectory, "Báo cáo tháng 11", "it's here");
    await runHookEvent("session-start", {
      input: { session_id: "s9", cwd: folder },
      env: { CLAUDE_ENV_FILE: envFile },
      stateDirectory,
      readSessions: async () => [],
      pollOnce: async () => assert.fail("SessionStart never takes feedback"),
    });
    const written = await readFile(envFile, "utf8");
    const encoded = /^export FOLIO_SESSION_CWD_HEX=(.*)$/m.exec(written)?.[1] ?? "";
    // PowerShell drops a value holding a slash or backslash; only these characters are safe unquoted.
    assert.match(encoded, /^[A-Za-z0-9_@%+=:,.-]+$/);
    assert.equal(agentSessionCwd({ FOLIO_SESSION_CWD_HEX: encoded }), folder);
    // Bash still gets the readable variable.
    assert.match(written, /^export FOLIO_SESSION_CWD=/m);
  });
});

test("agentSessionCwd prefers the plain variable, then the encoded one, and refuses a bad value", () => {
  const folder = path.resolve(tmpdir(), "folio séssion");
  const hex = Buffer.from(folder, "utf8").toString("hex");
  assert.equal(agentSessionCwd({ FOLIO_SESSION_CWD: "/from/bash", FOLIO_SESSION_CWD_HEX: hex }), "/from/bash");
  assert.equal(agentSessionCwd({ FOLIO_SESSION_CWD: "", FOLIO_SESSION_CWD_HEX: hex }), folder);
  assert.equal(agentSessionCwd({ FOLIO_SESSION_CWD_HEX: hex.toUpperCase() }), folder);
  assert.equal(agentSessionCwd({}), "");
  assert.equal(agentSessionCwd({ FOLIO_SESSION_CWD_HEX: "not-hex" }), "");
  assert.equal(agentSessionCwd({ FOLIO_SESSION_CWD_HEX: `${hex}0` }), "", "an odd number of digits");
  assert.equal(agentSessionCwd({ FOLIO_SESSION_CWD_HEX: Buffer.from("relative/dir").toString("hex") }), "");
  assert.equal(agentSessionCwd({ FOLIO_SESSION_CWD_HEX: "fffe" }), "", "not UTF-8");
});

test("computeClaudeHookUpdate replaces Folio hook commands only", () => {
  const mine = { hooks: [{ type: "command", command: "echo hi" }] };
  const legacy = { hooks: [{ type: "command", command: "folio-axi" }] };
  const stale = { hooks: [{ type: "command", command: "old/path/folio-axi hook stop" }] };
  const [updated, changed] = computeClaudeHookUpdate({ hooks: { SessionStart: [mine, legacy], Stop: [stale] } });
  assert.equal(changed, true);
  assert.deepEqual(updated.hooks.SessionStart, [mine, legacy, folioHookEntries().SessionStart]);
  assert.deepEqual(updated.hooks.Stop, [folioHookEntries().Stop]);
  const [, again] = computeClaudeHookUpdate(updated);
  assert.equal(again, false);
});

test("hook setup preserves unrelated commands and group settings", () => {
  const other = { type: "command", command: "my-check" };
  const mixed = { matcher: "*", hooks: [{ type: "command", command: "folio-axi hook stop" }, other] };
  const legacy = { hooks: [{ type: "command", command: "folio-axi hook session-start" }, other] };
  const [updated] = computeClaudeHookUpdate({ hooks: { Stop: [mixed], SessionStart: [legacy] } });
  assert.deepEqual(updated.hooks.Stop[0], { matcher: "*", hooks: [other] });
  assert.deepEqual(updated.hooks.SessionStart[0], { hooks: [other] });
  assert.equal(computeClaudeHookUpdate(updated)[1], false);
});

test("hook setup recognizes only executable invocations", () => {
  const commands = [
    "folio-axi hook stop",
    '"C:\\Program Files\\Folio\\folio-axi.cmd" hook stop',
    'node "C:\\Program Files\\Folio\\folio-axi.js" hook stop',
    "echo folio-axi hook stop",
    "echo folio-axi",
    "folio-axi",
    "other-folio-axi hook stop",
    "node other.js hook stop",
    "folio-axi hook stop && my-check",
    "folio-axi hook stop; my-check",
    "folio-axi hook stop | my-check",
    'node "C:\\Program Files\\Folio\\folio-axi.js" hook stop || my-check',
    "folio-axi hook stop>out.txt",
    "folio-axi hook $(my-check)",
    "folio-axi hook `my-check`",
    "folio-axi hook unknown",
    "folio-axi hook stop extra",
    'node "$(my-check)/folio-axi.js" hook stop',
  ];
  const hooks = commands.map((command) => ({ type: "command", command }));
  const [updated] = computeClaudeHookUpdate({ hooks: { Stop: [{ hooks }] } });
  assert.deepEqual(updated.hooks.Stop[0].hooks, hooks.slice(3));
});

test("hook setup replaces supported events for direct and Node commands", () => {
  for (const [event, argument] of Object.entries({
    SessionStart: "session-start",
    Stop: "stop",
    UserPromptSubmit: "prompt-submit",
  })) {
    const hooks = [
      { type: "command", command: `folio-axi hook ${argument}` },
      { type: "command", command: `node "C:\\Program Files\\Folio\\folio-axi.js" hook ${argument}` },
    ];
    const [updated] = computeClaudeHookUpdate({ hooks: { [event]: [{ hooks }] } });
    assert.deepEqual(updated.hooks[event], [folioHookEntries()[event]]);
  }
});

test("hook preserves structured feedback and does not acknowledge a cut batch", async () => {
  await withStateDir(async (stateDirectory) => {
    const response = {
      status: "feedback",
      delivery_id: "d",
      prompts: [
        {
          prompt: "x".repeat(2100),
          selector: "s".repeat(200),
          text: "a\nb",
          target: { row: 2 },
          attachments: [{ id: "i", path: "/image", name: "name" }],
        },
      ],
      artifact_failures: [{ kind: "fatal", detail: "z".repeat(300) }],
      dom_snapshot: "snapshot",
    };
    const options = {
      input: { session_id: "s1", cwd },
      env: {},
      stateDirectory,
      readSessions: async () => [page("mine", { owner_session_id: "s1", prompts: [{}] })],
      pollOnce: async () => response,
    };
    const result = await runHookEvent("prompt-submit", options);
    const context = JSON.parse(result.output).hookSpecificOutput.additionalContext;
    assert.ok(context.includes(JSON.stringify(response.prompts)));
    assert.ok(context.includes(JSON.stringify(response.artifact_failures)));
    assert.ok(context.includes("snapshot"));
    assert.equal(result.acks.length, 1);
    // A huge snapshot is trimmed, so the batch still lands whole and is acked.
    response.dom_snapshot = "z".repeat(50000);
    const trimmed = await runHookEvent("prompt-submit", options);
    assert.ok(
      JSON.parse(trimmed.output).hookSpecificOutput.additionalContext.includes(JSON.stringify(response.prompts)),
    );
    assert.equal(trimmed.acks.length, 1);
    // Prompts are never trimmed: a batch whose prompts do not fit stays unacked for `poll`.
    response.prompts[0].prompt = "x".repeat(20000);
    const cut = await runHookEvent("prompt-submit", options);
    assert.deepEqual(cut.acks, []);
  });
});

test("switching hooks to the direct node form replaces the PATH form without duplicates", () => {
  const nodeForm = folioHookEntries('node "D:/code/folio-axi/bin/folio-axi.js"');
  const [installed] = computeClaudeHookUpdate({ hooks: {} }, folioHookEntries());
  const [switched, changed] = computeClaudeHookUpdate(installed, nodeForm);
  assert.equal(changed, true);
  for (const event of Object.keys(nodeForm)) assert.deepEqual(switched.hooks[event], [nodeForm[event]]);
  const [back] = computeClaudeHookUpdate(switched, folioHookEntries());
  for (const event of Object.keys(nodeForm)) assert.deepEqual(back.hooks[event], [folioHookEntries()[event]]);
});

const reminderInput = { session_id: "s1", cwd };
const ownedPage = (name, extra = {}) =>
  page(name, { owner_session_id: "s1", delivery_seq: 0, updated_at: new Date().toISOString(), ...extra });
const stopWith = (dir, sessions, keys = new Set()) =>
  runHookEvent("stop", {
    input: reminderInput,
    env: {},
    stateDirectory: dir,
    readSessions: async () => sessions,
    pollOnce: async () => assert.fail("nothing is pending"),
    listeningKeys: async () => keys,
  });

test("Stop asks once for a background poll on an owned page nobody is polling", async () => {
  await withStateDir(async (dir) => {
    const first = JSON.parse((await stopWith(dir, [ownedPage("a")])).output);
    assert.equal(first.decision, "block");
    assert.match(first.reason, /folio-axi poll/);
    assert.match(first.reason, /run_in_background/);
    assert.match(first.reason, /a\.html/);
    assert.equal((await stopWith(dir, [ownedPage("a")])).output, "", "the same page is not asked about twice");
  });
});

test("Stop asks again after a delivery ended the previous poll", async () => {
  await withStateDir(async (dir) => {
    await stopWith(dir, [ownedPage("a")]);
    const next = await stopWith(dir, [ownedPage("a", { delivery_seq: 1 })]);
    assert.equal(JSON.parse(next.output).decision, "block");
  });
});

test("Stop leaves pages alone when a poll is live, or the page is not this session's to watch", async () => {
  await withStateDir(async (dir) => {
    assert.equal((await stopWith(dir, [ownedPage("a")], new Set(["a"]))).output, "");
    assert.equal((await stopWith(dir, [ownedPage("b", { status: "ended" })])).output, "");
    assert.equal((await stopWith(dir, [ownedPage("c", { owner_session_id: "other" })])).output, "");
    const stale = new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString();
    assert.equal((await stopWith(dir, [ownedPage("d", { updated_at: stale })])).output, "");
  });
});

test("Stop never blocks when the reminder guard cannot be written", async () => {
  await withStateDir(async (dir) => {
    const blocked = path.join(dir, "not-a-directory");
    await writeFile(blocked, "x");
    assert.equal((await stopWith(blocked, [ownedPage("a")])).output, "");
    assert.equal((await stopWith(blocked, [ownedPage("a")])).output, "");
  });
});

test("the Stop switch also turns the poll reminder off", async () => {
  await withStateDir(async (dir) => {
    const result = await runHookEvent("stop", {
      input: reminderInput,
      env: { FOLIO_AXI_STOP_HOOK: "0" },
      stateDirectory: dir,
      readSessions: async () => [ownedPage("a")],
      pollOnce: async () => assert.fail("switched off"),
      listeningKeys: async () => new Set(),
    });
    assert.equal(result.output, "");
  });
});

// A reminder block keeps the turn going without a prompt, so no UserPromptSubmit releases the wake
// hook Claude Code started beside that Stop: the Stop hook says the session is busy itself.
test("Stop releases the wake hook as busy only when it blocks to ask for a poll", async () => {
  await withStateDir(async (dir) => {
    /** @type {any[]} */
    const released = [];
    const record = async (/** @type {string} */ sessionId, /** @type {any} */ options) => {
      released.push([sessionId, options]);
    };
    const stop = (/** @type {any[]} */ sessions, keys = new Set(), releaseWait = record) =>
      runHookEvent("stop", {
        input: reminderInput,
        env: {},
        stateDirectory: dir,
        readSessions: async () => sessions,
        pollOnce: async () => assert.fail("nothing is pending"),
        listeningKeys: async () => keys,
        releaseWait,
      });
    assert.equal(JSON.parse((await stop([ownedPage("a")])).output).decision, "block");
    assert.deepEqual(released, [["s1", { busy: true }]]);

    // A Stop that lets the session go idle leaves its wake hook waiting: the safety net stays.
    assert.equal((await stop([ownedPage("a")])).output, "", "already asked about this delivery");
    assert.equal((await stop([ownedPage("b")], new Set(["b"]))).output, "", "a poll listens");
    assert.equal((await stop([ownedPage("c", { owner_session_id: "other" })])).output, "");
    assert.deepEqual(released, [["s1", { busy: true }]]);

    // A release the server does not take never costs the agent its reminder.
    const failing = await stop([ownedPage("d")], new Set(), async () => {
      throw new Error("server is down");
    });
    assert.equal(JSON.parse(failing.output).decision, "block");
  });
});

// Design item 6: SessionEnd tells the server that this agent session is gone, so its pages can
// say so; SessionStart on the same id (a resumed session) takes that back.
const sessionEvent = (event, sessions, { input = /** @type {any} */ (reminderInput), calls = [], env = {} } = {}) =>
  runHookEvent(event, {
    input,
    env,
    stateDirectory: tmpdir(),
    readSessions: async () => sessions,
    pollOnce: async () => assert.fail("session hooks never poll"),
    setAgentSession: async (sessionId, state) => {
      calls.push([sessionId, state]);
    },
  }).then((result) => ({ ...result, calls }));

test("SessionEnd reports the session closed once, and only when it owns a page", async () => {
  const closed = await sessionEvent("session-end", [ownedPage("a"), ownedPage("b", { owner_session_id: "other" })]);
  assert.deepEqual(closed.calls, [["s1", "closed"]]);
  assert.equal(closed.output, "", "SessionEnd prints nothing");
  assert.deepEqual((await sessionEvent("session-end", [ownedPage("b", { owner_session_id: "other" })])).calls, []);
  const already = [ownedPage("a", { owner_closed_at: new Date().toISOString() })];
  assert.deepEqual((await sessionEvent("session-end", already)).calls, []);
  assert.deepEqual((await sessionEvent("session-end", [ownedPage("a")], { input: { cwd } })).calls, []);
});

test("SessionEnd also marks an ended page that still holds feedback nobody read", async () => {
  const ended = (extra) => ownedPage("a", { status: "ended", ...extra });
  assert.deepEqual((await sessionEvent("session-end", [ended({})])).calls, []);
  assert.deepEqual((await sessionEvent("session-end", [ended({ prompts: [{ prompt: "p" }] })])).calls, [
    ["s1", "closed"],
  ]);
});

test("SessionEnd never fails the agent when the report fails", async () => {
  const result = await runHookEvent("session-end", {
    input: reminderInput,
    env: {},
    stateDirectory: tmpdir(),
    readSessions: async () => [ownedPage("a")],
    pollOnce: async () => assert.fail("session hooks never poll"),
    setAgentSession: async () => {
      throw new Error("server is down");
    },
  });
  assert.deepEqual(result, { output: "", acks: [] });
});

test("SessionStart on a resumed session reports it active again", async () => {
  const closedAt = new Date().toISOString();
  const resumed = await sessionEvent("session-start", [ownedPage("a", { owner_closed_at: closedAt })]);
  assert.deepEqual(resumed.calls, [["s1", "active"]]);
  assert.match(JSON.parse(resumed.output).hookSpecificOutput.additionalContext, /owner: this session/);
  assert.deepEqual((await sessionEvent("session-start", [ownedPage("a")])).calls, []);
});

test("SessionStart names a page whose owning session has closed", () => {
  const sessions = [page("a", { owner_session_id: "gone", owner_closed_at: new Date().toISOString() })];
  const context = createSessionStartContext({ sessions, cwd, sessionId: "s1" });
  assert.match(context, /owner: closed session/);
  assert.match(context, /--takeover/);
});

// ---- A1: the wake hook (`folio-axi hook wake`, asyncRewake on Stop) ----

test("hook setup installs the wake hook beside the Stop hook, in the background and with a long timeout", () => {
  const stop = folioHookEntries().Stop.hooks;
  assert.deepEqual(stop[0], { type: "command", command: "folio-axi hook stop", timeout: 30 });
  assert.deepEqual(stop[1], {
    type: "command",
    command: "folio-axi hook wake",
    asyncRewake: true,
    timeout: WAKE_HOOK_TIMEOUT_SECONDS,
  });
  assert.ok(WAKE_HOOK_TIMEOUT_SECONDS * 1000 > WAKE_DEADLINE_MARGIN_MS);
  // An older install (Stop hook only) and a stale wake hook are both replaced by the current group.
  const stale = { hooks: [{ type: "command", command: "old/path/folio-axi hook wake", asyncRewake: true }] };
  const [updated] = computeClaudeHookUpdate({ hooks: { Stop: [stale] } });
  assert.deepEqual(updated.hooks.Stop, [folioHookEntries().Stop]);
  const nodeForm = 'node "D:/code/folio-axi/bin/folio-axi.js"';
  const installed = installedFolioHooks({ hooks: { Stop: [folioHookEntries(nodeForm).Stop] } });
  assert.deepEqual(
    installed.filter((hook) => hook.event === "Stop"),
    [
      { event: "Stop", name: "stop", command: `${nodeForm} hook stop`, entry: "D:/code/folio-axi/bin/folio-axi.js" },
      { event: "Stop", name: "wake", command: `${nodeForm} hook wake`, entry: "D:/code/folio-axi/bin/folio-axi.js" },
    ],
  );
  const stopOnly = installedFolioHooks({ hooks: { Stop: [{ hooks: [folioHookEntries().Stop.hooks[0]] }] } });
  assert.equal(stopOnly.find((hook) => hook.name === "wake")?.command, "", "the Stop hook alone is not the wake hook");
});

/**
 * Runs the wake hook against scripted answers. `waits` are the answers of successive waits (an
 * Error is a connection failure), `takes` maps a file to the answers of successive takes.
 */
/**
 * @param {string} dir
 * @param {{ sessions?: any[] | (() => any[]), waits?: any[], takes?: Record<string, any[]>, env?: Record<string, string>, lifetimeMs?: number }} [options]
 */
async function wake(
  dir,
  { sessions = [ownedPage("a")], waits = [], takes = {}, env = {}, lifetimeMs = WAKE_DEADLINE_MARGIN_MS + 60_000 } = {},
) {
  const calls = {
    waits: /** @type {any[]} */ ([]),
    takes: /** @type {string[]} */ ([]),
    stranded: /** @type {boolean[]} */ ([]),
    sleeps: /** @type {number[]} */ ([]),
    ensured: 0,
    slept: 0,
  };
  const result = await runWakeHook({
    input: { session_id: "s1", cwd },
    env,
    stateDirectory: dir,
    readSessions: async () => (typeof sessions === "function" ? sessions() : sessions),
    waitForFeedback: async (sessionId, options) => {
      calls.waits.push({ sessionId, ...options });
      const next = waits.shift() ?? { status: "superseded" };
      if (next instanceof Error) throw next;
      return next;
    },
    take: async (file, sessionId, { stranded = false } = {}) => {
      assert.equal(sessionId, "s1");
      calls.takes.push(file);
      calls.stranded.push(stranded);
      const queue = takes[file] || [];
      const next = queue.shift() ?? { status: "waiting" };
      if (next instanceof Error) throw next;
      return next;
    },
    ensureServer: async () => {
      calls.ensured += 1;
    },
    sleep: async (ms) => {
      calls.slept += 1;
      calls.sleeps.push(ms);
    },
    lifetimeMs,
  });
  return { ...result, calls };
}

const fileOf = (name) => ownedPage(name).file;
const feedbackFor = (name, extra = {}) => ({
  status: "feedback",
  pages: [{ key: name, file: fileOf(name), prompts: 1, failures: 0, ...extra }],
});
const batch = (prompt, extra = {}) => ({
  status: "feedback",
  delivery_id: `d-${prompt}`,
  prompts: prompt ? [{ prompt, tag: "message" }] : [],
  dom_snapshot: "",
  ...extra,
});

test("the wake hook stays out of the way when it is off, has no session, or the session owns no open page", async () => {
  await withStateDir(async (dir) => {
    for (const env of [
      { FOLIO_AXI_WAKE_HOOK: "0" },
      { FOLIO_AXI_WAKE_HOOK: "off" },
      { FOLIO_AXI_WAKE_HOOK: "false" },
    ]) {
      const off = await wake(dir, { env, waits: [feedbackFor("a")] });
      assert.equal(off.exitCode, 0);
      assert.equal(off.calls.waits.length, 0, "a switched-off hook never waits");
    }
    const noPages = await wake(dir, {
      sessions: [ownedPage("a", { status: "ended" }), ownedPage("b", { owner_session_id: "other" })],
      waits: [feedbackFor("a")],
    });
    assert.deepEqual([noPages.exitCode, noPages.calls.waits.length], [0, 0]);
    const anonymous = await runWakeHook({
      input: { cwd },
      env: {},
      stateDirectory: dir,
      readSessions: async () => [ownedPage("a")],
      waitForFeedback: async () => assert.fail("no session to wake"),
      take: async () => assert.fail("no session to wake"),
    });
    assert.equal(anonymous.exitCode, 0);
  });
});

test("the wake hook takes fresh feedback, hands it over with exit 2 and acks only what fit", async () => {
  await withStateDir(async (dir) => {
    const result = await wake(dir, {
      waits: [feedbackFor("a")],
      takes: { [fileOf("a")]: [batch("make the header blue")] },
    });
    assert.equal(result.exitCode, 2);
    assert.match(result.text, /make the header blue/);
    assert.ok(result.text.includes(fileOf("a")));
    // The answer goes on the page with `reply`, and the background poll is started again: the wake
    // hook is only the safety net behind it.
    assert.match(result.text, /folio-axi reply/);
    assert.match(result.text, /keep `folio-axi poll [^`]+` running as a tracked background task/);
    assert.deepEqual(result.acks, [{ key: "a", deliveryId: "d-make the header blue" }]);
    assert.equal(result.calls.waits[0].sessionId, "s1");
    assert.equal(result.calls.waits[0].promptsOnly, false);
  });
});

test("a page whose batch is stranded is taken as stranded, and the wake says it is a redelivery", async () => {
  await withStateDir(async (dir) => {
    const result = await wake(dir, {
      waits: [feedbackFor("a", { stranded: true })],
      takes: { [fileOf("a")]: [batch("taken before, never acked", { redelivered: true })] },
    });
    assert.equal(result.exitCode, 2);
    assert.deepEqual(result.calls.stranded, [true], "taken as stranded, not as fresh");
    assert.match(result.text, /taken before, never acked/);
    assert.match(result.text, /redelivered/);
    const fresh = await wake(dir, { waits: [feedbackFor("a")], takes: { [fileOf("a")]: [batch("new")] } });
    assert.deepEqual(fresh.calls.stranded, [false]);
  });
});

test("the wake hook waits again when someone else took the feedback first, with the same start", async () => {
  await withStateDir(async (dir) => {
    const result = await wake(dir, {
      waits: [feedbackFor("a"), { status: "timeout" }, feedbackFor("a")],
      takes: { [fileOf("a")]: [{ status: "waiting" }, batch("second")] },
    });
    assert.equal(result.exitCode, 2);
    assert.match(result.text, /second/);
    assert.equal(result.calls.waits.length, 3);
    assert.equal(new Set(result.calls.waits.map((call) => call.startedAt)).size, 1, "one hook, one start time");
  });
});

test("feedback the hook keeps failing to take is retried with a growing pause, not in a tight loop", async () => {
  await withStateDir(async (dir) => {
    const result = await wake(dir, {
      waits: Array.from({ length: 8 }, () => feedbackFor("a")),
      takes: { [fileOf("a")]: Array.from({ length: 8 }, () => new Error("NOT_FOUND")) },
    });
    assert.equal(result.exitCode, 0);
    assert.equal(result.calls.takes.length, 8);
    assert.equal(result.calls.sleeps.length, 8, "a pause after every empty take");
    for (let i = 1; i < result.calls.sleeps.length; i++) {
      assert.ok(result.calls.sleeps[i] >= result.calls.sleeps[i - 1], `pause ${i} does not shrink`);
    }
    assert.ok(result.calls.sleeps[0] >= 250, `first pause ${result.calls.sleeps[0]} ms`);
    assert.ok(Math.max(...result.calls.sleeps) <= 30_000);
    assert.ok(result.calls.sleeps.at(-1) > result.calls.sleeps[0], "the pause grows");
  });
});

test("a take refused by the page (another owner, a poll holding it) is skipped", async () => {
  await withStateDir(async (dir) => {
    const result = await wake(dir, {
      waits: [{ status: "feedback", pages: [...feedbackFor("a").pages, ...feedbackFor("b").pages] }],
      takes: { [fileOf("a")]: [new Error("NOT_OWNER")], [fileOf("b")]: [batch("from b")] },
    });
    assert.equal(result.exitCode, 2);
    assert.match(result.text, /from b/);
    assert.deepEqual(
      result.acks.map((ack) => ack.key),
      ["b"],
    );
  });
});

test("the wake hook exits 0 when replaced, released, closed, idle, or the server cannot host it", async () => {
  await withStateDir(async (dir) => {
    for (const status of ["superseded", "released", "closed", "idle", "foreign"]) {
      const result = await wake(dir, { waits: [{ status }] });
      assert.deepEqual([status, result.exitCode, result.acks], [status, 0, []]);
    }
    // A server too old for agent-wait is replaced once (ensureServer), then the hook gives up.
    const old = await wake(dir, { waits: [{ status: "unsupported" }, { status: "unsupported" }] });
    assert.deepEqual([old.exitCode, old.calls.ensured, old.calls.waits.length], [0, 1, 2]);
  });
});

test("the wake hook stops waiting before Claude Code's timeout would kill it", async () => {
  await withStateDir(async (dir) => {
    const result = await wake(dir, {
      waits: Array.from({ length: 50 }, () => ({ status: "timeout" })),
      lifetimeMs: WAKE_DEADLINE_MARGIN_MS + 5,
    });
    assert.equal(result.exitCode, 0);
    assert.ok(result.calls.waits.length >= 1);
    for (const call of result.calls.waits) assert.ok(call.timeoutMs <= 5, `waited ${call.timeoutMs} ms`);
  });
});

test("wakes with no human prompt are capped: after two, the hook waits for a prompt", async () => {
  await withStateDir(async (dir) => {
    const failureOnly = () =>
      wake(dir, {
        waits: [feedbackFor("a", { prompts: 0, failures: 1 })],
        takes: { [fileOf("a")]: [batch("", { artifact_failures: [{ kind: "fatal", detail: "x" }] })] },
      });
    assert.equal((await failureOnly()).exitCode, 2);
    const second = await failureOnly();
    assert.equal(second.exitCode, 2);
    assert.equal(second.calls.waits[0].promptsOnly, false);
    const third = await failureOnly();
    assert.equal(third.calls.waits[0].promptsOnly, true, "a third automatic wake waits for a person");
    // A wake that carries a prompt resets the count.
    const prompted = await wake(dir, {
      waits: [feedbackFor("a")],
      takes: { [fileOf("a")]: [batch("a person wrote")] },
    });
    assert.equal(prompted.calls.waits[0].promptsOnly, true);
    assert.equal(prompted.exitCode, 2);
    assert.equal((await failureOnly()).calls.waits[0].promptsOnly, false);
  });
});

test("the wake hook never takes a batch it cannot record a wake for", async () => {
  await withStateDir(async (dir) => {
    const blocked = path.join(dir, "not-a-directory");
    await writeFile(blocked, "x");
    const result = await wake(blocked, { waits: [feedbackFor("a")], takes: { [fileOf("a")]: [batch("kept")] } });
    assert.deepEqual([result.exitCode, result.acks], [0, []]);
    // Taking it would leave an unacked batch nobody hands over; the page keeps it for a poll.
    assert.deepEqual(result.calls.takes, [], "nothing taken");
  });
});

test("each session's wake count is its own: another session's hook never erases it", async () => {
  await withStateDir(async (dir) => {
    const failure = { artifact_failures: [{ kind: "fatal", detail: "x" }] };
    const failureOnly = () =>
      wake(dir, {
        waits: [feedbackFor("a", { prompts: 0, failures: 1 })],
        takes: { [fileOf("a")]: [batch("", failure)] },
      });
    // s2's hook starts first and answers only after s1 has woken twice without a person.
    /** @type {(value: any) => void} */
    let answer = () => {};
    const s2Answer = new Promise((resolve) => (answer = resolve));
    const otherPage = ownedPage("b", { owner_session_id: "s2" });
    const s2 = runWakeHook({
      input: { session_id: "s2", cwd },
      env: {},
      stateDirectory: dir,
      readSessions: async () => [otherPage],
      waitForFeedback: (() => {
        let calls = 0;
        return async () => (calls++ === 0 ? s2Answer : { status: "superseded" });
      })(),
      take: async () => batch("", failure),
      sleep: async () => {},
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal((await failureOnly()).exitCode, 2);
    assert.equal((await failureOnly()).exitCode, 2);
    answer({ status: "feedback", pages: [{ key: "b", file: otherPage.file, prompts: 0, failures: 1 }] });
    assert.equal((await s2).exitCode, 2);
    const third = await failureOnly();
    assert.equal(third.calls.waits[0].promptsOnly, true, "s1's count survived s2's wake");
  });
});

test("wake records written at the same moment all land (Windows refuses a busy rename for a moment)", async () => {
  await withStateDir(async (dir) => {
    await Promise.all(
      Array.from({ length: 60 }, (_, index) => writeWakeGuard(dir, "s1", { unprompted: index % 2, at: Date.now() })),
    );
    const guard = await readWakeGuard(dir, "s1");
    assert.ok(guard.unprompted === 0 || guard.unprompted === 1);
  });
});

test("a lost server is waited for, then restarted, and the hook gives up after a bounded number of tries", async () => {
  await withStateDir(async (dir) => {
    const down = () => new Error("ECONNREFUSED");
    const recovered = await wake(dir, {
      waits: [down(), down(), down(), down(), down(), feedbackFor("a")],
      takes: { [fileOf("a")]: [batch("after the restart")] },
    });
    assert.equal(recovered.exitCode, 2);
    assert.ok(recovered.calls.ensured >= 1, "a server that stays away is started again");
    assert.equal(recovered.calls.slept, 5);

    const gone = await wake(dir, { waits: Array.from({ length: 40 }, down) });
    assert.equal(gone.exitCode, 0);
    assert.ok(gone.calls.waits.length < 40, `gave up after ${gone.calls.waits.length} tries`);

    // While the server is away the pages may all end: then there is nothing left to wait for.
    let reads = 0;
    const ended = await wake(dir, {
      sessions: () => (reads++ === 0 ? [ownedPage("a")] : [ownedPage("a", { status: "ended" })]),
      waits: [down(), down(), feedbackFor("a")],
    });
    assert.deepEqual([ended.exitCode, ended.calls.waits.length], [0, 1]);
  });
});

test("UserPromptSubmit releases the session's wake hook while the session is busy", async () => {
  await withStateDir(async (dir) => {
    const released = [];
    const submit = (sessions) =>
      runHookEvent("prompt-submit", {
        input: reminderInput,
        env: {},
        stateDirectory: dir,
        readSessions: async () => sessions,
        pollOnce: async () => assert.fail("nothing is pending"),
        releaseWait: async (sessionId) => {
          released.push(sessionId);
        },
      });
    assert.equal((await submit([ownedPage("a")])).output, "");
    assert.deepEqual(released, ["s1"]);
    await submit([ownedPage("b", { owner_session_id: "other" }), ownedPage("c", { status: "ended" })]);
    assert.deepEqual(released, ["s1"], "a session with no open page has no wake hook waiting");
    const failing = await runHookEvent("prompt-submit", {
      input: reminderInput,
      env: {},
      stateDirectory: dir,
      readSessions: async () => [ownedPage("a")],
      pollOnce: async () => assert.fail("nothing is pending"),
      releaseWait: async () => {
        throw new Error("server is down");
      },
    });
    assert.deepEqual(failing, { output: "", acks: [] });
  });
});

test("hook setup installs and recognizes the SessionEnd hook", () => {
  assert.match(folioHookEntries().SessionEnd.hooks[0].command, /^folio-axi hook session-end$/);
  const stale = { hooks: [{ type: "command", command: "old/path/folio-axi hook session-end" }] };
  const [updated] = computeClaudeHookUpdate({ hooks: { SessionEnd: [stale] } });
  assert.deepEqual(updated.hooks.SessionEnd, [folioHookEntries().SessionEnd]);
});
