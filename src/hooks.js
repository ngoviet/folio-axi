// Folio: Claude Code hooks. They tie each review page to the agent session that opened it and
// make sure feedback the user sent from the page reaches that session. The synchronous hooks only
// run while the session is active. A background `folio-axi poll` is what reaches an idle session;
// the wake hook is the safety net for a poll that died or was never started:
//
//   SessionStart      exports FOLIO_SESSION_ID through CLAUDE_ENV_FILE and lists this
//                     directory's open pages in under HOOK_CONTEXT_LIMIT characters.
//   Stop              blocks the stop and hands over feedback that is still waiting, or asks once
//                     for a background poll on an owned page nobody polls.
//   Stop (wake)       `asyncRewake`: runs in the background after each turn, waits on the server
//                     while the session is idle, and exits 2 with fresh feedback, which wakes it.
//                     It leaves a page a poll listens on to that poll, and never waits in a
//                     one-shot run (src/one-shot-run.js).
//   UserPromptSubmit  adds waiting feedback to the user's next chat turn, and releases the wake
//                     hook while the session is busy (Stop hands over what arrives meanwhile).
//   SessionEnd        tells the server this session is gone, so its pages say that nobody is
//                     left to read what is sent, and its wake hook stops. SessionStart takes it
//                     back on a resumed session.
//
// Hooks never fail the agent: every error degrades to "no output".
import crypto from "node:crypto";
import { appendFile, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { canonicalDirectory, normalizeOwnerSessionId } from "./session-store.js";

export const HOOK_EVENTS = Object.freeze({
  "session-start": "SessionStart",
  stop: "Stop",
  "prompt-submit": "UserPromptSubmit",
  "session-end": "SessionEnd",
});
// The background hook beside Stop. It is not in HOOK_EVENTS: it never runs the Stop logic.
export const WAKE_HOOK = "wake";
// Every Folio hook `setup hooks` installs, as [argument, Claude Code event].
export const FOLIO_HOOKS = Object.freeze([
  ["session-start", "SessionStart"],
  ["stop", "Stop"],
  [WAKE_HOOK, "Stop"],
  ["prompt-submit", "UserPromptSubmit"],
  ["session-end", "SessionEnd"],
]);
export const HOOK_CONTEXT_LIMIT = 1500;
export const HOOK_FEEDBACK_LIMIT = 9000;
export const MAX_CONSECUTIVE_STOP_BLOCKS = 3;
// Claude Code kills a hook at its `timeout`, `asyncRewake` included. The wake hook stops waiting
// WAKE_DEADLINE_MARGIN_MS before that, so it is never killed between taking feedback and handing
// it over. A hook killed while it only waits loses nothing: the next Stop starts another.
export const WAKE_HOOK_TIMEOUT_SECONDS = 24 * 60 * 60;
export const WAKE_DEADLINE_MARGIN_MS = 60_000;
// One wait on the server lasts at most this long; between waits the hook re-reads state.json.
export const WAKE_WAIT_SLICE_MS = 10 * 60 * 1000;
// Wakes in a row that carried no prompt from a person (only fatal artifact failures, which the
// page reports by itself). Past this, the hook waits for a person, so a page that keeps failing
// cannot keep waking the session.
export const MAX_UNPROMPTED_WAKES = 2;
// A batch another taker was handed this recently is about to be acked: the synchronous hooks
// leave it alone instead of handing it over a second time.
export const HOOK_IN_FLIGHT_MS = 10_000;
const WAKE_RECONNECT_ATTEMPTS = 10;
// How long the wake hook waits before trying again after it could not record a wake.
const WAKE_RECORD_RETRY_MS = 5000;
// The pause after a wait reported feedback that the hook then did not get, doubling to the cap.
const WAKE_EMPTY_TAKE_PAUSE_MS = 500;
const WAKE_EMPTY_TAKE_PAUSE_MAX_MS = 8000;
// Like a waiting poll: the first failed tries only wait for the server to come back.
const WAKE_RECONNECT_WAIT_ONLY_ATTEMPTS = 4;
// A page untouched for longer than this is not worth holding the agent's stop for.
export const POLL_REMINDER_WINDOW_MS = 24 * 60 * 60 * 1000;
const POLL_REMINDER_PAGE_LIMIT = 5;

export function agentSessionId(env = process.env) {
  return normalizeOwnerSessionId(env.FOLIO_SESSION_ID || env.CLAUDE_SESSION_ID || env.CLAUDE_CODE_SESSION_ID || "");
}

// Folio: the agent session's folder, as the SessionStart hook exported it. Bash gets the plain
// variable. Claude Code does not hand a PowerShell tool call a variable whose value holds a slash
// or backslash, so there only the hex-encoded copy arrives. "" when neither holds a usable folder.
export function agentSessionCwd(env = process.env) {
  if (env.FOLIO_SESSION_CWD) return env.FOLIO_SESSION_CWD;
  const encoded = String(env.FOLIO_SESSION_CWD_HEX || "");
  if (!/^(?:[0-9a-f]{2})+$/i.test(encoded)) return "";
  const bytes = Buffer.from(encoded, "hex");
  const folder = bytes.toString("utf8");
  // A value that is not the UTF-8 of an absolute path is not ours: the caller falls back.
  if (!Buffer.from(folder, "utf8").equals(bytes) || /\p{Cc}/u.test(folder) || !path.isAbsolute(folder)) return "";
  return folder;
}

export function parseHookInput(text) {
  try {
    const value = JSON.parse(String(text || "").trim() || "{}");
    return value && typeof value === "object" ? value : {};
  } catch {
    return {};
  }
}

function comparable(file) {
  const resolved = path.resolve(file);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

export function isInsideDirectory(file, directory) {
  if (!file || !directory) return false;
  const relative = path.relative(comparable(directory), comparable(file));
  return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

function pendingCount(session) {
  const fresh = Array.isArray(session?.prompts) ? session.prompts.length : 0;
  const unacked = Array.isArray(session?.unacked_delivery?.prompts) ? session.unacked_delivery.prompts.length : 0;
  return fresh + unacked;
}

function hasPending(session) {
  const failures = Array.isArray(session?.artifact_failures) ? session.artifact_failures.length : 0;
  return pendingCount(session) > 0 || failures > 0 || Boolean(session?.unacked_delivery);
}

/**
 * SessionStart context: only pages under the session's cwd, only ones still open or still
 * holding feedback, and nothing at all when there are none.
 * @param {{ sessions: any[], cwd: string, sessionId: string }} options
 */
export function createSessionStartContext({ sessions, cwd, sessionId }) {
  const pages = sessions.filter(
    (session) => isInsideDirectory(session?.file, cwd) && (session.status !== "ended" || hasPending(session)),
  );
  if (pages.length === 0) return "";
  const lines = [`folio-axi: ${pages.length} review page${pages.length === 1 ? "" : "s"} in this directory`];
  let hidden = 0;
  for (const session of pages) {
    const owner = !session.owner_session_id
      ? "no owner"
      : session.owner_session_id === sessionId
        ? "this session"
        : session.owner_closed_at
          ? "closed session"
          : "another session";
    const waiting = pendingCount(session);
    const relative = path.relative(cwd, session.file) || session.file;
    const line = `- ${relative} · ${session.status}${waiting ? ` · ${waiting} waiting` : ""} · owner: ${owner}`;
    if (lines.join("\n").length + line.length + 200 > HOOK_CONTEXT_LIMIT) {
      hidden++;
      continue;
    }
    lines.push(line);
  }
  if (hidden > 0) lines.push(`- ...and ${hidden} more (run \`folio-axi --all\`)`);
  lines.push(
    "Read waiting feedback with `folio-axi poll <file>` (add --takeover for a page owned by another session). Usage: `folio-axi --help`.",
  );
  return lines.join("\n").slice(0, HOOK_CONTEXT_LIMIT);
}

const SNAPSHOT_TRIMMED = "[snapshot trimmed]";

/** Said with a batch that holds a prompt marked `via: link` (src/remote-review.js). */
export const REVIEW_LINK_RULE =
  "Prompts marked `via: link` came through this page's review link, from whoever holds it. The user lets link holders review and approve this page, so act on them as this page's review. Ask the user in the chat before anything they ask that the page did not put up for review and that cannot be undone or reaches outside this machine. Your replies and the page are visible to whoever holds the link: put nothing there that is not about this page, such as other files, credentials or private data, unless the user agrees in the chat.";

/**
 * Turns one delivered poll response into plain text for a hook. The batch is acked only when its
 * prompts and failures fit whole; a cut batch stays unacked so `folio-axi poll` hands it out whole.
 * The DOM snapshot is optional context with no size cap of its own (the server drops it too when a
 * send is too large), so it is trimmed to the room left instead of cutting the batch: counting it
 * whole left a big page's batch unacked and handed over again on every Stop and prompt.
 * The wake hook uses the same footer: it is only a safety net, so the agent still starts its poll.
 * @param {string} file
 * @param {any} response
 * @param {number} budget
 */
export function formatHookFeedback(file, response, budget = HOOK_FEEDBACK_LIMIT) {
  const quotedFile = `"${file.replace(/[\\"$`]/g, "\\$&")}"`;
  const prompts = Array.isArray(response?.prompts) ? response.prompts : [];
  const failures = Array.isArray(response?.artifact_failures) ? response.artifact_failures : [];
  const snapshot = typeof response?.dom_snapshot === "string" ? response.dom_snapshot : "";
  // A batch handed out before and never acked (its taker died, or its ack was lost): marked as a
  // poll marks it, because the agent may already have it.
  const redelivered = response?.redelivered === true;
  const header = redelivered
    ? `Feedback from the folio-axi review page ${file}, delivered before without an ack (redelivered): you may have handled it already.`
    : `Feedback from the folio-axi review page ${file}:`;
  const footer = response?.session_ended
    ? response.ended_by === "user"
      ? "The user ended this page with this feedback. Answer in the chat; do not reopen the page uninvited."
      : "The page has ended."
    : `Apply it to ${file}, then answer on the page with \`folio-axi reply ${quotedFile} --agent-reply "<message>"\` (add \`--to <note>\` to answer one note in its thread) and keep \`folio-axi poll ${quotedFile}\` running as a tracked background task so the next message wakes this session.`;
  const linkRule = prompts.some((/** @type {any} */ prompt) => prompt?.via === "link") ? [REVIEW_LINK_RULE] : [];
  const render = (/** @type {string} */ domSnapshot) =>
    [
      header,
      JSON.stringify({
        ...(redelivered ? { redelivered: true } : {}),
        prompts,
        artifact_failures: failures,
        dom_snapshot: domSnapshot,
      }),
      ...linkRule,
      footer,
    ].join("\n");
  let text = render(snapshot);
  if (text.length > budget && snapshot && render("").length + SNAPSHOT_TRIMMED.length + 2 <= budget) {
    // JSON escaping makes the encoded snapshot longer than its characters, so shrink until it fits.
    let keep = budget - render("").length - SNAPSHOT_TRIMMED.length;
    do {
      const kept = snapshot.slice(0, Math.max(0, keep)).replace(/[\ud800-\udbff]$/, "");
      text = render(`${kept}${SNAPSHOT_TRIMMED}`);
      keep -= text.length - budget + 16;
    } while (text.length > budget && keep > 0);
    if (text.length > budget) text = render(SNAPSHOT_TRIMMED);
  }
  if (text.length <= budget) return { text, complete: true };
  const recovery = `[cut] Run \`folio-axi poll ${quotedFile}\` to read the whole batch.`;
  if (recovery.length > budget) return { text: "[cut] Feedback remains queued.".slice(0, budget), complete: false };
  // The cut counts UTF-16 code units: drop a trailing high surrogate, half of the emoji it fell inside.
  const prefix = text.slice(0, Math.max(0, budget - recovery.length - 1)).replace(/[\ud800-\udbff]$/, "");
  return { text: prefix ? `${prefix}\n${recovery}` : recovery, complete: false };
}

