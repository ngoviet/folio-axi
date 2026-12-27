// `folio-axi hook <event>` entry point. Claude Code runs these hooks on every prompt and
// every stop in every session, so this module imports only what an idle hook needs (the
// state file and the hook logic). The full CLI, which loads express, chokidar and the
// AXI SDK, is imported lazily and only when a page actually has feedback to deliver.
// The wake hook waits with `node:http` alone and loads the CLI only to take and ack.
import { appendFileSync, readFileSync, renameSync, statSync } from "node:fs";
import http from "node:http";
import path from "node:path";

import { HOOK_EVENTS, HOOK_IN_FLIGHT_MS, parseHookInput, runHookEvent, runWakeHook, WAKE_HOOK } from "./hooks.js";
import { defaultPort, LOOPBACK_HOST, stateDir, stateFile, stateId } from "./paths.js";
import { SessionStore } from "./session-store.js";

async function readAllStdin() {
  if (process.stdin.isTTY) return "";
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

const HEALTH_BODY_LIMIT_BYTES = 64 * 1024;
const HEALTH_PROBE_TIMEOUT_MS = 1000;

// The pages a live poll is waiting on. No server, or no answer, means no poll can be listening.
export function listeningKeys() {
  return new Promise((resolve) => {
    let settled = false;
    /** @type {import("node:http").ClientRequest | null} */
    let request = null;
    const finish = (keys) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      request?.destroy();
      resolve(keys);
    };
    const none = () => finish(new Set());
    const timer = setTimeout(none, HEALTH_PROBE_TIMEOUT_MS);
    try {
      request = http.get({ host: LOOPBACK_HOST, port: defaultPort(), path: "/health", agent: false }, (response) => {
        let body = "";
        response.setEncoding("utf8");
        response.on("data", (chunk) => {
          body += chunk;
          if (body.length > HEALTH_BODY_LIMIT_BYTES) none();
        });
        response.on("end", () => {
          try {
            const listeners = JSON.parse(body).listeners;
            finish(new Set(Array.isArray(listeners) ? listeners.map((listener) => listener?.key) : []));
          } catch {
            none();
          }
        });
        response.on("error", none);
      });
      request.on("error", none);
      request.on("close", none);
    } catch {
      none();
    }
  });
}

const AGENT_SESSION_TIMEOUT_MS = 1500;

// Whether this installation's server took the report: "taken", "absent" when nothing answers at
// the port or the server there belongs to another installation, and "unknown" otherwise.
function postAgentSession(sessionId, state) {
  return new Promise((resolve) => {
    let settled = false;
    /** @type {import("node:http").ClientRequest | null} */
    let request = null;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      request?.destroy();
      resolve(result);
    };
    const timer = setTimeout(() => finish("unknown"), AGENT_SESSION_TIMEOUT_MS);
    try {
      const body = JSON.stringify({ session_id: sessionId, state, state_id: stateId() });
      request = http.request(
        {
          host: LOOPBACK_HOST,
          port: defaultPort(),
          path: "/api/agent-session",
          method: "POST",
          agent: false,
          headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body) },
        },
        (response) => {
          response.resume();
          response.on("end", () =>
            finish(response.statusCode === 200 ? "taken" : response.statusCode === 409 ? "absent" : "unknown"),
          );
          response.on("error", () => finish("unknown"));
        },
      );
      request.on("error", (error) =>
        finish(/** @type {NodeJS.ErrnoException} */ (error)?.code === "ECONNREFUSED" ? "absent" : "unknown"),
      );
      request.end(body);
    } catch {
      finish("unknown");
    }
  });
}

// Marks the agent session's pages closed or active. A running server does it, because it also
// tells the open pages. With no server of ours there is no open page and no other writer, so the
// mark goes straight into the state file for the next page load. An unclear answer writes nothing:
// a server may be running, and two processes must not both rewrite state.json.
export async function setAgentSession(sessionId, state) {
  if ((await postAgentSession(sessionId, state)) !== "absent") return;
  await new SessionStore(stateFile()).setOwnerSessionClosed(sessionId, state === "closed");
}

// ---- A1: the wake hook ----

const RELEASE_TIMEOUT_MS = 1000;
// How long past the server's own wait timeout an answer may take before the hook gives up on it.
const AGENT_WAIT_GRACE_MS = 30_000;
const WAKE_LOG_LIMIT_BYTES = 256 * 1024;
// How long a finished wake hook may take to end by itself before it is cut off.
const WAKE_EXIT_FALLBACK_MS = 2000;

