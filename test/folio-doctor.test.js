import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer as createHttpServer, request as httpRequest } from "node:http";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { hookCommandPrefix, normalizeArgv, VERSION } from "../src/cli.js";
import { folioHookEntries, installedFolioHooks } from "../src/hooks.js";
import { serve } from "../src/server.js";

// Folio: `folio-axi doctor` looks once at the path feedback takes from a page to an agent session
// (hooks, server, session id, listen address, polls) and changes nothing while doing so.

const CLI = fileURLToPath(new URL("../bin/folio-axi.js", import.meta.url));
const UNBINDABLE_HOST = "192.0.2.1";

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

async function freePort() {
  const probe = createServer();
  await new Promise((resolve) => probe.listen({ port: 0, host: "127.0.0.1" }, () => resolve(undefined)));
  const { port } = /** @type {{ port: number }} */ (probe.address());
  await new Promise((resolve) => probe.close(() => resolve(undefined)));
  return port;
}

async function setup() {
  const dir = await mkdtemp(path.join(os.tmpdir(), "folio-doctor-"));
  const configDir = path.join(dir, "claude");
  const stateDir = path.join(dir, "state");
  const project = path.join(dir, "project");
  for (const folder of [configDir, stateDir, project]) await mkdir(folder);
  const page = path.join(project, "page.html");
  await writeFile(page, "<!doctype html><title>Doctor</title><p>x</p>");
  const settingsFile = path.join(configDir, "settings.json");
  const env = (extra = {}) => ({
    ...process.env,
    CLAUDE_CONFIG_DIR: configDir,
    FOLIO_AXI_STATE_DIR: stateDir,
    FOLIO_AXI_HOST: "127.0.0.1",
    FOLIO_AXI_NO_OPEN: "1",
    FOLIO_SESSION_ID: "sess-doctor",
    CLAUDE_SESSION_ID: "",
    CLAUDE_CODE_SESSION_ID: "",
    ...extra,
  });
  const writeHooks = (hooks) => writeFile(settingsFile, `${JSON.stringify({ hooks }, null, 2)}\n`);
  const allHooks = () =>
    Object.fromEntries(
      Object.entries(folioHookEntries(hookCommandPrefix())).map(([event, group]) => [
        event,
        // Someone else's hook beside ours must not confuse the check.
        [{ hooks: [{ type: "command", command: "echo other" }] }, group],
      ]),
    );
  return { dir, stateDir, project, page, settingsFile, env, writeHooks, allHooks };
}

async function snapshot(...files) {
  return Promise.all(files.map((file) => readFile(file, "utf8").catch(() => null)));
}

test("doctor is a command, not a file to open", () => {
  assert.deepEqual(normalizeArgv(["doctor"]), ["doctor"]);
});

test("installedFolioHooks reports the Folio hook of each event and the script it runs", () => {
  const entry = "D:/code/folio-axi/bin/folio-axi.js";
  const settings = {
    hooks: {
      SessionStart: [{ hooks: [{ type: "command", command: `node "${entry}" hook session-start` }] }],
      // A Folio hook filed under the wrong event does not count for this one.
      Stop: [{ hooks: [{ type: "command", command: `node "${entry}" hook session-end` }] }],
      UserPromptSubmit: [{ hooks: [{ type: "command", command: "folio-axi hook prompt-submit" }] }],
      SessionEnd: [{ hooks: [{ type: "command", command: "echo not folio" }] }],
    },
  };
  assert.deepEqual(installedFolioHooks(settings), [
    { event: "SessionStart", name: "session-start", command: `node "${entry}" hook session-start`, entry },
    { event: "Stop", name: "stop", command: "", entry: "" },
    { event: "Stop", name: "wake", command: "", entry: "" },
    { event: "UserPromptSubmit", name: "prompt-submit", command: "folio-axi hook prompt-submit", entry: "" },
    { event: "SessionEnd", name: "session-end", command: "", entry: "" },
  ]);
  assert.equal(installedFolioHooks(null).filter((hook) => hook.command).length, 0);
});