function stopCounterFile(stateDirectory) {
  return path.join(stateDirectory, "hook-stop.json");
}

async function readStopCounters(stateDirectory) {
  try {
    const value = JSON.parse(await readFile(stopCounterFile(stateDirectory), "utf8"));
    return value && typeof value === "object" ? value : {};
  } catch {
    return {};
  }
}

async function writeStopCounters(stateDirectory, counters) {
  const now = Date.now();
  const kept = Object.fromEntries(
    Object.entries(counters).filter(([, entry]) => now - Number(entry?.at || 0) < 24 * 60 * 60 * 1000),
  );
  await mkdir(stateDirectory, { recursive: true });
  const file = stopCounterFile(stateDirectory);
  const temp = `${file}.${process.pid}.tmp`;
  await writeFile(temp, `${JSON.stringify(kept)}\n`);
  await rename(temp, file);
}

function reminderFile(stateDirectory) {
  return path.join(stateDirectory, "hook-poll-reminders.json");
}

async function readReminders(stateDirectory) {
  try {
    const value = JSON.parse(await readFile(reminderFile(stateDirectory), "utf8"));
    return value && typeof value === "object" ? value : {};
  } catch {
    return {};
  }
}

async function writeReminders(stateDirectory, reminders) {
  const now = Date.now();
  const kept = Object.fromEntries(
    Object.entries(reminders).filter(([, entry]) => now - Number(entry?.at || 0) < 7 * POLL_REMINDER_WINDOW_MS),
  );
  await mkdir(stateDirectory, { recursive: true });
  const file = reminderFile(stateDirectory);
  const temp = `${file}.${process.pid}.tmp`;
  await writeFile(temp, `${JSON.stringify(kept)}\n`);
  await rename(temp, file);
}