/**
 * One wait on `/api/agent-wait`. Resolves with the server's answer; "unsupported" for a server
 * without the route and "foreign" for another installation's server. Throws when no server
 * answers, so the hook waits for one.
 * @param {string} sessionId
 * @param {{ startedAt: number, promptsOnly: boolean, timeoutMs: number }} options
 * @returns {Promise<any>}
 */
export function agentWait(sessionId, { startedAt, promptsOnly, timeoutMs }) {
  const query = new URLSearchParams({
    session_id: sessionId,
    started_at: String(startedAt),
    timeoutMs: String(timeoutMs),
    state_id: stateId(),
    ...(promptsOnly ? { prompts_only: "1" } : {}),
  });
  return new Promise((resolve, reject) => {
    let settled = false;
    /** @type {import("node:http").ClientRequest | null} */
    let request = null;
    const finish = (/** @type {Error | null} */ error, /** @type {any} */ value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      request?.destroy();
      if (error) reject(error);
      else resolve(value);
    };
    const timer = setTimeout(
      () => finish(new Error("agent-wait got no answer"), undefined),
      timeoutMs + AGENT_WAIT_GRACE_MS,
    );
    request = http.get(
      { host: LOOPBACK_HOST, port: defaultPort(), path: `/api/agent-wait?${query}`, agent: false },
      (response) => {
        let body = "";
        response.setEncoding("utf8");
        response.on("data", (chunk) => {
          body += chunk;
        });
        response.on("end", () => {
          if (response.statusCode === 404) return finish(null, { status: "unsupported" });
          if (response.statusCode === 409) return finish(null, { status: "foreign" });
          try {
            if (response.statusCode !== 200) throw new Error(`agent-wait answered ${response.statusCode}`);
            finish(null, JSON.parse(body));
          } catch (error) {
            finish(/** @type {Error} */ (error), null);
          }
        });
        response.on("error", (error) => finish(error, null));
      },
    );
    request.on("error", (error) => finish(error, null));
    request.on("close", () => finish(new Error("agent-wait connection closed"), null));
  });
}

// Ends this session's wake hook while a turn runs. Best effort and bounded: an older server, or
// none, simply has no wake hook to end. `busy` says a Stop hook blocked: the wake hook started
// beside that Stop is ended too, even when it registers a moment after this.
export function releaseAgentWait(sessionId, { busy = false } = {}) {
  return new Promise((resolve) => {
    let settled = false;
    /** @type {import("node:http").ClientRequest | null} */
    let request = null;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      request?.destroy();
      resolve(undefined);
    };
    const timer = setTimeout(finish, RELEASE_TIMEOUT_MS);
    try {
      const body = JSON.stringify({
        session_id: sessionId,
        before: Date.now(),
        state_id: stateId(),
        ...(busy ? { busy: true } : {}),
      });
      request = http.request(
        {
          host: LOOPBACK_HOST,
          port: defaultPort(),
          path: "/api/agent-wait/release",
          method: "POST",
          agent: false,
          headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body) },
        },
        (response) => {
          response.resume();
          response.on("end", finish);
          response.on("error", finish);
        },
      );
      request.on("error", finish);
      request.end(body);
    } catch {
      finish();
    }
  });
}