test("doctor exits 0 on a working setup and changes nothing", { timeout: 30_000 }, async () => {
  const { dir, stateDir, project, page, settingsFile, env, writeHooks, allHooks } = await setup();
  const stateFile = path.join(stateDir, "state.json");
  const server = await serve({ port: 0, host: "127.0.0.1", stateFile, version: VERSION, idleTimeoutMs: null });
  const base = `http://127.0.0.1:${server.port}`;
  const controller = new AbortController();
  try {
    await writeHooks(allHooks());
    const opened = await fetch(`${base}/api/sessions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ file: page, owner_session_id: "sess-doctor" }),
    }).then((response) => response.json());
    // The long-poll sends its headers at once and its body only when something wakes it.
    let pollSettled = false;
    const waiting = fetch(`${base}/api/poll?${new URLSearchParams({ file: opened.file, session_id: "sess-doctor" })}`, {
      signal: controller.signal,
    })
      .then((response) => response.text())
      .catch(() => null)
      .finally(() => (pollSettled = true));
    for (let i = 0; i < 100; i++) {
      const health = await fetch(`${base}/health`).then((response) => response.json());
      if (health.listeners.length === 1) break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }

    const before = await snapshot(settingsFile, stateFile);
    const filesBefore = await readdir(stateDir);
    const result = await runCli(["doctor"], { cwd: project, env: env({ FOLIO_AXI_PORT: String(server.port) }) });
    assert.equal(result.status, 0, result.stdout || result.stderr);
    assert.match(result.stdout, /status: ok/);
    assert.match(result.stdout, /failed: 0/);
    assert.match(result.stdout, /hooks,ok,/);
    assert.match(result.stdout, new RegExp(`server,ok,.*${VERSION.replaceAll(".", "\\.")}`));
    assert.match(result.stdout, /session,ok,/);
    assert.match(result.stdout, /host,ok,/);
    assert.match(result.stdout, /polls,ok,/);

    // Read-only: no file written, no prompt queued, the waiting poll still waiting.
    assert.deepEqual(await snapshot(settingsFile, stateFile), before);
    assert.deepEqual(await readdir(stateDir), filesBefore);
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(pollSettled, false, "doctor woke the waiting poll");
    assert.equal((await fetch(`${base}/health`).then((response) => response.json())).listeners.length, 1);
    void waiting;
  } finally {
    controller.abort();
    await server.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 10 });
  }
});

test("doctor exits 1 and names each broken link, without starting a server or creating state", async () => {
  const { dir, project, page, settingsFile, env, writeHooks, allHooks } = await setup();
  try {
    const hooks = allHooks();
    delete hooks.SessionStart;
    const goneCheckout = path.join(dir, "moved-away", "bin", "folio-axi.js").replaceAll("\\", "/");
    hooks.Stop = [{ hooks: [{ type: "command", command: `node "${goneCheckout}" hook stop` }] }];
    await writeHooks(hooks);
    const port = await freePort();
    const absentState = path.join(dir, "no-state-yet");
    const before = await snapshot(settingsFile);

    const result = await runCli(["doctor"], {
      cwd: project,
      env: env({ FOLIO_AXI_PORT: String(port), FOLIO_AXI_STATE_DIR: absentState, FOLIO_SESSION_ID: "" }),
    });
    assert.equal(result.status, 1, result.stdout || result.stderr);
    assert.match(result.stdout, /status: problems/);
    assert.match(result.stdout, /hooks,fail,/);
    assert.match(result.stdout, /SessionStart/);
    assert.ok(result.stdout.includes("moved-away"), result.stdout);
    assert.match(result.stdout, /session,fail,.*FOLIO_SESSION_ID/);
    assert.match(result.stdout, /server,info,.*not running/i);
    // `setup hooks --write` installs the wake hook too, so even this next step waits for the owner.
    assert.match(
      result.stdout,
      /ask the owner first, and only with their approval run `folio-axi setup hooks --write`/,
    );

    assert.deepEqual(await snapshot(settingsFile), before);
    assert.equal(existsSync(absentState), false, "doctor created the state directory");
    const alive = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(1000) }).then(
      () => true,
      () => false,
    );
    assert.equal(alive, false, "doctor started a server");
    void page;
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 10 });
  }
});

test("doctor reports an unreadable settings file instead of failing itself", async () => {
  const { dir, project, settingsFile, env } = await setup();
  try {
    await writeFile(settingsFile, "{ not json");
    const result = await runCli(["doctor"], { cwd: project, env: env({ FOLIO_AXI_PORT: String(await freePort()) }) });
    assert.equal(result.status, 1, result.stdout || result.stderr);
    assert.match(result.stdout, /hooks,fail,/);
    assert.equal(await readFile(settingsFile, "utf8"), "{ not json");
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 10 });
  }
});

test(
  "doctor flags a listen address the server was never asked to serve and an owned page with no poll",
  { timeout: 30_000 },
  async () => {
    const { dir, stateDir, project, page, env, writeHooks, allHooks } = await setup();
    const stateFile = path.join(stateDir, "state.json");
    const server = await serve({
      port: 0,
      stateFile,
      version: VERSION,
      env: {},
      detectTailscale: null,
      hosts: ["127.0.0.1"],
      log: () => {},
      idleTimeoutMs: null,
    });
    const base = `http://127.0.0.1:${server.port}`;
    try {
      await writeHooks(allHooks());
      await fetch(`${base}/api/sessions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ file: page, owner_session_id: "sess-doctor" }),
      });
      const processId = (await fetch(`${base}/health`).then((response) => response.json())).process_id;

      const result = await runCli(["doctor"], {
        cwd: project,
        env: env({ FOLIO_AXI_PORT: String(server.port), FOLIO_AXI_HOST: UNBINDABLE_HOST }),
      });
      assert.equal(result.status, 1, result.stdout || result.stderr);
      assert.match(result.stdout, new RegExp(`host,fail,.*${UNBINDABLE_HOST.replaceAll(".", "\\.")}`));
      assert.match(result.stdout, /polls,fail,/);
      assert.match(result.stdout, /unpolled\[1\]/);
      assert.match(result.stdout, /page\.html/);
      assert.match(result.stdout, /folio-axi poll/);
      // Looking is all it did: the same server, not replaced to add the address.
      const after = await fetch(`${base}/health`).then((response) => response.json());
      assert.equal(after.process_id, processId);
      assert.deepEqual(after.listeners, []);
    } finally {
      await server.close();
      await rm(dir, { recursive: true, force: true, maxRetries: 10 });
    }
  },
);

test(
  "doctor counts the wake hook: missing only warns, switched off it is not asked for, and it never stands in for a poll",
  { timeout: 60_000 },
  async () => {
    const { dir, stateDir, project, page, env, writeHooks, allHooks } = await setup();
    const stateFile = path.join(stateDir, "state.json");
    const server = await serve({
      port: 0,
      stateFile,
      version: VERSION,
      env: {},
      detectTailscale: null,
      hosts: ["127.0.0.1"],
      log: () => {},
      idleTimeoutMs: null,
    });
    try {
      await writeHooks(allHooks());
      await fetch(`http://127.0.0.1:${server.port}/api/sessions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ file: page, owner_session_id: "sess-doctor" }),
      });
      const doctor = (extra = {}) =>
        runCli(["doctor"], { cwd: project, env: env({ FOLIO_AXI_PORT: String(server.port), ...extra }) });

      // The wake hook is a safety net: this session's own page with no poll is still flagged.
      const installed = await doctor();
      assert.equal(installed.status, 1, installed.stdout || installed.stderr);
      assert.match(installed.stdout, /hooks,ok,"?5 of 5/);
      assert.match(installed.stdout, /polls,fail,/);
      assert.match(installed.stdout, /folio-axi poll/);

      const hooks = allHooks();
      hooks.Stop = [{ hooks: [{ type: "command", command: `${hookCommandPrefix()} hook stop`, timeout: 30 }] }];
      await writeHooks(hooks);
      const missing = await doctor();
      assert.equal(missing.status, 1, missing.stdout || missing.stderr);
      // A safety net that is not installed is a warning; the page with no poll is the failure.
      assert.match(missing.stdout, /hooks,warn,.*Stop \(wake\)/);
      assert.doesNotMatch(missing.stdout, /hooks,fail/);
      assert.match(missing.stdout, /polls,fail,/);
      // Installing it edits the owner's Claude Code settings: the next step says to ask first.
      assert.match(missing.stdout, /only with their approval run `folio-axi setup hooks --write`/);

      // Nothing else wrong (the page is another session's): the missing wake hook alone passes.
      const alone = await doctor({ FOLIO_SESSION_ID: "sess-other" });
      assert.equal(alone.status, 0, alone.stdout || alone.stderr);
      assert.match(alone.stdout, /status: ok/);
      assert.match(alone.stdout, /failed: 0/);
      assert.match(alone.stdout, /warnings: 1/);
      assert.match(alone.stdout, /hooks,warn,.*Stop \(wake\)/);

      // Switched off, it is not asked for, and the page needs its poll again.
      const off = await doctor({ FOLIO_AXI_WAKE_HOOK: "0" });
      assert.match(off.stdout, /hooks,ok,"?4 of 4/);
      assert.match(off.stdout, /polls,fail,/);
    } finally {
      await server.close();
      await rm(dir, { recursive: true, force: true, maxRetries: 10 });
    }
  },
);

test(
  "the wake hook is a safety net: with it installed, open, reply and the page list still ask for a background poll",
  { timeout: 60_000 },
  async () => {
    const { dir, stateDir, project, page, env, writeHooks, allHooks } = await setup();
    const server = await serve({
      port: 0,
      stateFile: path.join(stateDir, "state.json"),
      version: VERSION,
      env: {},
      detectTailscale: null,
      hosts: ["127.0.0.1"],
      log: () => {},
      idleTimeoutMs: null,
    });
    try {
      await writeHooks(allHooks());
      const cli = (args) => runCli(args, { cwd: project, env: env({ FOLIO_AXI_PORT: String(server.port) }) });
      const opened = await cli([page, "--no-open"]);
      assert.equal(opened.status, 0, opened.stdout || opened.stderr);
      assert.match(opened.stdout, /Now you must run `folio-axi poll/);
      assert.doesNotMatch(opened.stdout, /needs no poll|no poll is needed/);
      const replied = await cli(["reply", page, "--agent-reply", "done"]);
      assert.equal(replied.status, 0, replied.stdout || replied.stderr);
      assert.match(replied.stdout, /Run `folio-axi poll/);
      const home = await cli([]);
      assert.match(home.stdout, /Then run `folio-axi poll <html-file>` and leave it running/);
      assert.doesNotMatch(home.stdout, /needs no poll|is optional/);
    } finally {
      await server.close();
      await rm(dir, { recursive: true, force: true, maxRetries: 10 });
    }
  },
);

test(
  "doctor asks for a poll on this session's page even while its wake hook waits; the page list shows no listener",
  { timeout: 60_000 },
  async () => {
    const { dir, stateDir, project, page, env, writeHooks, allHooks } = await setup();
    const stateFile = path.join(stateDir, "state.json");
    const server = await serve({
      port: 0,
      stateFile,
      version: VERSION,
      env: {},
      detectTailscale: null,
      hosts: ["127.0.0.1"],
      log: () => {},
      idleTimeoutMs: null,
    });
    const base = `http://127.0.0.1:${server.port}`;
    const controller = new AbortController();
    try {
      await writeHooks(allHooks());
      // This session opened the page, ended its turn without a background poll, and its wake hook waits.
      await fetch(`${base}/api/sessions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ file: page, owner_session_id: "sess-doctor" }),
      });
      const cli = (args) => runCli(args, { cwd: project, env: env({ FOLIO_AXI_PORT: String(server.port) }) });
      const waiting = fetch(`${base}/api/agent-wait?${new URLSearchParams({ session_id: "sess-doctor" })}`, {
        signal: controller.signal,
      }).catch(() => null);
      for (let i = 0; i < 100; i++) {
        if ((await fetch(`${base}/health`).then((response) => response.json())).wake_listeners?.length === 1) break;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }

      // The wake hook is only a safety net: the page still needs its poll.
      const during = await cli(["doctor"]);
      assert.equal(during.status, 1, during.stdout || during.stderr);
      assert.match(
        during.stdout,
        /polls,fail,"?1 of 1 open page in this folder without a poll: 1 opened by this session/,
      );
      assert.match(during.stdout, /unpolled\[1\]/);
      assert.match(during.stdout, /folio-axi poll/);
      assert.doesNotMatch(during.stdout, /each with a poll or a wake hook/);
      // The page list agrees with doctor: only a poll is a listener, so the page shows none.
      const listed = (await cli([])).stdout;
      assert.match(listed, /page\.html"?,.*,none$/m);
      assert.doesNotMatch(listed, /wake-hook/);

      controller.abort();
      await waiting;
    } finally {
      controller.abort();
      await server.close();
      await rm(dir, { recursive: true, force: true, maxRetries: 10 });
    }
  },
);

// A loopback listener that forwards to `targetPort` and holds every `/health` answer for
// `delayMs`: a Folio server that is up, with the right identity, on a machine too busy to answer
// at once.
async function slowHealthProxy(targetPort, delayMs) {
  const proxy = createHttpServer((request, response) => {
    const forward = () => {
      const upstream = httpRequest(
        { host: "127.0.0.1", port: targetPort, path: request.url, method: request.method, headers: request.headers },
        (answer) => {
          response.writeHead(answer.statusCode ?? 502, answer.headers);
          answer.pipe(response);
        },
      );
      upstream.on("error", () => response.destroy());
      request.pipe(upstream);
    };
    if (String(request.url).startsWith("/health")) setTimeout(forward, delayMs);
    else forward();
  });
  await new Promise((resolve) => proxy.listen({ port: 0, host: "127.0.0.1" }, () => resolve(undefined)));
  return {
    port: /** @type {{ port: number }} */ (proxy.address()).port,
    close: () =>
      new Promise((resolve) => {
        proxy.closeAllConnections();
        proxy.close(() => resolve(undefined));
      }),
  };
}

// Doctor finds the server the way every command does, with probes bounded at 500 ms so no command
// waits on a dead address. For a diagnosis that is too little: on a loaded machine a running
// server can take longer, and doctor then reported "not running" and judged the host and the
// polls against no server at all (seen once with seven test files running at 81% CPU).
test(
  "doctor waits for a server that answers /health slowly instead of calling it not running",
  { timeout: 30_000 },
  async () => {
    const { dir, stateDir, project, page, env, writeHooks, allHooks } = await setup();
    const stateFile = path.join(stateDir, "state.json");
    const server = await serve({
      port: 0,
      stateFile,
      version: VERSION,
      env: {},
      detectTailscale: null,
      hosts: ["127.0.0.1"],
      log: () => {},
      idleTimeoutMs: null,
    });
    const proxy = await slowHealthProxy(server.port, 700);
    try {
      await writeHooks(allHooks());
      await fetch(`http://127.0.0.1:${server.port}/api/sessions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ file: page, owner_session_id: "sess-doctor" }),
      });

      const result = await runCli(["doctor"], {
        cwd: project,
        env: env({ FOLIO_AXI_PORT: String(proxy.port), FOLIO_AXI_WAKE_HOOK: "0" }),
      });
      assert.doesNotMatch(result.stdout, /not running/, result.stdout || result.stderr);
      assert.match(result.stdout, new RegExp(`server,ok,.*${VERSION.replaceAll(".", "\\.")}`));
      assert.match(result.stdout, /host,ok,/);
      // The page is judged against the server that was found: it has an owner and no poll.
      assert.match(result.stdout, /polls,fail,/);
      assert.equal(result.status, 1, result.stdout || result.stderr);
    } finally {
      await proxy.close();
      await server.close();
      await rm(dir, { recursive: true, force: true, maxRetries: 10 });
    }
  },
);

test("doctor refuses arguments as bad usage", async () => {
  const { dir, project, env } = await setup();
  try {
    const result = await runCli(["doctor", "--fix"], {
      cwd: project,
      env: env({ FOLIO_AXI_PORT: String(await freePort()) }),
    });
    assert.equal(result.status, 2, result.stdout || result.stderr);
    assert.match(result.stdout, /VALIDATION_ERROR/);

    const help = await runCli(["doctor", "--help"], { cwd: project, env: env() });
    assert.equal(help.status, 0);
    assert.match(help.stdout, /Usage: folio-axi doctor/);
    assert.match(help.stdout, /change nothing/);
    assert.match(help.stdout, /Exit 0 when no check failed, 1 when one did, 2 on bad usage/);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 10 });
  }
});

// The help is what an agent reads about doctor, and the check counts only polls: the help must not
// tell an agent that the wake hook spares its page a poll, nor that it may install hooks unasked.
test("doctor --help never exempts a page from its poll and leaves installing hooks to the owner", async () => {
  const { dir, project, env } = await setup();
  try {
    const help = await runCli(["doctor", "--help"], { cwd: project, env: env() });
    assert.equal(help.status, 0, help.stdout || help.stderr);
    assert.doesNotMatch(help.stdout, /needs none|needs no poll|no poll is needed/i);
    assert.match(help.stdout, /only a poll counts: a waiting wake hook does not/);
    assert.match(help.stdout, /a missing wake hook is only a warning/);
    assert.match(help.stdout, /installing hooks needs the owner's approval/);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 10 });
  }
});