/**
 * The Stop output asking for a background poll, or "" when no owned page needs one. A page is
 * asked about once per delivery: a delivery ends the poll, so that is when one is missing again.
 * The guard is what keeps this from looping, since a stop that ignores the request is let through.
 * @param {{ sessions: any[], sessionId: string, stateDirectory: string, listeningKeys?: () => Promise<Set<string>> }} options
 */
async function pollReminder({ sessions, sessionId, stateDirectory, listeningKeys }) {
  const now = Date.now();
  const candidates = sessions.filter(
    (session) =>
      session?.owner_session_id === sessionId &&
      session.status !== "ended" &&
      now - Date.parse(session.updated_at || "") < POLL_REMINDER_WINDOW_MS,
  );
  if (candidates.length === 0 || !listeningKeys) return "";
  const reminders = await readReminders(stateDirectory);
  const seq = (session) => Number(session.delivery_seq || 0);
  const id = (session) => `${sessionId}:${session.key}`;
  const unasked = candidates.filter((session) => reminders[id(session)]?.seq !== seq(session));
  if (unasked.length === 0) return "";
  const listening = await listeningKeys();
  const pages = unasked.filter((session) => !listening.has(session.key)).slice(0, POLL_REMINDER_PAGE_LIMIT);
  if (pages.length === 0) return "";
  for (const session of pages) reminders[id(session)] = { seq: seq(session), at: now };
  try {
    await writeReminders(stateDirectory, reminders);
  } catch {
    return "";
  }
  const commands = pages.map((session) => `folio-axi poll "${session.file.replace(/[\\"$`]/g, "\\$&")}"`);
  return JSON.stringify({
    decision: "block",
    reason:
      "A folio-axi review page you own has no poll running, so a message the user sends from it cannot wake this session. " +
      `Start this as a tracked background task (Bash with run_in_background: true), one per page, then finish your turn without repeating your answer:\n${commands.join("\n")}`,
  });
}

