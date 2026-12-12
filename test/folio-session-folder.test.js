import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { VERSION } from "../src/cli.js";
import { serve } from "../src/server.js";

// Folio: Claude Code does not hand a PowerShell tool call a session variable whose value holds a
// slash or backslash, so FOLIO_SESSION_CWD arrives in Bash and is empty in PowerShell. The
// SessionStart hook also writes the folder hex-encoded; `open` falls back to that.

const CLI = fileURLToPath(new URL("../bin/folio-axi.js", import.meta.url));

function runCli(args, env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], { env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });
}

async function storedAgentCwd(stateFile) {
  const state = JSON.parse(await readFile(stateFile, "utf8"));
  return Object.values(state.sessions).map((session) => session.agent_cwd);
}

test("open names the session folder from the encoded variable when the plain one did not arrive", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "folio-session-folder-"));
  const stateDir = path.join(dir, "state");
  const folder = path.join(dir, "dự án của tôi");
  await mkdir(stateDir);
  await mkdir(folder);
  const page = path.join(dir, "page.html");
  await writeFile(page, "<!doctype html><p>x</p>");
  const stateFile = path.join(stateDir, "state.json");
  const server = await serve({ port: 0, host: "127.0.0.1", stateFile, version: VERSION });
  const env = {
    ...process.env,
    FOLIO_AXI_STATE_DIR: stateDir,
    FOLIO_AXI_PORT: String(server.port),
    FOLIO_AXI_HOST: "127.0.0.1",
    FOLIO_AXI_LINK_HOST: "127.0.0.1",
    FOLIO_AXI_NO_OPEN: "1",
    FOLIO_SESSION_ID: "",
    CLAUDE_SESSION_ID: "",
    CLAUDE_CODE_SESSION_ID: "",
  };
  try {
    // What a PowerShell tool call sees: the plain variable empty, the encoded one intact.
    const powershell = await runCli([page, "--no-open"], {
      ...env,
      FOLIO_SESSION_CWD: "",
      FOLIO_SESSION_CWD_HEX: Buffer.from(folder, "utf8").toString("hex"),
    });
    assert.equal(powershell.status, 0, powershell.stderr || powershell.stdout);
    assert.deepEqual(await storedAgentCwd(stateFile), [folder]);

    // What Bash sees: both, and the plain one wins.
    const bash = await runCli([page, "--no-open"], {
      ...env,
      FOLIO_SESSION_CWD: stateDir,
      FOLIO_SESSION_CWD_HEX: Buffer.from(folder, "utf8").toString("hex"),
    });
    assert.equal(bash.status, 0, bash.stderr || bash.stdout);
    assert.deepEqual(await storedAgentCwd(stateFile), [stateDir]);
  } finally {
    await server.close();
    await rm(dir, { recursive: true, force: true });
  }
});