// The wake hook re-reads the pages while it waits, so it never rewrites state.json: it parses it.
// A file caught mid-replace on Windows is read again before the hook gives up.
async function readSessionsForWake() {
  for (let attempt = 0; ; attempt++) {
    try {
      const raw = readFileSync(stateFile(), "utf8");
      return Object.values(JSON.parse(raw).sessions || {});
    } catch (error) {
      if (/** @type {NodeJS.ErrnoException} */ (error)?.code === "ENOENT") return [];
      if (attempt >= 2) throw error;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
}

// A short trail in the state directory, so a wake (or why none came) can be checked afterwards.
function wakeLogger(sessionId) {
  const file = path.join(stateDir(), "wake-hook.log");
  const who = `${process.pid} ${String(sessionId || "-").slice(0, 8)}`;
  return (/** @type {string} */ line) => {
    try {
      if (statSync(file, { throwIfNoEntry: false })?.size > WAKE_LOG_LIMIT_BYTES) renameSync(file, `${file}.1`);
      appendFileSync(file, `${new Date().toISOString()} ${who} ${line}\n`);
    } catch {
      // The trail is optional.
    }
  };
}

// Claude Code reads exit 2 from a Stop hook whose stdout is blank and whose stderr says "No such
// file" or "can't open" (any case) as a missing script, and shows the model nothing. Feedback may
// say either, so a wake always puts this line on stdout first. It must not say them itself.
const WAKE_STDOUT_LINE = "folio-axi wake hook: feedback from a review page follows in the hook message.";

/** Writes all of `text` to `stream`; false when the stream refused it (the reader is gone). */
function writeAll(/** @type {NodeJS.WriteStream} */ stream, /** @type {string} */ text) {
  return new Promise((resolve) => {
    try {
      stream.write(text, (error) => resolve(!error));
    } catch {
      resolve(false);
    }
  });
}

// Exit 2 with the feedback on stderr wakes the idle session (asyncRewake); every other outcome
// exits 0 and wakes nothing. The batch is acked only once stdout and stderr both took their text,
// so a Claude Code that is gone (a pipe is closed) leaves it unacked for the next poll or hook.
async function runWakeCli() {
  let exitCode = 0;
  /** @type {(line: string) => void} */
  let log = () => {};
  process.stderr.on("error", () => {});
  process.stdout.on("error", () => {});
  try {
    const input = parseHookInput(await readAllStdin());
    const sessionId = String(input?.session_id || "");
    log = wakeLogger(sessionId);
    const result = await runWakeHook({
      input,
      env: process.env,
      stateDirectory: stateDir(),
      readSessions: readSessionsForWake,
      waitForFeedback: agentWait,
      take: async (file, owner, { stranded = false } = {}) =>
        (await import("./cli.js")).hookPollOnce(file, owner, stranded ? { stranded: true } : { fresh: true }),
      isOneShot: async () => (await import("./one-shot-run.js")).isOneShotRun(process.env),
      ensureServer: async () => (await import("./cli.js")).hookEnsureServer(),
      log,
    });
    if (result.exitCode === 2) {
      const written =
        (await writeAll(process.stdout, `${WAKE_STDOUT_LINE}\n`)) &&
        (await writeAll(process.stderr, `${result.text}\n`));
      if (written) {
        // Claude Code has the text now, so the session wakes even when the ack fails; the batch then
        // stays unacked and the next poll or hook hands it over again, marked `redelivered`.
        exitCode = 2;
        try {
          if (result.acks.length > 0) await (await import("./cli.js")).hookAck(result.acks);
          log(`woke the session with ${result.acks.length} acked batch(es)`);
        } catch (error) {
          log(`woke the session, but the ack failed: ${error?.message || error}`);
        }
      } else {
        log("stdout or stderr is closed: the feedback stays unacked for the next poll or hook");
      }
    }
  } catch (error) {
    log(`failed: ${error?.message || error}`);
  }
  // Not `process.exit(exitCode)`: on Windows it can abort Node while a `fetch` handle of the take
  // or the ack is still closing, and the batch is then acked without the exit 2 that wakes.
  process.exitCode = exitCode;
  setTimeout(() => process.exit(), WAKE_EXIT_FALLBACK_MS).unref();
}

// Hooks print raw JSON for the harness, not AXI output, and must never fail it.
export async function runHookCli(args) {
  const event = args[0] || "";
  if (event === WAKE_HOOK) {
    await runWakeCli();
    return;
  }
  if (!HOOK_EVENTS[event]) {
    process.stderr.write(
      `folio-axi hook: unknown event "${event}" (expected ${[...Object.keys(HOOK_EVENTS), WAKE_HOOK].join(", ")})\n`,
    );
    return;
  }
  try {
    const input = parseHookInput(await readAllStdin());
    const { output, acks } = await runHookEvent(event, {
      input,
      env: process.env,
      stateDirectory: stateDir(),
      readSessions: () => new SessionStore(stateFile()).listSessions(),
      // A batch another taker (a poll, the wake hook) was just handed is theirs to ack.
      pollOnce: async (file, sessionId) =>
        (await import("./cli.js")).hookPollOnce(file, sessionId, { inFlightMs: HOOK_IN_FLIGHT_MS }),
      listeningKeys,
      setAgentSession,
      releaseWait: releaseAgentWait,
    });
    if (!output) return;
    await new Promise((resolve) => process.stdout.write(`${output}\n`, () => resolve(undefined)));
    if (acks.length > 0) await (await import("./cli.js")).hookAck(acks);
  } catch (error) {
    process.stderr.write(`folio-axi hook ${event}: ${error?.message || error}\n`);
  }
}