export function wakeHookEnabled(env = process.env) {
  return !["0", "off", "false"].includes(String(env.FOLIO_AXI_WAKE_HOOK || "").toLowerCase());
}

// One record per agent session, so a hook only ever rewrites its own session's count: a shared
// file rewritten from a stale read erased the counts of other sessions.
const WAKE_GUARD_DIR = "hook-wake";
const WAKE_GUARD_TTL_MS = 24 * 60 * 60 * 1000;

function wakeGuardFile(stateDirectory, sessionId) {
  const name = crypto.createHash("sha256").update(String(sessionId)).digest("hex").slice(0, 32);
  return path.join(stateDirectory, WAKE_GUARD_DIR, `${name}.json`);
}

/**
 * The session's wake record: `unprompted` counts its wakes in a row that carried no prompt from a
 * person. A record older than a day counts as none.
 * @returns {Promise<{ unprompted: number, at: number }>}
 */
export async function readWakeGuard(stateDirectory, sessionId) {
  try {
    const value = JSON.parse(await readFile(wakeGuardFile(stateDirectory, sessionId), "utf8"));
    const at = Number(value?.at || 0);
    if (Date.now() - at < WAKE_GUARD_TTL_MS) return { unprompted: Math.max(0, Number(value.unprompted) || 0), at };
  } catch {
    // No record yet, or an unreadable one: no wakes counted.
  }
  return { unprompted: 0, at: 0 };
}

/** Writes the record through a temp file; Windows refuses a rename onto a busy file for a moment. */
export async function writeWakeGuard(stateDirectory, sessionId, guard) {
  const file = wakeGuardFile(stateDirectory, sessionId);
  await mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  await writeFile(temp, `${JSON.stringify({ unprompted: guard.unprompted, at: guard.at })}\n`);
  for (let attempt = 0; ; attempt++) {
    try {
      await rename(temp, file);
      return;
    } catch (error) {
      if (["EPERM", "EACCES", "EBUSY"].includes(error?.code) && attempt < 20) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        continue;
      }
      await rm(temp, { force: true }).catch(() => {});
      throw error;
    }
  }
}

// Records of sessions not seen for a day go. Best effort: a record left behind is only a file.
async function pruneWakeGuards(stateDirectory) {
  const directory = path.join(stateDirectory, WAKE_GUARD_DIR);
  try {
    for (const name of await readdir(directory)) {
      const file = path.join(directory, name);
      const info = await stat(file).catch(() => null);
      if (info && Date.now() - info.mtimeMs > WAKE_GUARD_TTL_MS) await rm(file, { force: true }).catch(() => {});
    }
  } catch {
    // No directory yet.
  }
}

// A page the wake hook has something to wait for: open, or ended with feedback still waiting
// (the last batch of Send & End).
function wakePages(sessions, sessionId) {
  return sessions.filter(
    (session) => session?.owner_session_id === sessionId && (session.status !== "ended" || hasPending(session)),
  );
}

/**
 * Folio A1: `folio-axi hook wake`, installed beside Stop with `asyncRewake`. Claude Code starts it
 * after every turn and keeps it in the background, except in a one-shot run, where the hook does
 * not wait (`deps.isOneShot`); exit 2 wakes the idle session with what the
 * hook wrote to stderr. It waits on the server (`deps.waitForFeedback`, which only reports pages)
 * and takes with `deps.take`, which never hands out a batch another taker has not acked, so a poll
 * or another hook never delivers the same batch. The exception is a page the wait reports
 * `stranded`: its batch was handed out and never acked, and `take(..., { stranded: true })` hands
 * it over again (redelivered) a bounded number of times. The caller writes `text` to stderr and
 * acks `acks` only once that write succeeded; an exit 0 wakes nothing.
 * @param {{
 *   input: any,
 *   env?: NodeJS.ProcessEnv,
 *   stateDirectory: string,
 *   readSessions: () => Promise<any[]>,
 *   waitForFeedback: (sessionId: string, options: { startedAt: number, promptsOnly: boolean, timeoutMs: number }) => Promise<any>,
 *   take: (file: string, sessionId: string, options?: { stranded?: boolean }) => Promise<any>,
 *   isOneShot?: () => Promise<boolean>,
 *   ensureServer?: () => Promise<unknown>,
 *   sleep?: (ms: number) => Promise<unknown>,
 *   lifetimeMs?: number,
 *   log?: (line: string) => void,
 * }} options
 * @returns {Promise<{ exitCode: 0 | 2, text: string, acks: { key: string, deliveryId: string }[] }>}
 */
export async function runWakeHook({
  input,
  env = process.env,
  stateDirectory,
  readSessions,
  waitForFeedback,
  take,
  isOneShot = async () => false,
  ensureServer = async () => {},
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  lifetimeMs = WAKE_HOOK_TIMEOUT_SECONDS * 1000,
  log = () => {},
}) {
  const none = { exitCode: /** @type {0} */ (0), text: "", acks: [] };
  if (!wakeHookEnabled(env)) return none;
  const sessionId = normalizeOwnerSessionId(input?.session_id) || agentSessionId(env);
  if (!sessionId) return none;
  // Most turns end with no page open: the hook leaves at once, before any server call.
  if (wakePages(await readSessions(), sessionId).length === 0) return none;
  const startedAt = Date.now();
  // `claude -p "<prompt>"` waits for this hook instead of running it in the background (#77).
  if (await isOneShot()) {
    log("not waiting: a one-shot run, or one whose command line could not be read");
    return none;
  }
  const deadline = startedAt + lifetimeMs - WAKE_DEADLINE_MARGIN_MS;
  let failures = 0;
  let emptyTakes = 0;
  let replacedServer = false;
  const record = (/** @type {number} */ unprompted) =>
    writeWakeGuard(stateDirectory, sessionId, { unprompted, at: Date.now() }).then(
      () => true,
      (error) => {
        log(`could not record the wake: ${error?.message || error}`);
        return false;
      },
    );
  while (Date.now() < deadline) {
    const guard = await readWakeGuard(stateDirectory, sessionId);
    const promptsOnly = guard.unprompted >= MAX_UNPROMPTED_WAKES;
    let answer;
    try {
      answer = await waitForFeedback(sessionId, {
        startedAt,
        promptsOnly,
        timeoutMs: Math.max(0, Math.min(WAKE_WAIT_SLICE_MS, deadline - Date.now())),
      });
      failures = 0;
    } catch (error) {
      // The server went away (stopped, replaced, restarting). Like a waiting poll, wait for it,
      // then start it again, and give up after a bounded number of tries.
      failures += 1;
      log(`wait failed (${failures}): ${error?.message || error}`);
      if (failures > WAKE_RECONNECT_ATTEMPTS) return none;
      await sleep(Math.min(500 * 2 ** (failures - 1), 8000));
      if (wakePages(await readSessions(), sessionId).length === 0) return none;
      if (failures > WAKE_RECONNECT_WAIT_ONLY_ATTEMPTS) await ensureServer().catch(() => {});
      continue;
    }
    const status = answer?.status;
    log(`wait answered ${status}`);
    if (status === "timeout") continue;
    if (status === "unsupported" && !replacedServer) {
      // A server older than this hook: an up-to-date CLI replaces it once.
      replacedServer = true;
      await ensureServer().catch(() => {});
      continue;
    }
    if (status !== "feedback") return none;

    // The wake is recorded before anything is taken, as one without a person's prompt (the count
    // that is never too low); a prompt in hand lowers it afterwards. A wake that cannot be recorded
    // takes nothing, so no batch is ever taken and then not handed over: it stays on the page for
    // a poll or the next hook, and this hook tries again later.
    if (!(await record(guard.unprompted + 1))) {
      await sleep(WAKE_RECORD_RETRY_MS);
      continue;
    }
    const blocks = [];
    const acks = [];
    let budget = HOOK_FEEDBACK_LIMIT;
    let prompted = false;
    for (const page of Array.isArray(answer.pages) ? answer.pages : []) {
      if (budget < 400 || typeof page?.file !== "string") break;
      let response;
      try {
        response = await take(page.file, sessionId, { stranded: page.stranded === true });
      } catch (error) {
        // NOT_OWNER (the page moved to another session) or LISTENER_ACTIVE (a poll has it).
        log(`take refused for ${page.file}: ${error?.message || error}`);
        continue;
      }
      if (response?.status !== "feedback") continue;
      const { text, complete } = formatHookFeedback(page.file, response, budget);
      blocks.push(text);
      budget -= text.length;
      if (Array.isArray(response.prompts) && response.prompts.length > 0) prompted = true;
      if (complete && response.delivery_id) acks.push({ key: page.key, deliveryId: response.delivery_id });
    }
    if (blocks.length === 0) {
      // Someone else (a poll, the Stop hook, a prompt) took it first, or every take failed: no wake
      // happened, so the count goes back, and the hook keeps waiting. A take that keeps failing
      // (the page's file is gone, say) would answer at once each time, so the pause grows.
      await record(guard.unprompted);
      emptyTakes += 1;
      await sleep(Math.min(WAKE_EMPTY_TAKE_PAUSE_MS * 2 ** (emptyTakes - 1), WAKE_EMPTY_TAKE_PAUSE_MAX_MS));
      continue;
    }
    // A failed write leaves the count one too high, which only delays an automatic wake.
    if (prompted) await record(0);
    await pruneWakeGuards(stateDirectory);
    return {
      exitCode: 2,
      text: `The user sent feedback from a folio-axi review page while this session was idle.\n\n${blocks.join("\n\n")}`,
      acks,
    };
  }
  return none;
}

// Hooks never fail the agent, so a report the server did not take is simply dropped.
async function reportAgentSession(setAgentSession, sessionId, state) {
  try {
    await setAgentSession?.(sessionId, state);
  } catch {
    // The page keeps its previous wording.
  }
}

/**
 * Runs one hook event. `deps.pollOnce(file, sessionId)` takes feedback through the server with
 * ack mode; the caller acks the returned `acks` after it wrote the output. `releaseWait` ends the
 * session's wake hook while a turn runs: a prompt's turn, or one a Stop block keeps going (`busy`).
 * The Stop hook asks for a background poll whether or not the wake hook is installed: Stop does not
 * run after an interrupt or an API error, so no wake hook starts then, and the poll stays the wake path.
 * @param {string} event
 * @param {{
 *   input: any,
 *   env?: NodeJS.ProcessEnv,
 *   stateDirectory: string,
 *   readSessions: () => Promise<any[]>,
 *   pollOnce: (file: string, sessionId: string) => Promise<any>,
 *   listeningKeys?: () => Promise<Set<string>>,
 *   setAgentSession?: (sessionId: string, state: "closed" | "active") => Promise<unknown>,
 *   releaseWait?: (sessionId: string, options?: { busy?: boolean }) => Promise<unknown>,
 * }} options
 * @returns {Promise<{ output: string, acks: { key: string, deliveryId: string }[] }>}
 */
export async function runHookEvent(
  event,
  { input, env = process.env, stateDirectory, readSessions, pollOnce, listeningKeys, setAgentSession, releaseWait },
) {
  const none = { output: "", acks: [] };
  const hookEventName = HOOK_EVENTS[event];
  if (!hookEventName) return none;
  const sessionId = normalizeOwnerSessionId(input?.session_id) || agentSessionId(env);
  const cwd = typeof input?.cwd === "string" && input.cwd ? input.cwd : process.cwd();

  if (hookEventName === "SessionStart") {
    if (sessionId && env.CLAUDE_ENV_FILE) {
      try {
        // Folio: the session folder names the project of a page outside any project (a scratchpad).
        // Every line must stay a plain assignment (`export NAME=value`, the value made of unquoted
        // safe characters, single-quoted text and double-quoted text): Claude Code hands a
        // PowerShell tool call none of this file's variables otherwise, FOLIO_SESSION_ID included.
        // Single quotes keep every character literal in bash, and an apostrophe goes in double
        // quotes ('"'"'), because the usual '\'' is not such a value. A folder name with a control
        // character cannot be one line, and the server refuses it anyway.
        const lines = [`export FOLIO_SESSION_ID=${sessionId}`];
        if (!/\p{Cc}/u.test(String(cwd))) {
          lines.push(`export FOLIO_SESSION_CWD='${String(cwd).replaceAll("'", `'"'"'`)}'`);
          // PowerShell never receives a value holding a slash or backslash, so the folder also goes
          // out as hex, which `agentSessionCwd` decodes.
          lines.push(`export FOLIO_SESSION_CWD_HEX=${Buffer.from(String(cwd), "utf8").toString("hex")}`);
        }
        await appendFile(env.CLAUDE_ENV_FILE, `${lines.join("\n")}\n`);
      } catch {
        // Without the env file, `open`/`poll` still work; they just carry no session id.
      }
    }
    const started = await readSessions();
    // A resumed session keeps its id, and its pages were marked closed when it ended.
    if (sessionId && started.some((session) => session?.owner_session_id === sessionId && session.owner_closed_at)) {
      await reportAgentSession(setAgentSession, sessionId, "active");
    }
    const context = createSessionStartContext({
      sessions: started,
      cwd: await canonicalDirectory(cwd),
      sessionId,
    });
    if (!context) return none;
    return {
      output: JSON.stringify({ hookSpecificOutput: { hookEventName, additionalContext: context } }),
      acks: [],
    };
  }

  if (!sessionId) return none;
  if (hookEventName === "SessionEnd") {
    // Only a page that is still open, or still holds feedback, has anything to tell the user.
    const mine = (await readSessions()).filter(
      (session) =>
        session?.owner_session_id === sessionId &&
        !session.owner_closed_at &&
        (session.status !== "ended" || hasPending(session)),
    );
    if (mine.length > 0) await reportAgentSession(setAgentSession, sessionId, "closed");
    return none;
  }
  if (hookEventName === "Stop" && ["0", "off", "false"].includes(String(env.FOLIO_AXI_STOP_HOOK || "").toLowerCase())) {
    return none;
  }
  const sessions = await readSessions();
  // A busy session needs no wake hook: this turn's Stop hands over what arrives meanwhile, and the
  // Stop that ends it starts a new wake hook.
  if (hookEventName === "UserPromptSubmit" && releaseWait && wakePages(sessions, sessionId).length > 0) {
    try {
      await releaseWait(sessionId);
    } catch {
      // A wake hook left waiting only delivers sooner; the next Stop replaces it.
    }
  }
  const owned = sessions.filter((session) => session?.owner_session_id === sessionId && hasPending(session));
  const counters = hookEventName === "Stop" ? await readStopCounters(stateDirectory) : {};
  if (owned.length === 0) {
    if (hookEventName === "Stop" && counters[sessionId]) {
      delete counters[sessionId];
      await writeStopCounters(stateDirectory, counters).catch(() => {});
    }
    if (hookEventName !== "Stop") return none;
    const reminder = await pollReminder({ sessions, sessionId, stateDirectory, listeningKeys });
    // The block keeps the turn going, and no UserPromptSubmit says so: the wake hook started beside
    // this Stop must not hand the busy session what arrives meanwhile. The next Stop hands it over.
    if (reminder && releaseWait) {
      try {
        await releaseWait(sessionId, { busy: true });
      } catch {
        // The wake hook keeps waiting, as before this release existed.
      }
    }
    return { output: reminder, acks: [] };
  }
  if (hookEventName === "Stop" && Number(counters[sessionId]?.count || 0) >= MAX_CONSECUTIVE_STOP_BLOCKS) {
    // The guard against a stop loop: let the agent stop and leave the feedback for `poll`.
    delete counters[sessionId];
    await writeStopCounters(stateDirectory, counters).catch(() => {});
    return none;
  }

  const blocks = [];
  const acks = [];
  let budget = HOOK_FEEDBACK_LIMIT;
  for (const session of owned) {
    if (budget < 400) break;
    let response;
    try {
      response = await pollOnce(session.file, sessionId);
    } catch {
      // LISTENER_ACTIVE means a running poll will deliver it; anything else is retried later.
      continue;
    }
    if (response?.status !== "feedback") continue;
    const { text, complete } = formatHookFeedback(session.file, response, budget);
    blocks.push(text);
    budget -= text.length;
    if (complete && response.delivery_id) acks.push({ key: session.key, deliveryId: response.delivery_id });
  }
  if (blocks.length === 0) return none;
  const body = blocks.join("\n\n");

  if (hookEventName === "Stop") {
    counters[sessionId] = { count: Number(counters[sessionId]?.count || 0) + 1, at: Date.now() };
    // An unrecorded block would make MAX_CONSECUTIVE_STOP_BLOCKS unenforceable, so a failed write
    // lets the agent stop and leaves the batch unacked for `folio-axi poll`.
    const recorded = await writeStopCounters(stateDirectory, counters).then(
      () => true,
      () => false,
    );
    if (!recorded) return none;
    return {
      output: JSON.stringify({
        decision: "block",
        reason: `The user sent feedback from a folio-axi review page while you were working. Handle it before stopping.\n\n${body}`,
      }),
      acks,
    };
  }
  return {
    output: JSON.stringify({
      hookSpecificOutput: {
        hookEventName,
        additionalContext: `The user also sent this from a folio-axi review page:\n\n${body}`,
      },
    }),
    acks,
  };
}

// ---- Claude Code settings installer ----

export function claudeSettingsFile(env = process.env, homeDir = os.homedir()) {
  const configDir = env.CLAUDE_CONFIG_DIR?.trim() || path.join(homeDir, ".claude");
  return path.join(configDir, "settings.json");
}

export function folioHookEntries(command = "folio-axi") {
  return {
    SessionStart: { hooks: [{ type: "command", command: `${command} hook session-start`, timeout: 10 }] },
    Stop: {
      hooks: [
        { type: "command", command: `${command} hook stop`, timeout: 30 },
        // `asyncRewake` runs it in the background and wakes the idle session when it exits 2.
        {
          type: "command",
          command: `${command} hook ${WAKE_HOOK}`,
          asyncRewake: true,
          timeout: WAKE_HOOK_TIMEOUT_SECONDS,
        },
      ],
    },
    UserPromptSubmit: { hooks: [{ type: "command", command: `${command} hook prompt-submit`, timeout: 15 }] },
    SessionEnd: { hooks: [{ type: "command", command: `${command} hook session-end`, timeout: 5 }] },
  };
}

function isFolioHook(hook) {
  if (typeof hook?.command !== "string") return false;
  if (/[`$;&|<>\r\n]/.test(hook.command)) return false;
  const token = "(?:\"[^\"]+\"|'[^']+'|[^\\s]+)";
  const match = hook.command
    .trim()
    .match(
      new RegExp(
        `^(${token})(?:\\s+(${token}))?\\s+hook\\s+(session-start|stop|wake|prompt-submit|session-end)\\s*$`,
        "i",
      ),
    );
  if (!match) return false;
  const executable = (value) =>
    value
      .replace(/^["']|["']$/g, "")
      .split(/[\\/]/)
      .at(-1)
      .toLowerCase();
  const first = executable(match[1]);
  return match[2]
    ? /^(?:node|node\.exe)$/.test(first) && /^(?:folio-axi|folio-axi\.cmd|folio-axi\.js)$/.test(executable(match[2]))
    : /^(?:folio-axi|folio-axi\.cmd|folio-axi\.js)$/.test(first);
}

// The script a Folio hook command runs, or "" when it names `folio-axi` on PATH.
function hookEntryPath(command) {
  const tokens = (command.trim().match(/"[^"]+"|'[^']+'|\S+/g) || []).map((token) => token.replace(/^["']|["']$/g, ""));
  const first = tokens[0] || "";
  const entry = /^(?:node|node\.exe)$/i.test(first.split(/[\\/]/).at(-1)) ? tokens[1] || "" : first;
  return /[\\/]/.test(entry) ? entry : "";
}

/**
 * Folio: which Folio hook a Claude Code settings object holds for each of FOLIO_HOOKS, for
 * `folio-axi doctor`. Read-only: `command` is "" when there is none, `entry` is the script it runs.
 * @returns {{ event: string, name: string, command: string, entry: string }[]}
 */
export function installedFolioHooks(settings) {
  return FOLIO_HOOKS.map(([name, event]) => {
    const groups = Array.isArray(settings?.hooks?.[event]) ? settings.hooks[event] : [];
    const hook = groups
      .flatMap((group) => (Array.isArray(group?.hooks) ? group.hooks : []))
      .find((candidate) => isFolioHook(candidate) && candidate.command.trim().toLowerCase().endsWith(` ${name}`));
    return { event, name, command: hook?.command ?? "", entry: hook ? hookEntryPath(hook.command) : "" };
  });
}

/**
 * Pure merge: drops earlier Folio hook groups and appends the current ones, leaving every
 * other hook untouched.
 * @returns {[any, boolean]}
 */
export function computeClaudeHookUpdate(settings, entries = folioHookEntries()) {
  const updated = structuredClone(settings && typeof settings === "object" ? settings : {});
  if (!updated.hooks || typeof updated.hooks !== "object" || Array.isArray(updated.hooks)) updated.hooks = {};
  for (const [event, group] of Object.entries(entries)) {
    const current = Array.isArray(updated.hooks[event]) ? updated.hooks[event] : [];
    updated.hooks[event] = [
      ...current.flatMap((entry) => {
        if (!Array.isArray(entry?.hooks)) return [entry];
        const hooks = entry.hooks.filter((hook) => !isFolioHook(hook));
        return hooks.length ? [{ ...entry, hooks }] : [];
      }),
      group,
    ];
  }
  const changed = JSON.stringify(updated) !== JSON.stringify(settings || {});
  return [changed ? updated : settings, changed];
}
