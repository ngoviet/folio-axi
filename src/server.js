import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import { open, readFile, realpath, stat } from "node:fs/promises";
import { createServer, get as httpGet } from "node:http";
import { isIP } from "node:net";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import chokidar from "chokidar";
import express from "express";

import {
  classifySevereTextOverflow,
  classifyMaterialRectEscape,
  createArtifactSdk,
  deriveAttachmentNoticeState,
  deriveLavishQueueKey,
  findStableLayoutFindings,
  isMaterialPageOverflow,
  isModeToggleHotkeyEvent,
  isNativeInteractiveControl,
  isNearTotalOcclusion,
  isTrustedAttachmentResult,
  attachmentSizeError,
  acceptedImageTypes,
  classifyAttachmentBatch,
  partitionDroppedFiles,
  planClipboardPaste,
  MODE_TOGGLE_HOTKEY_KEY,
} from "./artifact-sdk.js";
import {
  activeLayoutWarningCount,
  resolveDiagnosticViewportClasses,
  serializeLayoutWarnings,
} from "./layout-warnings.js";
import * as artifactRevisions from "./artifact-revisions.js";
import * as mermaidNode from "./mermaid-node.js";
import * as tableCellHelpers from "./table-cell.js";
import { extractMermaidSources, whiteboardSourceHash } from "./mermaid-source.js";
import { createExcalidrawLibraryCache, excalidrawLibrariesDir } from "./whiteboard-library-store.js";
import { parseLibraryIconDirectives } from "./whiteboard-libraries.js";
import {
  isValidDiagramIndex,
  whiteboardFeedbackPaths,
  isValidWhiteboardKey,
  loadWhiteboard,
  saveWhiteboard,
  writeWhiteboardFeedbackFiles,
} from "./whiteboard-store.js";
import {
  buildSelfContainedHtml,
  exportFileName,
  exportWarningSummaries,
  splitExportWarnings,
} from "./export-bundle.js";
import {
  assertShownDestination,
  BLOCKED_SHARE_BACKEND,
  hostRejectedShareWrite,
  publishedDespiteError,
  publishToHtmlApp,
  shareBackend,
} from "./html-app.js";
import {
  findNoteRoot,
  normalizeNoteId,
  openDeliveryNotes,
  chatWithoutLocalFiles,
  serializeChat,
  serializeChatAckIds,
  serializeChatSync,
} from "./chat-messages.js";
import {
  DraftTooLargeError,
  MAX_DRAFT_PROMPTS,
  normalizeDraftSeq,
  normalizeDraftTabId,
  serializeDrafts,
} from "./review-drafts.js";
import { formatServerLogLine, serverStdioIsTimestamped } from "./server-log.js";
import {
  CARD_FOREIGN_CONTENT_SELECTOR,
  cardViTable,
  compileChromeTable,
  createChromeLocalizerJs,
  createDomLocalizer,
  localizeChromeText,
} from "./chrome-i18n.js";
import { injectLavishSdk } from "./html-transform.js";
import {
  bindHost,
  extraAllowedHosts,
  hostForUrl,
  IPV6_LOOPBACK_HOST,
  isWildcardHost,
  LISTEN_HOST_LOOKUP_TIMEOUT,
  LOOPBACK_HOST,
  resolveConcreteListenHosts,
  resolveLinkHost,
  resolveListenHosts,
  sanitizeListenHosts,
  stateId,
  stateIds,
  withConfiguredHost,
  withConfiguredServerSettings,
  withConfiguredShareBackend,
} from "./paths.js";
import { detectTailscale } from "./tailscale.js";
import { artifactTreeRoot, isArtifactPathError, isHtmlPath, resolveAllowedArtifactFile } from "./artifact-path.js";
import { canonicalFile, normalizeOwnerSessionId, SessionStore, sessionKey } from "./session-store.js";
import { AsyncMutex } from "./async-mutex.js";
import { localInterfaceAddresses } from "./local-address.js";
import { pageInfoFor, projectForFile } from "./project-info.js";
import { generateSharePassword } from "./share-password.js";
import { createRemoteLinks, createRemoteReview, REMOTE_LINK, resolveRemoteAccess } from "./remote-review.js";
import {
  ACCEPTED_IMAGE_MIME,
  isValidAttachmentKey,
  removeAttachment,
  resolveAttachment,
  resolveAttachmentConfig,
  statAttachmentForServe,
  sweepAttachments,
  writeAttachment,
} from "./attachment-store.js";

const chromeClientUrl = new URL("./chrome-client.js", import.meta.url);
const chromeCssUrl = new URL("./chrome.css", import.meta.url);
const designAssetUrls = {
  "daisyui.css": {
    packaged: new URL("./design/daisyui.css", import.meta.url),
    source: new URL("../node_modules/daisyui/daisyui.css", import.meta.url),
    type: "text/css",
  },
  "daisyui-themes.css": {
    packaged: new URL("./design/daisyui-themes.css", import.meta.url),
    source: new URL("../node_modules/daisyui/themes.css", import.meta.url),
    type: "text/css",
  },
  "tailwindcss-browser.js": {
    packaged: new URL("./design/tailwindcss-browser.js", import.meta.url),
    source: new URL("../node_modules/@tailwindcss/browser/dist/index.global.js", import.meta.url),
    type: "application/javascript",
  },
};

const DEFAULT_IDLE_TIMEOUT_MS = 30 * 60_000;
const WHITEBOARD_CHANNEL_TOKEN_TTL_MS = 5 * 60_000;
const NETWORK_RECONCILE_CACHE_MS = 1_000;
// Every concrete address gets this retry budget, not just the Tailscale one: an interface that is
// still coming up fails the same way whichever host names it, and the single-pinned-host case has
// no second listener to fall back on.
const BIND_RETRY_DELAYS_MS = [100, 250, 500];
// A requested address that still has not bound after that budget is retried in the background for
// the life of the process (the last delay repeats), so a tailnet address held by a stale daemon or
// absent while Tailscale restarts comes back without anyone restarting Folio.
const BIND_RECOVERY_DELAYS_MS = [1_000, 2_000, 5_000, 10_000, 30_000];
const LOOPBACK_OWNER_PROBE_TIMEOUT_MS = 500;
const WEBSOCKET_CLOSE_GRACE_MS = 250;
// A half-open socket (a slept laptop, a dropped tailnet path) never emits `close`, so without an
// application-level ping the server keeps counting a reviewer who is gone - which silently
// suppresses idle shutdown and makes presence wrong. Reaped on the next heartbeat after one
// unanswered ping.
const LIVE_EVENT_HEARTBEAT_MS = 30_000;
const DEFAULT_BROWSER_DISCONNECT_GRACE_MS = null;
// An escaped popup can navigate to an artifact-owned HTML or SVG asset on the
// server origin. Keep every artifact response sandboxed at the response layer
// so active documents stay opaque-origin even when they are top-level. The one
// exception is PASSIVE_MEDIA_TYPES below.
const ARTIFACT_CONTENT_SECURITY_POLICY =
  "sandbox allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox allow-downloads";
// Video and audio assets that a top-level tab must be able to play, so the asset route serves
// them without the sandbox (see the comment there). The list is by extension and the route sends
// this exact type with nosniff, so no other bytes can ride on it. Raster images already render in
// an opaque-origin document, and SVG, HTML and XML can run script, so they all keep the sandbox.
const PASSIVE_MEDIA_TYPES = new Map([
  [".mp4", "video/mp4"],
  [".m4v", "video/mp4"],
  [".webm", "video/webm"],
  [".ogv", "video/ogg"],
  [".mov", "video/quicktime"],
  [".mp3", "audio/mpeg"],
  [".m4a", "audio/mp4"],
  [".aac", "audio/aac"],
  [".wav", "audio/wav"],
  [".flac", "audio/flac"],
  [".ogg", "audio/ogg"],
  [".oga", "audio/ogg"],
  [".opus", "audio/ogg"],
]);
// Sweep orphaned/expired attachments periodically, not just at startup: a
// detached server can run for days, and an upload whose /prompts follow-up never
// arrived would otherwise linger until the next restart.
const ATTACHMENT_SWEEP_INTERVAL_MS = 60 * 60_000;
// Folio: how long after startup the stale-page pass waits. A restart cuts every poll and review
// tab off; polls reattach within about 40 seconds and a tab within seconds (a throttled background
// tab within a minute), and only then does "nobody is on this page" mean anything.
const STALE_OPEN_SWEEP_DELAY_MS = 2 * 60_000;
// The reasons a caller may name for shutting this server down. Each one drives a different line
// in the chrome's outdated banner, so an unknown value is dropped rather than passed through to
// text the user would read as a fact.
const SHUTDOWN_REASONS = new Set(["upgrade", "local-build", "stop"]);
const AGENT_LISTENER_LABEL = "agent-listener";

// Live-reload coalescing. A normal save is one reload after a short debounce. While a queued
// layout-warning batch is outstanding, the agent is applying several related edits, so widen the
// window: the user asked for one group of fixes and should get one artifact refresh for it.
export const RELOAD_DEBOUNCE_MS = 100;
export const BATCH_RELOAD_DEBOUNCE_MS = 900;

// The whiteboard frame bundle (Excalidraw + Mermaid converter + React) is
// produced by `scripts/build.js` into dist/whiteboard. Packaged runs find it
// next to the served bundle; source runs (node bin/folio-axi.js) fall back to
// the repo's dist output, so `pnpm run build` must have run at least once.
export function defaultWhiteboardAssetsDir() {
  const packaged = fileURLToPath(new URL("./whiteboard", import.meta.url));
  if (existsSync(packaged)) return packaged;
  return fileURLToPath(new URL("../dist/whiteboard", import.meta.url));
}

// Whiteboard scene saves carry full Excalidraw scenes (and, at queue time, a
// PNG preview data URL), which outgrow the default 2 MB JSON cap. Only the
// whiteboard write routes get the larger limit.
export function isWhiteboardWriteApiPath(pathname) {
  return /^\/api\/[0-9a-f]{16}\/whiteboard\/\d{1,3}(\/feedback-files)?$/.test(String(pathname || ""));
}

// The attachment upload carries raw image bytes, not JSON, so it bypasses both
// JSON body parsers and is read straight from the request stream by the route.
export function isAttachmentUploadApiPath(pathname) {
  return /^\/api\/[0-9a-f]{16}\/attachments$/.test(String(pathname || ""));
}

// Read the raw upload body, buffering at most `maxBytes` but always draining the
// stream to its end. If the body exceeds the cap it resolves `{ tooLarge: true }`
// (bytes discarded) rather than aborting mid-stream, so the caller can send a clean
// 413 the browser reliably receives even while it is still uploading a large file.
export function readAttachmentUploadBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let overCap = false;
    let settled = false;
    const cleanup = () => {
      req.off("data", onData);
      req.off("end", onEnd);
      req.off("error", onError);
      req.off("aborted", onAborted);
      req.off("close", onClose);
    };
    const onData = (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        // Stop buffering but keep consuming so the response is not sent while the
        // request body is still in flight.
        overCap = true;
        chunks.length = 0;
      } else {
        chunks.push(chunk);
      }
    };
    const onEnd = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(overCap ? { tooLarge: true, buffer: null } : { tooLarge: false, buffer: Buffer.concat(chunks) });
    };
    const onError = (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };
    const onAborted = () => onError(new Error("attachment upload aborted"));
    // Safety net: if the socket closes before "end" (client aborted mid-upload),
    // reject rather than leaving the route awaiting a promise that never settles.
    const onClose = () => {
      if (!settled) onError(new Error("attachment upload connection closed"));
    };
    req.on("data", onData);
    req.on("end", onEnd);
    req.on("error", onError);
    req.on("aborted", onAborted);
    req.on("close", onClose);
  });
}

// The signed payload carries the session key, so a token is a capability for
// exactly one session. Without that binding any token - including one minted by
// a request that named no session - authenticated an arbitrary session's
// whiteboard channel. The wire format stays `${issuedAt}.${nonce}.${signature}`;
// the key is signed over, never transmitted in the token.
function whiteboardChannelPayload(issuedAt, nonce, sessionKey) {
  return `${issuedAt}.${nonce}.${sessionKey}`;
}

export function createWhiteboardChannelToken(secret, sessionKey, now = Date.now()) {
  const nonce = crypto.randomBytes(24).toString("base64url");
  const signature = crypto
    .createHmac("sha256", secret)
    .update(whiteboardChannelPayload(now, nonce, String(sessionKey || "")))
    .digest("base64url");
  return `${now}.${nonce}.${signature}`;
}

export function isValidWhiteboardChannelToken(token, secret, sessionKey, now = Date.now()) {
  if (!isValidWhiteboardKey(sessionKey)) return false;
  const [issuedAtText, nonce, signature, extra] = String(token || "").split(".");
  if (extra !== undefined || !/^\d{13}$/.test(issuedAtText) || !/^[A-Za-z0-9_-]{32}$/.test(nonce)) return false;
  const issuedAt = Number(issuedAtText);
  if (!Number.isSafeInteger(issuedAt) || issuedAt > now || now - issuedAt > WHITEBOARD_CHANNEL_TOKEN_TTL_MS)
    return false;
  const expected = crypto
    .createHmac("sha256", secret)
    .update(whiteboardChannelPayload(issuedAtText, nonce, String(sessionKey)))
    .digest("base64url");
  const actualBuffer = Buffer.from(signature || "", "utf8");
  const expectedBuffer = Buffer.from(expected, "utf8");
  return actualBuffer.length === expectedBuffer.length && crypto.timingSafeEqual(actualBuffer, expectedBuffer);
}

// A detached server should not live forever. When no browser chrome or agent poll
// are connected for this long, the server shuts itself down so it stops dangling. The next
// `folio-axi <file>` invocation re-spawns a fresh server and adopts resumable sessions from
// state.json. Browser-ended sessions still require the explicit --reopen opt-in. Set
// FOLIO_AXI_IDLE_TIMEOUT_MS to 0/off to disable, or to a custom millisecond budget.
export function resolveIdleTimeoutMs(env = process.env) {
  const raw = env.FOLIO_AXI_IDLE_TIMEOUT_MS?.trim();
  if (raw === undefined || raw === "") return DEFAULT_IDLE_TIMEOUT_MS;
  if (raw === "0" || raw.toLowerCase() === "off") return null;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) return DEFAULT_IDLE_TIMEOUT_MS;
  return Math.min(value, 2147483647);
}

// How long an active poll waits for a review page to reconnect after the last one drops before it
// returns browser_disconnected. Folio's default is forever: the poll is what wakes an idle agent
// session, and a closed tab, locked phone or hidden pane must not cost the user that path. Set
// FOLIO_AXI_DISCONNECT_GRACE_MS to a millisecond budget to release the poll; unset or 0/off means
// a disconnect never releases it (only feedback, an end, or its own
// timeout does). Both resolvers clamp to 2147483647 ms, setTimeout's maximum; a larger delay would
// overflow and fire after about 1 ms.
export function resolveBrowserDisconnectGraceMs(env = process.env) {
  const raw = env.FOLIO_AXI_DISCONNECT_GRACE_MS?.trim();
  if (raw === undefined || raw === "") return DEFAULT_BROWSER_DISCONNECT_GRACE_MS;
  if (raw === "0" || raw.toLowerCase() === "off") return null;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) return DEFAULT_BROWSER_DISCONNECT_GRACE_MS;
  return Math.min(value, 2147483647);
}

/**
 * @param {{ [key: string]: any }} [options]
 */
export async function serve({
  env = process.env,
  port,
  stateFile,
  version = "",
  debug = false,
  log = null,
  pollHeartbeatMs = 15_000,
  liveEventHeartbeatMs = LIVE_EVENT_HEARTBEAT_MS,
  browserDisconnectGraceMs = resolveBrowserDisconnectGraceMs(env),
  idleTimeoutMs = resolveIdleTimeoutMs(),
  host: hostOption,
  hosts,
  linkHost: linkHostName,
  allowedHosts,
  detectTailscale: detectTailscaleFn,
  lookupHost,
  extraListenHosts = [],
  bindRecoveryDelaysMs = BIND_RECOVERY_DELAYS_MS,
  whiteboardAssetsDir = defaultWhiteboardAssetsDir(),
  staleOpenMs: staleOpenMsOption,
  staleSweepDelayMs = STALE_OPEN_SWEEP_DELAY_MS,
  agentWaitStrandedMs = AGENT_WAIT_STRANDED_MS,
  agentWaitStopGraceMs = AGENT_WAIT_STOP_GRACE_MS,
} = {}) {
  // Keep the transport dependency off fast metadata paths such as `--version`.
  const { WebSocket, WebSocketServer } = await import("ws");
  // Folio: with no FOLIO_AXI_HOST in the environment, config.json beside the state file may name
  // one, so a server respawned from a session that never had the variable keeps its address.
  const hostEnv = withConfiguredHost(env, stateFile ? path.dirname(stateFile) : "");
  // The settings only the server reads come from the same file for the same reason (`index`,
  // `staleOpenDays`, `linkHost`, `allowedHosts`). The variable wins, and so does an explicit option.
  const settingsEnv = withConfiguredServerSettings(env, stateFile ? path.dirname(stateFile) : "");
  // Read per use, so setting up a share server needs no restart.
  const shareEnv = () => withConfiguredShareBackend(env, stateFile ? path.dirname(stateFile) : "");
  const shownShareBackend = () => {
    try {
      return shareBackend(shareEnv());
    } catch {
      return BLOCKED_SHARE_BACKEND;
    }
  };
  const extraHosts = allowedHosts ?? extraAllowedHosts(settingsEnv);
  const staleOpenMs = staleOpenMsOption === undefined ? resolveStaleOpenMs(settingsEnv) : staleOpenMsOption;
  const host = hostOption ?? bindHost(hostEnv);
  const envHost = hostEnv.FOLIO_AXI_HOST?.trim();
  const autoTailscale = !envHost;
  const detect = detectTailscaleFn === undefined ? detectTailscale : detectTailscaleFn;
  const tailscale = !hosts?.length && autoTailscale && typeof detect === "function" ? await detect() : null;
  const requestedListenHosts = sanitizeListenHosts(
    hosts?.length
      ? [...hosts, ...extraListenHosts]
      : resolveListenHosts({ host, env: hostEnv, tailscale, extraHosts: extraListenHosts }),
  );
  const lookupOptions = lookupHost ? { lookup: lookupHost } : {};
  /** @type {Map<string, Error>} */
  const unresolved = new Map();
  const listenHosts = await resolveConcreteListenHosts(requestedListenHosts, {
    ...lookupOptions,
    keepUnresolved: true,
    unresolved,
  });
  const activeTailscaleNetwork = tailscaleNetworkKey(tailscale);
  const serverStateId = stateId(stateFile);
  const serverStateIds = stateIds(stateFile);
  const serverProcessId = crypto.randomUUID();
  let tailscalePhoneReady = false;
  let tailscaleDetectionWarning = typeof tailscale?.warning === "string" ? tailscale.warning : "";
  // Requested addresses that have not bound yet, with the last error for each. Background recovery
  // keeps retrying them and every surface that reports network health reads them from here, so a
  // failed tailnet bind is never just one log line nobody sees.
  /** @type {Map<string, Error>} */
  const pendingBinds = new Map();
  let resolvedLinkHost = linkHostName ?? resolveLinkHost({ env: settingsEnv, tailscale, fallbackHost: host });
  // Declared before anything listens: a live-event client or /shutdown can reach these handlers
  // the moment the first listener binds, while later addresses are still retrying. Declaring them
  // after the bind loop made that window a TDZ ReferenceError that crashed restarted servers.
  let idleTimer = null;
  let attachmentSweepTimer = null;
  let bindRecoveryTimer = null;
  let staleSweepTimer = null;
  const app = express();
  const store = new SessionStore(stateFile);
  // Folio: ended pages used to pile up in state.json for ever; drop the ones ended long ago.
  void store.pruneEndedSessions(endedSessionRetentionMs()).catch(() => {});
  const events = new EventEmitter();
  // Folio: every waiting poll adds one listener per event and removes it on exit, so more than ten
  // pages waiting at once is normal use, not a leak (`server.log` filled with false warnings).
  events.setMaxListeners(0);
  const watchers = new Map();
  const activePolls = new Map();
  const deliveredFeedback = new Set();
  const pollOwnershipLock = new AsyncMutex();
  // Folio A1: the wake hooks waiting on `/api/agent-wait`, one per agent session.
  // A page whose owner's wake hook waits counts as listened to, so its presence changes with it.
  const agentWaits = createAgentWaits({
    store,
    events,
    activePolls,
    strandedMs: agentWaitStrandedMs,
    stopGraceMs: agentWaitStopGraceMs,
    onConnectionsChanged: () => refreshIdleTimer(),
    onListenedChanged: (keys) => {
      for (const key of keys) events.emit("agent-presence", key, livePresence(key));
    },
  });
  /** The presence a review tab of `key` is told: a poll, then a waiting wake hook, count as listeners. */
  function livePresence(key) {
    return computePresence(key, activePolls, deliveredFeedback, agentWaits.listened);
  }
  // Keyed by session so a version-driven shutdown can reload the one chrome whose artifact is
  // being reopened and leave every other open review page on screen. Current chromes use a
  // WebSocket, while the legacy SSE route remains available during rolling local upgrades.
  const liveEventClients = new Map();
  const browserDisconnectTimers = new Map();
  const browserDisconnectPending = new Set();
  const whiteboardChannelSecret = crypto.randomBytes(32);
  // Sessions with at least one warning the user queued that has not been re-checked yet.
  const outstandingRepairBatches = new Set();
  const diagnosticViewportClasses = resolveDiagnosticViewportClasses();
  const verbose = debug || env.FOLIO_AXI_DEBUG === "1";
  // The detached server's stderr is appended to server.log across restarts, where an untimestamped
  // line cannot be dated or correlated with an outage. An injected logger formats its own lines.
  const writeLog =
    typeof log === "function"
      ? log
      : (line) => process.stderr.write(`${serverStdioIsTimestamped() ? line : formatServerLogLine(line)}\n`);
  const logEvent = verbose ? (line) => writeLog(`[folio] ${line}`) : null;
  if (tailscaleDetectionWarning) writeLog(`[folio] WARNING: ${tailscaleDetectionWarning}`);
  let publicPort = port;
  let serverReady = false;
  let networkReconcileCheckedAt = 0;
  let cachedNetworkStale = false;
  let shuttingDown = false;
  /** @type {Promise<boolean> | null} */
  let networkReconcilePromise = null;

  function broadcastLiveEvent(type, key, data = {}) {
    for (const [client, clientKey] of liveEventClients) {
      if (clientKey === key) client.sendEvent(type, data);
    }
  }

  // One listener per event scales independently of the number of open review tabs and avoids the
  // EventEmitter listener warning the former one-listener-per-SSE-client design reached at only a
  // few boards.
  events.on("reload", (key, savedAt) => {
    broadcastLiveEvent("reload", key, savedAt ? { saved_at: savedAt } : {});
    // Working (docs/delivery-acks.md): a save after a delivery is the agent acting on what it was
    // handed. The store writes nothing when no delivered, unanswered note exists.
    store
      .markWorking(key)
      .then((session) => {
        if (session) events.emit("chat-sync", key, session);
      })
      .catch((error) => writeLog(`[folio] working stamp after reload failed: ${error?.message || error}`));
  });
  // The transcript the chrome renders is computed here (src/chat-messages.js): agent text ships
  // with its rendered html, user entries ship as text with their anchor, never as html.
  events.on("agent-reply", (key, entry) => broadcastLiveEvent("agent-reply", key, entry));
  events.on("chat-sync", (key, session) => broadcastLiveEvent("chat-sync", key, serializeChatSync(session)));
  // Folio A1: the state is computed here, not taken from the emitter, so a page whose wake hook
  // waits stays listening when a poll on it ends.
  events.on("agent-presence", (key) =>
    broadcastLiveEvent(
      "agent-presence",
      key,
      presenceEventData(key, livePresence(key), activePolls, deliveredFeedback, agentWaits.listened),
    ),
  );
  events.on("layout-warnings", (key, warnings) => broadcastLiveEvent("layout-warnings", key, { warnings }));
  events.on("ended", (key, endedBy) => broadcastLiveEvent("ended", key, { ended_by: endedBy || null }));
  events.on("agent-session", (key, closed) => broadcastLiveEvent("agent-session", key, { closed: Boolean(closed) }));

  function hasLiveEventClient(key) {
    for (const clientKey of liveEventClients.values()) {
      if (clientKey === key) return true;
    }
    return false;
  }

  function clearBrowserDisconnectTimer(key) {
    const timer = browserDisconnectTimers.get(key);
    if (!timer) return;
    clearTimeout(timer);
    browserDisconnectTimers.delete(key);
  }

  function scheduleBrowserDisconnect(key) {
    clearBrowserDisconnectTimer(key);
    if (browserDisconnectGraceMs === null) return;
    if (shuttingDown || hasLiveEventClient(key) || !activePolls.has(key)) return;
    const timer = setTimeout(() => {
      browserDisconnectTimers.delete(key);
      if (!hasLiveEventClient(key) && activePolls.has(key)) {
        browserDisconnectPending.add(key);
        events.emit("browser-disconnected", key);
      }
    }, browserDisconnectGraceMs);
    timer.unref?.();
    browserDisconnectTimers.set(key, timer);
  }

  function attachLiveEventClient(client, key, onClose) {
    clearBrowserDisconnectTimer(key);
    browserDisconnectPending.delete(key);
    liveEventClients.set(client, key);
    refreshIdleTimer();
    let cleanedUp = false;
    const cleanup = () => {
      if (cleanedUp) return;
      cleanedUp = true;
      liveEventClients.delete(client);
      scheduleBrowserDisconnect(key);
      refreshIdleTimer();
    };
    onClose(cleanup);
    return cleanup;
  }

  async function sendInitialLiveEventState(client, key, cleanup) {
    const session = await store.findByKey(key);
    if (client.isClosed()) {
      cleanup();
      return;
    }
    client.sendEvent("chat-sync", serializeChatSync(session));
    client.sendEvent(
      "agent-presence",
      presenceEventData(key, livePresence(key), activePolls, deliveredFeedback, agentWaits.listened),
    );
    client.sendEvent("agent-session", { closed: Boolean(session?.owner_closed_at) });
    // A connection that attaches after the live end event still needs the terminal snapshot.
    if (session?.status === "ended") client.sendEvent("ended", { ended_by: session.ended_by || null });
  }

  function networkWarningField() {
    const networkWarning = currentNetworkWarning();
    return networkWarning ? { network_warning: networkWarning } : {};
  }

  function describeBindFailure(listenHost, error) {
    const code = error && typeof error === "object" && "code" in error ? String(error.code) : "";
    const why =
      code === "EADDRINUSE"
        ? "EADDRINUSE: another process is already listening there"
        : code === "EADDRNOTAVAIL"
          ? "EADDRNOTAVAIL: that address is not on this machine right now"
          : code === "ENOTFOUND" || code === "EAI_AGAIN"
            ? `${code}: that name does not resolve right now`
            : code === LISTEN_HOST_LOOKUP_TIMEOUT
              ? "the lookup for that name timed out"
              : code || (error instanceof Error ? error.message : String(error));
    const address = `${hostForUrl(listenHost)}:${publicPort || port}`;
    const reachable = `Folio remains available on ${boundHosts.map((bound) => hostForUrl(bound)).join(", ") || "loopback"}`;
    if (listenHost === tailscale?.ipv4) {
      return `Tailscale binding failed for ${address} (${why}); there is no phone access and tailnet review links do not load. ${reachable} and keeps retrying the tailnet address in the background.`;
    }
    const fellBack = boundHosts.length > 0 && boundHosts.every((bound) => bound === LOOPBACK_HOST);
    return `Could not bind ${address} (${why}); ${fellBack ? "Folio fell back to loopback and is" : "Folio is"} not reachable at that address. ${reachable} and keeps retrying ${hostForUrl(listenHost)} in the background.`;
  }

  // Everything that reports network health reads this, so the warning appears and clears with the
  // bind state instead of being stamped once at startup.
  function currentNetworkWarning() {
    const remoteProblem = remoteReview.problem();
    return [
      tailscaleDetectionWarning,
      remoteProblem ? `Review links for the internet do not work: ${remoteProblem}.` : "",
      ...[...pendingBinds].map(([listenHost, error]) => describeBindFailure(listenHost, error)),
    ]
      .filter(Boolean)
      .join(" ");
  }

  // A requested address that failed to bind is recovered in this process (retried now, and in the
  // background), never by reporting the server stale: a restart cannot free a port another process
  // holds, and it would drop every live review connection for an address that comes back on its own.
  async function reconcileNetwork() {
    await retryPendingBinds();
    if (!(autoTailscale && typeof detect === "function")) return false;
    return reconcileTailscaleNetwork();
  }

  async function reconcileTailscaleNetwork() {
    if (Date.now() - networkReconcileCheckedAt < NETWORK_RECONCILE_CACHE_MS) return cachedNetworkStale;
    if (networkReconcilePromise) return networkReconcilePromise;
    networkReconcilePromise = (async () => {
      try {
        const detectedTailscale = await detect();
        const detectedNetwork = tailscaleNetworkKey(detectedTailscale);
        const stale = detectedNetwork !== activeTailscaleNetwork;
        if (stale) {
          tailscaleDetectionWarning = typeof detectedTailscale?.warning === "string" ? detectedTailscale.warning : "";
        }
        return stale;
      } catch {
        return false;
      }
    })();
    try {
      cachedNetworkStale = await networkReconcilePromise;
      networkReconcileCheckedAt = Date.now();
      return cachedNetworkStale;
    } finally {
      networkReconcilePromise = null;
    }
  }

  function finishFeedbackDelivery(key, result) {
    if (result.status !== "feedback") return;
    markFeedbackDelivered(key, activePolls, deliveredFeedback, events);
    events.emit("handed-out", key);
    // A raw take already stamped the batch Seen in state.json (docs/delivery-acks.md); tell the open
    // tabs only now, on the path that is about to write the response, never from the destructive
    // take itself, so a tab is not told Seen for a batch a disconnect is about to put back. An
    // ackable take stamps nothing; its Seen is published by the ack.
    if (!result.delivery_id) void publishChatSync(key);
  }

  async function publishChatSync(key) {
    try {
      const session = await store.findByKey(key);
      if (session) events.emit("chat-sync", key, session);
    } catch (error) {
      writeLog(`[folio] chat-sync after delivery failed: ${error?.message || error}`);
    }
  }

  // What the agent receives. `delivery_seq` is the store's own bookkeeping for undoing a take's Seen
  // stamps on a closed poll; it means nothing to an agent and stays off the wire.
  function agentFacingFeedback(result) {
    if (!result || result.status !== "feedback") return result;
    const rest = { ...result };
    delete rest.delivery_seq;
    return rest;
  }

  // `takeFeedback` is destructive: it clears the batch from `state.json` before anything is
  // written to the response. A client that disconnected while that take was in flight would
  // otherwise lose the feedback for good, so put it back verbatim through the store's `restore`
  // mode and leave delivery unmarked - nothing reached an agent. A restore that comes back short
  // is logged, so a batch that could not be put back whole is visible instead of silently gone.
  // A restore that THROWS (the state write failed) is the same loss with no return value to
  // inspect, and the caller is a socket the client already closed, so it is logged and swallowed
  // here rather than escaping into an error path that has no one left to tell.
  // The re-queued batch also has to be announced: another poll can take "waiting" in the window
  // between the destructive take and this restore, and it would then long-poll forever over
  // feedback that is sitting in `state.json`. Emitting wakes it exactly like a fresh `/prompts`.
  async function restoreClosedFeedback(key, result) {
    if (result.status !== "feedback") return;
    // Folio: an ackable take left the whole batch in `unacked_delivery`, which the next take
    // hands out again. Re-queuing it as prompts too would deliver it twice, so only wake any
    // waiting poll.
    if (typeof result.delivery_id === "string" && result.delivery_id) {
      if (result.redelivered !== true) await store.markDeliveryUnsent(key, result.delivery_id);
      events.emit("feedback", key);
      return;
    }
    const prompts = Array.isArray(result.prompts) ? result.prompts : [];
    let session = null;
    let restoreError = null;
    try {
      session = await store.queuePrompts(
        key,
        {
          dom_snapshot: result.dom_snapshot || "",
          prompts,
          ...(Array.isArray(result.artifact_failures) ? { artifact_failures: result.artifact_failures } : {}),
          // Lets the store take this take's Seen stamps off again (docs/delivery-acks.md).
          ...(Number.isInteger(result.delivery_seq) ? { delivery_seq: result.delivery_seq } : {}),
        },
        {
          restore: true,
          resolveAttachment: (sessionKeyValue, id) => resolveAttachment(attachmentStateRoot, sessionKeyValue, id),
          maxPerPrompt: attachmentConfig.maxPerPrompt,
          maxPromptBytes: attachmentConfig.maxPromptBytes,
        },
      );
    } catch (error) {
      restoreError = error;
    }
    const restoredPrompts =
      prompts.length === 0
        ? []
        : session && !session.rejected && !session.conflict && Array.isArray(session.prompts)
          ? session.prompts.slice(0, prompts.length)
          : null;
    const restoredFailures = session && Array.isArray(session.artifact_failures) ? session.artifact_failures : null;
    const failuresRestored =
      !Array.isArray(result.artifact_failures) ||
      (Array.isArray(restoredFailures) &&
        result.artifact_failures.every((failure) =>
          restoredFailures.some((restoredFailure) => JSON.stringify(restoredFailure) === JSON.stringify(failure)),
        ));
    const persistedNothing = !session || Boolean(session.rejected) || Boolean(session.conflict);
    if (restoreError) {
      writeLog(
        `[folio] closed poll feedback restore failed; the batch was lost: ${restoreError?.message || restoreError}`,
      );
    } else if (persistedNothing) {
      writeLog("[folio] closed poll feedback restore was refused; nothing was re-queued and the batch was lost");
    } else if (!restoredPrompts || JSON.stringify(restoredPrompts) !== JSON.stringify(prompts) || !failuresRestored) {
      writeLog("[folio] closed poll feedback restore was incomplete; delivery was not marked");
    }
    const pendingAfterRestore =
      (Array.isArray(restoredPrompts) && restoredPrompts.length > 0) ||
      (Array.isArray(restoredFailures) && restoredFailures.length > 0);
    if (pendingAfterRestore) events.emit("feedback", key);
    // A tab that saw the batch stamped Seen between the take and this restore learns it is not -
    // a refused restore included, which still takes the stamps off.
    await publishChatSync(key);
  }
  // Whiteboard sidecar files live next to state.json, keyed by session + diagram.
  const whiteboardStateRoot = path.dirname(stateFile);
  const loadExcalidrawLibraries = createExcalidrawLibraryCache();
  const libraryDir = excalidrawLibrariesDir(whiteboardStateRoot);

  // DNS-rebinding guard. isSameOriginRequest (used on /share and the whiteboard
  // write routes) stops classic cross-origin CSRF but NOT DNS rebinding: a page
  // that rebinds its own domain to this loopback port sends that domain in both
  // Origin and Host, so the two still match. The robust defense is a Host-header
  // allowlist - a rebound browser carries the attacker's domain in Host, which is
  // never one of the hostnames this server answers to.
  //
  // Loopback names are always accepted. Binding to a concrete interface
  // (FOLIO_AXI_HOST) or naming a link host (FOLIO_AXI_LINK_HOST) adds that host,
  // so an operator who intentionally exposes the server on a specific interface
  // keeps rebinding protection while their chosen hostname works. Additional
  // names (a reverse-proxy hostname, extra interfaces) are an explicit opt-in via
  // FOLIO_AXI_ALLOWED_HOSTS; a lone "*" there disables the guard for operators
  // who front the server with their own authentication. When a reverse proxy sits
  // in front, X-Forwarded-Host is validated too (see isAllowedRequestHost).
  //
  // This guard is installed as the first middleware so every route - including the
  // attachment upload/fetch/remove endpoints below - is behind the Host allowlist.
  // The mutating-route origin/Referer guard is installed immediately after.
  const allowedHostnames = buildAllowedHostnames({
    host: requestedListenHosts[0],
    hosts: [...requestedListenHosts, ...listenHosts],
    linkHost: resolvedLinkHost,
    allowedHosts: extraHosts,
  });
  const allowAnyHostname = allowsAllHosts(extraHosts);

  function workingUrlFor(req, { includeSessionPath = true } = {}) {
    const origin = `http://${hostForUrl(resolvedLinkHost)}:${publicPort}`;
    if (includeSessionPath && typeof req.path === "string" && req.path.startsWith("/session/")) {
      return `${origin}${req.path}`;
    }
    return `${origin}/`;
  }

  function sendDenied(req, res, { status, error, title, message, workingUrl = undefined }) {
    if (req[REMOTE_LINK]) {
      res.status(status).json({ error });
      return;
    }
    const resolvedWorkingUrl = workingUrl || workingUrlFor(req);
    if (wantsHtml(req)) {
      res
        .status(status)
        .type("html")
        .send(createDeniedHtml({ title, message, workingUrl: resolvedWorkingUrl }));
      return;
    }
    res.status(status).json({ error });
  }

  function sendSessionNotFound(req, res) {
    sendDenied(req, res, {
      status: 404,
      error: "session not found",
      title: "Session not found",
      message: "This review session does not exist. Return to your agent and open the session URL it printed.",
      workingUrl: workingUrlFor(req, { includeSessionPath: false }),
    });
  }

  // Pre-fix state.json can still name a non-HTML path. Never read that file back to a caller.
  function refuseNonHtmlArtifact(session, res) {
    if (isHtmlPath(session.file)) return false;
    res.status(403).send("Forbidden");
    return true;
  }

  if (!allowAnyHostname) {
    app.use((req, res, next) => {
      const requestHost = { host: req.headers.host, forwardedHost: req.headers["x-forwarded-host"] };
      if (isAllowedRequestHost(requestHost, allowedHostnames)) {
        next();
        return;
      }
      logEvent?.(
        `rejected request with disallowed host host=${req.headers.host ?? ""} x-forwarded-host=${req.headers["x-forwarded-host"] ?? ""} path=${req.path}`,
      );
      sendDenied(req, res, {
        status: 403,
        error: "forbidden host",
        title: "Wrong address",
        message: tailscalePhoneReady
          ? "This Folio review server does not accept that host. Open the working URL below on this computer or your phone through Tailscale."
          : "This Folio review server does not accept that host. Open the working URL below on this computer. Phone access is unavailable.",
      });
    });
  }

  // CSRF defense-in-depth on top of the Host allowlist. A foreign page that
  // can reach 127.0.0.1 passes the Host check, but the browser attaches the
  // real Origin, so mutating requests with a present, non-matching Origin or
  // Referer are rejected. Header-less CLI control-channel requests have no
  // Origin and are allowed; the Host allowlist remains their gate. Routes that
  // already call isSameOriginRequest keep those checks - they also reject
  // header-less callers, and this middleware does not replace them.
  app.use((req, res, next) => {
    if (req.method === "GET" || req.method === "HEAD" || req.method === "OPTIONS") {
      next();
      return;
    }
    if (hasPresentOriginOrReferer(req) && !isSameOriginRequest(req, allowedHostnames, allowAnyHostname)) {
      res.status(403).json({ error: "cross-origin request rejected" });
      return;
    }
    next();
  });

  const attachmentConfig = resolveAttachmentConfig();
  // Attachment bytes are content-addressed on disk alongside the whiteboard sidecars.
  const attachmentStateRoot = path.dirname(stateFile);
  // The store owns the ONE shared lock covering BOTH state consistency AND the
  // attachment lifecycle. It serializes every state.json read-modify-write
  // internally (E1); the server routes its attachment disk sections - upload
  // finalize, delete, the reference-aware sweep - through the same lock via
  // `store.runExclusive`, so a reference can never be acquired in the window between
  // the sweeper's reference snapshot and its delete (D5), and `queuePrompts` cannot
  // interleave with a concurrent poll.

  const defaultJsonParser = express.json({ limit: "2mb" });
  const whiteboardJsonParser = express.json({ limit: "20mb" });
  app.use((req, res, next) => {
    // The attachment upload reads the raw request stream itself (see the route),
    // so no body parser runs for it - express.raw's limit aborts on Content-Length
    // WITHOUT draining the body, which leaves the browser's in-flight upload to be
    // reset mid-stream instead of receiving the 413.
    if (req.method === "POST" && isAttachmentUploadApiPath(req.path)) return next();
    if (isWhiteboardWriteApiPath(req.path)) return whiteboardJsonParser(req, res, next);
    return defaultJsonParser(req, res, next);
  });

  // Folio: the root lists the review pages, so one can be found from a browser without its link.
  // The session key is not a secret, but a list hands every page - and its send controls - to
  // whoever can load it, so only a request made on this machine gets it unless FOLIO_AXI_INDEX=lan
  // widens it to everything the Host allowlist admits. Anyone else keeps the plain landing page.
  const sessionIndexMode = resolveSessionIndexMode(settingsEnv);

  async function sessionIndexRows() {
    const stamp = (session) => {
      const value = Date.parse(session.updated_at || "");
      return Number.isFinite(value) ? value : 0;
    };
    // A non-HTML path is never read back to a caller (`refuseNonHtmlArtifact`), so it is not listed.
    const sessions = (await store.listSessions())
      .filter(
        (session) =>
          session &&
          SESSION_KEY_PATTERN.test(String(session.key)) &&
          typeof session.file === "string" &&
          isHtmlPath(session.file),
      )
      .sort((a, b) => stamp(b) - stamp(a));
    // Capped before any file is read: each row costs one bounded read for its title.
    const rows = await Promise.all(
      sessions.slice(0, SESSION_INDEX_LIMIT).map(async (session) => {
        const head = await readArtifactTitle(session.file);
        const project = projectForFile(session.file, { agentCwd: session.agent_cwd });
        return {
          key: session.key,
          title: head.title || path.basename(session.file),
          project: project.name,
          worktree: project.worktree,
          path: session.file,
          status: session.status,
          updatedAt: session.updated_at,
          waiting:
            (Array.isArray(session.prompts) ? session.prompts.length : 0) +
            (Array.isArray(session.unacked_delivery?.prompts) ? session.unacked_delivery.prompts.length : 0),
          missing: head.missing,
        };
      }),
    );
    return { rows, total: sessions.length };
  }

  app.get("/", async (req, res, next) => {
    try {
      const listed =
        sessionIndexMode === "lan" ||
        (sessionIndexMode === "local" &&
          isLocalIndexRequest({
            remoteAddress: req.socket.remoteAddress,
            host: req.headers.host,
            headers: req.headers,
          }));
      if (!listed) {
        res.type("html").send(createLandingHtml());
        return;
      }
      const { rows, total } = await sessionIndexRows();
      // The list differs by who asks and names every page: never cached, never framed, no script.
      res.setHeader("cache-control", "no-store");
      res.setHeader("x-frame-options", "DENY");
      res.setHeader("content-security-policy", SESSION_INDEX_CONTENT_SECURITY_POLICY);
      res.type("html").send(createSessionIndexHtml(rows, { total }));
    } catch (error) {
      next(error);
    }
  });

  app.get("/health", async (req, res) => {
    if (!serverReady) {
      res.status(503).json({ ok: false, app: "folio-axi", version });
      return;
    }
    const networkStale = req.query.reconcile_network === "1" ? await reconcileNetwork() : false;
    const networkWarning = currentNetworkWarning();
    res.json({
      ok: true,
      app: "folio-axi",
      version,
      state_id: serverStateId,
      process_id: serverProcessId,
      state_dir: path.dirname(stateFile),
      // Where this process is listening and every address it was asked to serve (bound or still
      // retrying). The CLI uses both to find one daemon per port whatever host it was configured
      // with, and to tell a same-port daemon at another address apart from this one.
      hosts: [...boundHosts],
      // Configured names sit beside the addresses they resolved to, so a CLI that resolves the same
      // name finds it served whichever form it compares.
      requested_hosts: [...new Set([...listenHosts, ...requestedListenHosts])],
      ...(networkStale ? { network_stale: true } : {}),
      ...(networkWarning ? { network_warning: networkWarning } : {}),
      listeners: [...activePolls].map(([key, holder]) => ({
        key,
        label: listenerLabel(holder),
      })),
      // Folio A1: how many idle agent sessions a wake hook is waiting for, and the pages it listens on.
      agent_waits: agentWaits.size,
      wake_listeners: [...agentWaits.listened.keys()].map((key) => ({ key })),
    });
  });

  // Folio: review from the internet, on its own listener and by per-page links (src/remote-review.js).
  // The links are handed out only to this machine: whoever holds one can review that page.
  // A CLI configured with this machine's LAN address or name dials that one instead of loopback.
  const isLocalControl = (req) => {
    const own = (address) => isLoopbackAddress(address) || localInterfaceAddresses().includes(address);
    const hostname = hostnameFromHostHeader(req.headers.host ?? "") || "";
    const peer = String(req.socket.remoteAddress || "").replace(/^::ffff:/, "");
    return (
      (own(peer) || (peer !== "" && req.socket.remoteAddress === req.socket.localAddress)) &&
      (hostname === "localhost" ||
        own(hostname) ||
        requestedListenHosts.some((name) => name.toLowerCase() === hostname)) &&
      !Object.keys(req.headers).some(isRelayHeader) &&
      !hasPresentOriginOrReferer(req)
    );
  };

  const remoteControl = (handler) => async (req, res, next) => {
    try {
      if (!isLocalControl(req)) {
        res.status(403).json({ error: "remote review is controlled only from this machine" });
        return;
      }
      await remoteReview.sync();
      await handler(req, res);
    } catch (error) {
      next(error);
    }
  };

  app.get(
    "/api/remote",
    remoteControl(async (req, res) => {
      const file = String(req.query.file || "");
      const key = file ? sessionKey(file) : "";
      const session = key ? await store.findByKey(key) : null;
      if (key && !session) {
        res.status(404).json({ code: "NOT_FOUND", error: "This page has no Folio session: open it first" });
        return;
      }
      const link = session ? remoteReview.linkFor(key, session.file) : "";
      const excluded = session ? remoteReview.isExcluded(session.file) : false;
      res.json({ ...remoteReview.status(), ...(link ? { link } : {}), ...(excluded ? { excluded } : {}) });
    }),
  );

  app.post(
    "/api/remote/reset",
    remoteControl(async (req, res) => {
      if (req.body?.all === true) {
        await remoteReview.resetAll();
        res.json({ status: "reset", scope: "all" });
        return;
      }
      const key = req.body?.file ? sessionKey(String(req.body.file)) : "";
      const session = key ? await store.findByKey(key) : null;
      if (!session) {
        res.status(404).json({ code: "NOT_FOUND", error: "This page has no Folio session: open it first" });
        return;
      }
      await remoteReview.reset(key);
      const link = remoteReview.linkFor(key, session.file);
      res.json({ status: "reset", scope: "page", ...(link ? { link } : {}) });
    }),
  );

  let shutdownResolve;
  const done = new Promise((resolve) => {
    shutdownResolve = resolve;
  });

  app.post("/shutdown", (req, res) => {
    // The caller names the session it is about to reopen, and only that session's chrome is
    // reloaded. A call that names none reloads nothing. It also names why it is shutting this
    // server down, because the banner every other chrome shows has to be true for that reason;
    // an unrecognized or absent reason claims nothing beyond "this server is gone".
    const reloadKey = String(req.body?.reload_key || "");
    const reason = SHUTDOWN_REASONS.has(String(req.body?.reason || "")) ? String(req.body.reason) : "";
    res.json({ status: "shutting-down" });
    // Defer until after the response flushes so the client gets confirmation.
    setImmediate(() => shutdown(reloadKey, reason, "shutdown-request"));
  });

  app.post("/api/sessions", async (req, res, next) => {
    try {
      const file = await resolveAllowedArtifactFile(req.body?.file);
      const key = sessionKey(file);
      const reopen = Boolean(req.body.reopen);
      const sessionUrl = `http://${hostForUrl(resolvedLinkHost)}:${publicPort}/session/${key}`;
      // A user-initiated end (ending or send-and-ending from the browser) means the human
      // deliberately closed the review surface. Silently reopening it on the next
      // `folio-axi <file>` is the exact behavior this route exists to prevent - require an
      // explicit `reopen` opt-in instead of reviving it automatically. Agent-initiated ends
      // (`folio-axi end`) keep reviving on the next open, same as before this change.
      const { session, existing, blocked } = await pollOwnershipLock.runExclusive(async () => {
        const existing = await store.findByKey(key);
        if (existing?.status === "ended" && existing.ended_by === "user" && !reopen) {
          return { existing, blocked: true };
        }
        const session = await store.upsertSession(file, sessionUrl, {
          ownerSessionId: typeof req.body?.owner_session_id === "string" ? req.body.owner_session_id : "",
          agentCwd: typeof req.body?.agent_cwd === "string" ? req.body.agent_cwd : "",
        });
        if (session.owner_session_id && session.owner_session_id !== existing?.owner_session_id) {
          const holder = activePolls.get(key);
          if (holder) {
            holder.replaced = true;
            holder.replace?.();
            releasePollListener(holder, activePolls, deliveredFeedback, events);
          }
          events.emit("owner-changed", key, session.owner_session_id);
        }
        return { session, existing, blocked: false };
      });
      if (blocked) {
        res.json({ key, file, url: sessionUrl, status: "user-ended", ...networkWarningField() });
        return;
      }
      const url = shouldDisableLayoutGateOpen(req.body || {}) ? appendNoGateParam(sessionUrl) : sessionUrl;
      if (existing?.status === "ended") {
        clearFeedbackDelivery(key, activePolls, deliveredFeedback, events);
      }
      // Opening is an agent's act, and `upsertSession` does not carry the closed mark over.
      if (existing?.owner_closed_at) events.emit("agent-session", key, false);
      logEvent?.(`session opened key=${key} file=${file}`);
      await syncOutstandingRepairs(key);
      await watchSession(session, watchers, events, logEvent, reloadDebounceMs);
      await remoteReview.sync();
      const remoteUrl = isLocalControl(req) ? remoteReview.linkFor(key, file) : "";
      res.json({
        key,
        file,
        url,
        status: "opened",
        ...(remoteUrl ? { remote_url: remoteUrl } : {}),
        ...networkWarningField(),
      });
    } catch (error) {
      if (isArtifactPathError(error)) {
        res.status(error.statusCode).json({
          status: "error",
          code: error.code,
          error: error.message,
        });
        return;
      }
      next(error);
    }
  });

  async function publishAgentReply(key, text, { requireOpen = false, replyTo = "" } = {}) {
    const session = await store.addAgentReply(key, text, { requireOpen, replyTo });
    if (!session || session.note_not_found || (requireOpen && session.status === "ended")) return session;
    const lastEntry = session.chat?.at(-1);
    const entry = serializeChat([
      lastEntry?.role === "agent" ? lastEntry : { role: "agent", text, at: session.updated_at },
    ])[0];
    events.emit("agent-reply", key, entry);
    events.emit("chat-sync", key, session);
    events.emit("agent-session", key, false);
    // The reply concludes the delivered-feedback "working" state. Human sends remain available
    // while working because the server queues them for the next poll. Folio: a reply aimed at one
    // note concludes it only once no note the agent was handed this round is left unanswered.
    if (!replyTo || openDeliveryNotes(session.chat, session.closed_delivery_seq).length === 0) {
      clearFeedbackDelivery(key, activePolls, deliveredFeedback, events);
    }
    return session;
  }

  // Folio: `reply_to` in a request body. Absent is "", a malformed value is null (refused with 400).
  function requestedReplyTo(body) {
    if (body?.reply_to === undefined || body.reply_to === null || body.reply_to === "") return "";
    return normalizeNoteId(body.reply_to) || null;
  }

  function malformedReplyTo(res, error = "reply_to must be a note id from the poll output, such as n7") {
    res.status(400).json({ status: "error", code: "VALIDATION_ERROR", error });
  }

  function noteNotFound(res, replyTo) {
    res.status(404).json({
      status: "error",
      code: "NOTE_NOT_FOUND",
      error: `note ${replyTo} is not on this page`,
    });
  }

  const handlePoll = async (req, res, next) => {
    const takeover = req.query.takeover === "1";
    const agentReply =
      req.method === "POST" && req.body?.agent_reply !== undefined ? String(req.body.agent_reply) : null;
    if (takeover && req.method !== "POST") {
      res.status(405).json({ error: "poll takeover requires POST" });
      return;
    }
    if (req.method === "POST" && (agentReply === null ? !takeover : !agentReply.trim())) {
      res.status(405).json({ error: "POST /api/poll requires agent_reply or takeover=1" });
      return;
    }
    // Folio: `reply_to` aims the agent reply at one note's thread, so it needs a reply.
    const replyTo = req.method === "POST" ? requestedReplyTo(req.body) : "";
    if (replyTo === null || (replyTo && agentReply === null)) {
      malformedReplyTo(res, replyTo === null ? undefined : "reply_to needs an agent_reply to post");
      return;
    }
    const pollSessionId = normalizeOwnerSessionId(req.query.session_id);
    // `close` is subscribed before the first `await` and re-checked after the listeners are armed,
    // because a client that disconnects while `takeFeedback` is in flight would otherwise arrive
    // too late for its own cleanup: the handler marks the poll active afterwards and nothing left
    // would clear it, leaving presence stuck on "listening" for an agent that is already gone.
    let requestClosed = Boolean(req.aborted || (req.method !== "POST" && req.destroyed));
    let cleanupPoll = null;
    let claimedHolder = null;
    const onRequestClose = () => {
      // A POST request emits `close` when its JSON body stream ends, before the long-poll
      // response has been written. `aborted` distinguishes that normal parser lifecycle from a
      // client that actually went away.
      if (req.method === "POST" && !req.aborted) return;
      requestClosed = true;
      cleanupPoll?.();
    };
    const onResponseClose = () => {
      // Once the body has been parsed, a POST request's close event is no longer useful: the
      // response socket is the authoritative signal for a client that aborts its long-poll.
      if (req.method === "POST" && !res.writableEnded) {
        requestClosed = true;
        cleanupPoll?.();
      }
    };
    res.on("close", onResponseClose);
    const detachRequestClose = () => req.off("close", onRequestClose);
    req.on("close", onRequestClose);
    try {
      const requestedFile = String(req.query.file || "");
      let key;
      try {
        key = sessionKey(await canonicalFile(requestedFile));
      } catch (error) {
        if (error?.code !== "ENOENT") throw error;
        const stored = await store.findByStoredFile(requestedFile);
        if (!stored) {
          detachRequestClose();
          res.status(404).json({ status: "error", code: "NOT_FOUND", error: "session not found" });
          return;
        }
        key = stored.key;
      }
      const ownerValue = typeof req.query.owner === "string" ? req.query.owner.trim() : "";
      if (ownerValue.toLowerCase() === "none" || ownerValue.startsWith("-")) {
        detachRequestClose();
        res.status(400).json({
          status: "error",
          code: "VALIDATION_ERROR",
          error: "--owner none is reserved; pass a different listener label",
        });
        return;
      }
      const owner = ownerValue || null;
      if (hasPresentOriginOrReferer(req) && !isSameOriginRequest(req, allowedHostnames, allowAnyHostname)) {
        detachRequestClose();
        res.status(403).json({ error: "cross-origin poll takeover rejected" });
        return;
      }
      // Folio: feedback belongs to the agent session that opened the page. A poll from another
      // session, or one naming no session, is refused unless it explicitly takes over, which also
      // moves ownership. That covers raw polls too: they consume what they take, so a sessionless
      // raw poll would remove the owner's feedback without the owner ever seeing it.
      const ackable = req.query.ack === "1";
      // Folio: the hooks' one-shot takes. `fresh=1` (the wake hook) leaves a batch another taker has
      // not acked yet alone; `in_flight_ms` (the other hooks) leaves one handed out that recently.
      // `stranded=1` (the wake hook, for a page its wait reported stranded) takes such a batch once
      // its taker has had `agentWaitStrandedMs` to ack it, at most `MAX_WAKE_HANDOUTS` times.
      const stranded = ackable && req.query.stranded === "1" && req.query.fresh !== "1";
      const takeOptions = {
        ackable,
        freshOnly: ackable && req.query.fresh === "1",
        inFlightMs: stranded
          ? agentWaitStrandedMs
          : ackable
            ? Math.max(0, Math.min(Number(req.query.in_flight_ms) || 0, 10 * 60 * 1000))
            : 0,
        wake: ackable && (req.query.fresh === "1" || stranded),
        maxWakeHandouts: stranded ? MAX_WAKE_HANDOUTS : 0,
      };
      const { holder, previousPresence, conflict, missing, invalidTakeover, noteMissing } =
        await pollOwnershipLock.runExclusive(async () => {
          const currentHolder = activePolls.get(key);
          const ownedSession = await store.findByKey(key);
          const ownerSessionId = ownedSession?.owner_session_id || "";
          if (takeover && !pollSessionId && ownerSessionId) return { invalidTakeover: true };
          if (ownerSessionId && ownerSessionId !== pollSessionId && !takeover) {
            return {
              conflict: {
                status: "error",
                code: "NOT_OWNER",
                error: "this page belongs to another agent session",
                owner_session_id: ownerSessionId,
              },
            };
          }
          // Folio: a newer poll from the agent session already listening replaces its own older
          // poll. The agent re-polls when it lost track of a background poll; refusing that left the
          // page with a listener nobody would read once the older one ended.
          // Only an indefinite poll does: a hook's one-shot take (`timeoutMs`) must keep relying on
          // LISTENER_ACTIVE so it never displaces the session's waiting poll.
          const sameSession = Boolean(
            currentHolder &&
            pollSessionId &&
            currentHolder.sessionId === pollSessionId &&
            req.query.timeoutMs === undefined,
          );
          if (currentHolder && !takeover && !sameSession) {
            return { conflict: listenerConflict(currentHolder, "LISTENER_ACTIVE") };
          }
          // Folio: a reply aimed at a note that is not on the page changes nothing, not even the
          // listener or the owner, so the agent can correct the note id and run the same poll again.
          if (replyTo && ownedSession && !findNoteRoot(ownedSession.chat, replyTo)) return { noteMissing: true };
          const ownerMoved = Boolean(pollSessionId && ownedSession && ownerSessionId !== pollSessionId);
          if (ownerMoved) await store.setOwnerSession(key, pollSessionId);
          // Folio: whoever owns the page now is polling it, so it is no longer a closed session's.
          if (pollSessionId && ownedSession?.owner_closed_at) {
            await store.clearOwnerClosed(key);
            events.emit("agent-session", key, false);
          }
          const nextHolder = {
            key,
            owner,
            sessionId: pollSessionId || "",
            startedAt: Date.now(),
            replaced: false,
            sameSession: false,
            replace: null,
          };
          claimedHolder = nextHolder;
          const priorPresence = presenceSignature(key, activePolls, deliveredFeedback);
          if (currentHolder) {
            // Install the successor before releasing the old response so its cleanup cannot emit a
            // transient "waiting" state or clear the successor's listener ownership.
            currentHolder.replaced = true;
            currentHolder.sameSession = sameSession;
            activePolls.set(key, nextHolder);
            currentHolder.replace?.();
          } else {
            activePolls.set(key, nextHolder);
          }
          // Announced once the new poll holds the page, so the page shows no gap as it moves.
          if (ownerMoved) events.emit("owner-changed", key, pollSessionId);
          // Attaching a fresh round retires the prior delivery marker; releasing a poll never does.
          deliveredFeedback.delete(key);
          if (agentReply !== null) {
            const session = await publishAgentReply(key, agentReply, { replyTo });
            if (!session || session.note_not_found) {
              activePolls.delete(key);
              return session ? { noteMissing: true } : { missing: true };
            }
          }
          return { holder: nextHolder, previousPresence: priorPresence };
        });
      if (invalidTakeover) {
        detachRequestClose();
        res.status(400).json({
          status: "error",
          code: "VALIDATION_ERROR",
          error:
            "Run inside a Claude Code session with the Folio SessionStart hook installed or set FOLIO_SESSION_ID before taking over",
        });
        return;
      }
      if (conflict) {
        detachRequestClose();
        res.status(409).json(conflict);
        return;
      }
      if (missing) {
        detachRequestClose();
        res.status(404).json({ error: "session not found" });
        return;
      }
      if (noteMissing) {
        detachRequestClose();
        noteNotFound(res, replyTo);
        return;
      }
      const timeoutMs =
        req.query.timeoutMs === undefined ? null : Math.max(0, Math.min(Number(req.query.timeoutMs || 0), 2147483647));
      const handledImmediately = await pollOwnershipLock.runExclusive(async () => {
        if (holder.replaced || requestClosed || res.writableEnded) {
          if (holder.replaced && !requestClosed && !res.writableEnded)
            res.json(listenerConflict(holder, "LISTENER_REPLACED"));
          releasePollListener(holder, activePolls, deliveredFeedback, events);
          detachRequestClose();
          return true;
        }
        const immediate = await store.takeFeedback(key, takeOptions);
        if (immediate.status !== "waiting") {
          if (holder.replaced) {
            await restoreClosedFeedback(key, immediate);
            detachRequestClose();
            res.json(listenerConflict(holder, "LISTENER_REPLACED"));
            releasePollListener(holder, activePolls, deliveredFeedback, events);
            return true;
          }
          if (requestClosed || res.writableEnded) {
            await restoreClosedFeedback(key, immediate);
            releasePollListener(holder, activePolls, deliveredFeedback, events);
            detachRequestClose();
            return true;
          }
          finishFeedbackDelivery(key, immediate);
          releasePollListener(holder, activePolls, deliveredFeedback, events);
          if (immediate.session_ended) clearFeedbackDelivery(key, activePolls, deliveredFeedback, events);
          detachRequestClose();
          res.json(agentFacingFeedback(immediate));
          return true;
        }
        if (holder.replaced) {
          detachRequestClose();
          res.json(listenerConflict(holder, "LISTENER_REPLACED"));
          releasePollListener(holder, activePolls, deliveredFeedback, events);
          return true;
        }
        if (requestClosed || res.writableEnded) {
          releasePollListener(holder, activePolls, deliveredFeedback, events);
          detachRequestClose();
          return true;
        }
        return false;
      });
      if (handledImmediately) return;
      const streamHeartbeat = timeoutMs === null;
      let heartbeat = null;
      if (streamHeartbeat) {
        res.status(200).type("application/json").set("Lavish-Poll-State", "listening");
        res.write(" ");
        heartbeat = setInterval(() => {
          if (!res.writableEnded) res.write(" ");
        }, pollHeartbeatMs);
        heartbeat.unref?.();
      }
      refreshIdleTimer();
      let timer = null;
      let cleaned = false;
      let responding = false;
      const cleanup = () => {
        if (cleaned) return;
        cleaned = true;
        if (timer) clearTimeout(timer);
        if (heartbeat) clearInterval(heartbeat);
        events.off("feedback", onFeedback);
        events.off("ended", onFeedback);
        events.off("browser-disconnected", onBrowserDisconnected);
        releasePollListener(holder, activePolls, deliveredFeedback, events);
        if (!activePolls.has(key)) {
          clearBrowserDisconnectTimer(key);
          browserDisconnectPending.delete(key);
        }
        refreshIdleTimer();
        cleanupPoll = null;
        detachRequestClose();
        res.off("close", onResponseClose);
      };
      const respondReplacement = () => {
        if (responding || res.writableEnded) return;
        responding = true;
        try {
          const replacement = listenerConflict(holder, "LISTENER_REPLACED");
          if (streamHeartbeat) res.end(JSON.stringify(replacement));
          else res.json(replacement);
        } finally {
          cleanup();
        }
      };
      holder.replace = respondReplacement;
      const respond = async (forcedResult = null) => {
        if (responding || res.writableEnded) return;
        responding = true;
        let finalSessionEnded = false;
        try {
          await pollOwnershipLock.runExclusive(async () => {
            if (holder.replaced || requestClosed || res.writableEnded) {
              if (holder.replaced && !requestClosed && !res.writableEnded) {
                if (streamHeartbeat) res.end(JSON.stringify(listenerConflict(holder, "LISTENER_REPLACED")));
                else res.json(listenerConflict(holder, "LISTENER_REPLACED"));
              }
              return;
            }
            const result = await store.takeFeedback(key, takeOptions);
            // Feedback or an explicit end that raced the grace timer wins. The disconnect result
            // is only the non-terminal replacement for a poll that would otherwise keep waiting.
            const responseResult = forcedResult && result.status === "waiting" ? forcedResult : result;
            finalSessionEnded = responseResult?.session_ended === true;
            if (holder.replaced) {
              if (responseResult.status !== "waiting") await restoreClosedFeedback(key, responseResult);
              if (!requestClosed && !res.writableEnded) {
                if (streamHeartbeat) res.end(JSON.stringify(listenerConflict(holder, "LISTENER_REPLACED")));
                else res.json(listenerConflict(holder, "LISTENER_REPLACED"));
              }
              return;
            }
            if (requestClosed || res.writableEnded) {
              await restoreClosedFeedback(key, responseResult);
              return;
            }
            finishFeedbackDelivery(key, responseResult);
            const agentResponse = agentFacingFeedback(responseResult);
            if (streamHeartbeat) {
              res.end(JSON.stringify(agentResponse));
            } else {
              res.json(agentResponse);
            }
          });
        } finally {
          cleanup();
          if (finalSessionEnded) clearFeedbackDelivery(key, activePolls, deliveredFeedback, events);
        }
      };
      function handleRespondError(error) {
        if (streamHeartbeat) {
          cleanup();
          if (!res.writableEnded) res.destroy(error);
          return;
        }
        next(error);
      }
      const onFeedback = (changedKey) => {
        if (changedKey !== key || res.writableEnded) {
          return;
        }
        respond().catch(handleRespondError);
      };
      const onBrowserDisconnected = (changedKey) => {
        if (changedKey !== key || res.writableEnded) return;
        respond({ status: "browser_disconnected" }).catch(handleRespondError);
      };
      events.on("feedback", onFeedback);
      events.on("ended", onFeedback);
      events.on("browser-disconnected", onBrowserDisconnected);
      cleanupPoll = cleanup;
      if (holder.replaced) {
        respondReplacement();
        return;
      }
      if (requestClosed || res.writableEnded) {
        cleanup();
        return;
      }
      // A browser can disappear while the initial take is in flight. The disconnect timer may
      // have fired before this request installed its event listeners, so reconcile that state now.
      if (browserDisconnectPending.has(key)) {
        browserDisconnectPending.delete(key);
        onBrowserDisconnected(key);
        return;
      }
      const nextPresence = presenceSignature(key, activePolls, deliveredFeedback);
      if (nextPresence !== previousPresence) {
        events.emit("agent-presence", key, computePresence(key, activePolls, deliveredFeedback));
      }
      timer = timeoutMs === null ? null : setTimeout(() => respond().catch(handleRespondError), timeoutMs);
    } catch (error) {
      cleanupPoll?.();
      if (claimedHolder) releasePollListener(claimedHolder, activePolls, deliveredFeedback, events);
      detachRequestClose();
      next(error);
    }
  };
  app.get("/api/poll", handlePoll);
  app.post("/api/poll", handlePoll);

  // Folio: the agent is told to open the files a whiteboard prompt names, so for a link holder they
  // are always this page's own, never the ones the request carries.
  function ownWhiteboardFiles(key, body) {
    if (!Array.isArray(body.prompts)) return body;
    const prompts = body.prompts.map((prompt) => {
      const target = prompt?.target;
      if (!target || typeof target !== "object" || !("scenePath" in target || "previewPath" in target)) return prompt;
      const own = isValidDiagramIndex(target.diagramIndex)
        ? whiteboardFeedbackPaths(whiteboardStateRoot, key, Number(target.diagramIndex))
        : null;
      return {
        ...prompt,
        target: {
          ...target,
          scenePath: own && target.scenePath ? own.scenePath : "",
          previewPath: own && target.previewPath ? own.previewPath : "",
        },
      };
    });
    return { ...body, prompts };
  }

  // The one route that puts words in the reviewer's mouth: whatever lands here
  // reaches the agent as the user's own instructions. The session key is derived
  // from the artifact path, not a secret, so knowing it must not be enough -
  // only this server's own chrome may queue prompts.
  app.post("/api/:key/prompts", async (req, res, next) => {
    try {
      if (!isSameOriginRequest(req, allowedHostnames, allowAnyHostname)) {
        res.status(403).json({ error: "cross-origin prompt submission rejected" });
        return;
      }
      const link = req[REMOTE_LINK];
      // Folio: a review link only sends (src/remote-review.js). A tab opened before that rule still
      // asks to end; its words are taken and the page stays open.
      const shouldEndSession = !link && Boolean(req.body?.endSession || req.body?.end_session);
      const hasLayoutWarningPrompt = Array.isArray(req.body?.prompts)
        ? req.body.prompts.some((prompt) => prompt?.tag === "layout-warnings")
        : false;
      const payload = link
        ? { ...ownWhiteboardFiles(req.params.key, req.body || {}), endSession: false, end_session: false }
        : req.body || {};
      const result = await store.queuePrompts(req.params.key, payload, {
        resolveAttachment: (sessionKeyValue, id) => resolveAttachment(attachmentStateRoot, sessionKeyValue, id),
        maxPerPrompt: attachmentConfig.maxPerPrompt,
        maxPromptBytes: attachmentConfig.maxPromptBytes,
        viaLink: Boolean(link),
      });
      if (!result) {
        res.status(404).json({ error: "session not found" });
        return;
      }
      // The session was already ended by someone else before this batch arrived - no agent will
      // ever poll it again, so a 200 here would be a lie. Nothing was persisted; the chrome keeps
      // its queue and goes read-only itself in case it missed the live `ended` event.
      if (result.ended) {
        res.status(409).json({ status: "ended", error: "session already ended", ended_by: result.ended_by });
        return;
      }
      // Atomic attachment rejection (C4): the batch resolved-and-persisted nothing
      // because one or more images could not be honored. Return 400 with the
      // rejected refs and the caps so the chrome keeps its queue and can surface
      // exactly what to fix, instead of silently dropping the images.
      if (result.rejected) {
        res.status(400).json({
          error: "some attachments could not be delivered",
          rejected: result.rejected,
          caps: result.caps,
        });
        return;
      }
      const session = result;
      if (session.conflict) {
        res.status(409).json({
          status: "conflict",
          error: "a layout warning changed before it was sent; review the warning again",
          warning_ids: session.warning_ids,
          warnings: session.warnings,
        });
        return;
      }
      const freshFeedback = session.fresh_feedback === true;
      if (shouldEndSession) clearFeedbackDelivery(req.params.key, activePolls, deliveredFeedback, events);
      let publishedSession = session;
      if (hasLayoutWarningPrompt) {
        await syncOutstandingRepairs(req.params.key);
        publishedSession = (await store.findByKey(req.params.key)) || session;
        events.emit("layout-warnings", req.params.key, serializeLayoutWarnings(publishedSession.layout_warnings));
      }
      if (shouldEndSession) events.emit("ended", req.params.key, publishedSession.ended_by);
      else if (freshFeedback) events.emit("feedback", req.params.key, publishedSession.ended_by);
      // The accepted batch is part of the conversation now: answer with the transcript so the
      // sending chrome can settle its queued bubbles in place, and sync every other tab of this
      // session at send time rather than when a poll happens to take the batch.
      events.emit("chat-sync", req.params.key, publishedSession);
      const sync = serializeChatSync(publishedSession);
      if (link) sync.chat = chatWithoutLocalFiles(sync.chat);
      res.json({
        status: "queued",
        pending_prompts: publishedSession.pending_prompts,
        ...sync,
      });
      if (shouldEndSession) await shutdownIfNoLiveSessions();
    } catch (error) {
      next(error);
    }
  });

  // The reviewer's unsent notes, mirrored from the chrome as they change so closing the tab does
  // not lose them (src/review-drafts.js). Same-origin guarded like /prompts: a stored draft is
  // restored into the next tab's queue, where one click sends it as the reviewer's own words. It
  // never emits `feedback`: a draft reaches the agent only once the reviewer sends it.
  app.put("/api/:key/drafts", async (req, res, next) => {
    try {
      if (!isSameOriginRequest(req, allowedHostnames, allowAnyHostname)) {
        res.status(403).json({ error: "cross-origin draft write rejected" });
        return;
      }
      if (!normalizeDraftTabId(req.body?.tab) || !normalizeDraftSeq(req.body?.seq)) {
        res.status(400).json({ error: "a draft write needs a tab id and a sequence number" });
        return;
      }
      const result = await store.saveDrafts(req.params.key, req.body || {});
      if (!result) {
        res.status(404).json({ error: "session not found" });
        return;
      }
      if (result.ended) {
        res.status(409).json({ status: "ended", ended_by: result.ended_by });
        return;
      }
      // Not newer than what the server holds (a reload after the clock went back): nothing was
      // stored, and the chrome continues above the stored seq.
      if (!result.changed) {
        res.json({ status: "stale", seq: result.seq });
        return;
      }
      res.json({ status: "saved" });
    } catch (error) {
      if (error instanceof DraftTooLargeError) {
        res.status(413).json({ error: "draft too large" });
        return;
      }
      next(error);
    }
  });

  // Passive detection. A diagnostic pass updates the warning inbox and notifies open browser
  // chromes - it never emits "feedback", so it can never make `folio-axi poll` return and can
  // never wake an agent. Only the user's explicit "Queue selected fixes" does that, through the
  // ordinary prompt queue.
  app.post("/api/:key/layout-diagnostics", async (req, res, next) => {
    try {
      const result = await store.recordLayoutDiagnostics(req.params.key, req.body || {}, {
        viewportClasses: diagnosticViewportClasses,
      });
      if (!result) {
        res.status(404).json({ error: "session not found" });
        return;
      }
      const activeCount = activeLayoutWarningCount(result.session.layout_warnings);
      if (!result.stale) {
        await syncOutstandingRepairs(req.params.key);
        if (result.changed) events.emit("layout-warnings", req.params.key, result.warnings);
      }
      res.json({ status: result.stale ? "stale" : "recorded", active_count: activeCount, warnings: result.warnings });
    } catch (error) {
      next(error);
    }
  });

  app.get("/api/:key/layout-warnings", async (req, res, next) => {
    try {
      const result = await store.listLayoutWarnings(req.params.key);
      if (!result) {
        res.status(404).json({ error: "session not found" });
        return;
      }
      res.json({ warnings: result.warnings, revision: result.revision });
    } catch (error) {
      next(error);
    }
  });

  // Prepare the user's selected warnings. The prompt commits the repair request through
  // /api/:key/prompts with the rest of the ordinary feedback queue.
  app.post("/api/:key/layout-warnings/queue", async (req, res, next) => {
    try {
      const result = await store.prepareLayoutWarningFixes(req.params.key, req.body?.ids);
      if (!result) {
        res.status(404).json({ error: "session not found" });
        return;
      }
      res.json({
        status: result.queued.length > 0 ? "prepared" : "unchanged",
        queued_count: result.queued.length,
        prompt: result.prompt,
        warnings: result.warnings,
      });
    } catch (error) {
      next(error);
    }
  });

  app.post("/api/:key/layout-warnings/dismiss", async (req, res, next) => {
    try {
      const result = await store.dismissLayoutWarning(req.params.key, req.body?.id);
      if (!result) {
        res.status(404).json({ error: "session not found" });
        return;
      }
      if (result.changed) events.emit("layout-warnings", req.params.key, result.warnings);
      res.json({ status: result.changed ? "dismissed" : "unchanged", warnings: result.warnings });
    } catch (error) {
      next(error);
    }
  });

  // The narrow fatal path: the artifact cannot be served, or one of its own local assets failed
  // to load. There is no usable review to triage from, so this still reaches the agent directly.
  app.post("/api/:key/artifact-failures", async (req, res, next) => {
    try {
      const result = await store.recordArtifactFailures(req.params.key, req.body || {});
      if (!result) {
        res.status(404).json({ error: "session not found" });
        return;
      }
      if (result.stale) {
        res.status(409).json({ status: "stale" });
        return;
      }
      if (result.changed) events.emit("feedback", req.params.key);
      res.json({ status: "recorded" });
    } catch (error) {
      next(error);
    }
  });

  app.post("/api/:key/end", async (req, res, next) => {
    try {
      const session = await store.endSession(req.params.key, "user");
      clearFeedbackDelivery(req.params.key, activePolls, deliveredFeedback, events);
      events.emit("ended", req.params.key, session?.ended_by);
      res.json({ status: "ended" });
      await shutdownIfNoLiveSessions();
    } catch (error) {
      next(error);
    }
  });

  // Folio: the CLI acks a delivery only after it has written the feedback to its stdout. Until
  // then the batch stays in `unacked_delivery` and the next poll gets it again.
  app.post("/api/:key/ack", async (req, res, next) => {
    try {
      if (hasPresentOriginOrReferer(req) && !isSameOriginRequest(req, allowedHostnames, allowAnyHostname)) {
        res.status(403).json({ error: "cross-origin ack rejected" });
        return;
      }
      const result = await store.ackDelivery(req.params.key, String(req.body?.delivery_id || ""));
      if (result.status === "missing") {
        res.status(404).json({ error: "session not found" });
        return;
      }
      if (result.status === "acked") {
        await publishChatSync(req.params.key);
        // Feedback queued while that batch was out can wake an idle agent now.
        events.emit("delivery-acked", req.params.key);
      }
      res.json(result);
    } catch (error) {
      next(error);
    }
  });

  app.post("/api/:key/agent-reply", async (req, res, next) => {
    try {
      // Folio: the user usually closes a review with Send & End, and the agent's answer to that
      // last batch belongs in the transcript. The reply never reopens the session; a session the
      // agent ended itself still refuses, as before.
      // Folio: `reply_to` aims the reply at one note's thread (`folio-axi reply --to <note>`).
      const replyTo = requestedReplyTo(req.body);
      if (replyTo === null) {
        malformedReplyTo(res);
        return;
      }
      const existing = await store.findByKey(req.params.key);
      const userEnded = existing?.status === "ended" && existing.ended_by === "user";
      const session = await publishAgentReply(req.params.key, String(req.body?.text || ""), {
        requireOpen: !userEnded,
        replyTo,
      });
      if (!session) {
        res.status(404).json({ error: "session not found" });
        return;
      }
      if (session.status === "ended" && !userEnded) {
        res.status(409).json({ status: "ended", ended_by: session.ended_by });
        return;
      }
      if (session.note_not_found) {
        noteNotFound(res, replyTo);
        return;
      }
      res.json({
        status: "sent",
        // The thread the reply joined, and the notes of this round still without an answer.
        ...(replyTo
          ? {
              reply_to: session.chat.at(-1)?.reply_to || replyTo,
              unanswered: openDeliveryNotes(session.chat, session.closed_delivery_seq),
            }
          : {}),
        ...(session.status === "ended" ? { session_ended: true, ended_by: session.ended_by } : {}),
      });
    } catch (error) {
      next(error);
    }
  });

  // Folio: Claude Code's SessionEnd and SessionStart hooks say when an agent session ends or
  // resumes. Pages it owns then tell the user whether anyone is left to read what they send.
  app.post("/api/agent-session", async (req, res, next) => {
    try {
      if (hasPresentOriginOrReferer(req) && !isSameOriginRequest(req, allowedHostnames, allowAnyHostname)) {
        res.status(403).json({ error: "cross-origin agent-session rejected" });
        return;
      }
      // The hook finds this server by port alone, so it names the installation it belongs to. A
      // server on another state file answers 409 and that hook writes its own state instead.
      if (req.body?.state_id !== undefined && !serverStateIds.includes(req.body.state_id)) {
        res.status(409).json({ error: "this server belongs to another Folio installation" });
        return;
      }
      const sessionId = normalizeOwnerSessionId(req.body?.session_id);
      const state = req.body?.state;
      if (!sessionId || (state !== "closed" && state !== "active")) {
        res.status(400).json({ error: "agent-session needs a session_id and state closed or active" });
        return;
      }
      const changed = await store.setOwnerSessionClosed(sessionId, state === "closed");
      for (const session of changed) events.emit("agent-session", session.key, state === "closed");
      // The session's wake hook has nobody left to wake.
      if (state === "closed") agentWaits.release(sessionId, Date.now(), "closed");
      res.json({ status: state, pages: changed.length });
    } catch (error) {
      next(error);
    }
  });

  // Folio A1: Claude Code's wake hook (`folio-axi hook wake`, asyncRewake) waits here while its
  // session is idle. This only reports which owned pages have feedback nobody else is taking; the
  // hook then takes it through `/api/poll?fresh=1` and acks after Claude Code has it. One wait per
  // agent session: a newer one (a later Stop) replaces an older one, and the UserPromptSubmit hook
  // releases it while the session is busy. Pages a poll is holding are left to that poll.
  app.get("/api/agent-wait", (req, res) => {
    if (hasPresentOriginOrReferer(req) && !isSameOriginRequest(req, allowedHostnames, allowAnyHostname)) {
      res.status(403).json({ error: "cross-origin agent-wait rejected" });
      return;
    }
    if (req.query.state_id !== undefined && !serverStateIds.includes(String(req.query.state_id))) {
      res.status(409).json({ error: "this server belongs to another Folio installation" });
      return;
    }
    const sessionId = normalizeOwnerSessionId(req.query.session_id);
    if (!sessionId) {
      res.status(400).json({ error: "agent-wait needs a session_id" });
      return;
    }
    const startedAt = agentWaitTime(req.query.started_at);
    const timeoutMs =
      req.query.timeoutMs === undefined ? null : Math.max(0, Math.min(Number(req.query.timeoutMs) || 0, 2147483647));
    agentWaits.wait({ req, res, sessionId, startedAt, timeoutMs, promptsOnly: req.query.prompts_only === "1" });
  });

  app.post("/api/agent-wait/release", (req, res) => {
    if (hasPresentOriginOrReferer(req) && !isSameOriginRequest(req, allowedHostnames, allowAnyHostname)) {
      res.status(403).json({ error: "cross-origin agent-wait release rejected" });
      return;
    }
    if (req.body?.state_id !== undefined && !serverStateIds.includes(req.body.state_id)) {
      res.status(409).json({ error: "this server belongs to another Folio installation" });
      return;
    }
    const sessionId = normalizeOwnerSessionId(req.body?.session_id);
    if (!sessionId) {
      res.status(400).json({ error: "agent-wait release needs a session_id" });
      return;
    }
    const before = agentWaitTime(req.body?.before);
    const status = req.body?.busy === true ? "busy" : "released";
    res.json({ status: agentWaits.release(sessionId, before, status) ? "released" : "none" });
  });

  // Static export: inline the artifact's local assets into one portable HTML file the user can
  // open from disk or host anywhere, with no dependency on this server. Remote CDN/font URLs are
  // left as references for the browser to load, so the export needs network to render those.
  app.get("/api/:key/export", async (req, res, next) => {
    try {
      const session = await store.findByKey(req.params.key);
      if (!session) {
        res.status(404).json({ error: "session not found" });
        return;
      }
      if (refuseNonHtmlArtifact(session, res)) return;
      const source = await readFile(session.file, "utf8");
      const root = path.dirname(session.file);
      const { html, warnings } = await buildSelfContainedHtml(source, {
        baseDir: root,
        confineDir: root,
        resolveAbsolute: resolveDesignAssetPath,
        ...(req[REMOTE_LINK] ? { isWithheld: remoteReview.isExcluded } : {}),
      });
      const { unresolved, notices } = splitExportWarnings(warnings);
      // Although this response downloads in normal chrome usage, an escaped artifact popup can
      // navigate to it directly. Preserve the artifact's opaque-origin boundary if the browser
      // renders the exported HTML instead of saving it.
      res.setHeader("content-security-policy", ARTIFACT_CONTENT_SECURITY_POLICY);
      res.setHeader("content-disposition", exportContentDisposition(session.file));
      res.setHeader("x-lavish-export-warning-count", String(unresolved.length));
      res.setHeader("x-lavish-export-notice-count", String(notices.length));
      res.type("html").send(html);
    } catch (error) {
      next(error);
    }
  });

  // Hosted share: build the local-inlined artifact and publish it to ht-ml.app, a third-party
  // hosting service not part of Folio, or to the share server the owner configured (`shareEnv`),
  // returning the share URL. Remote CDN/font references are left intact for the viewer's browser
  // to load.
  // Publishing creates a public page unless a password is supplied, so this is gated
  // behind a same-origin check - a cross-origin page must not be able to drive a publish via the
  // loopback server.
  app.post("/api/:key/share", async (req, res, next) => {
    try {
      if (!isSameOriginRequest(req, allowedHostnames, allowAnyHostname)) {
        res.status(403).json({ error: "cross-origin share request rejected" });
        return;
      }
      const session = await store.findByKey(req.params.key);
      if (!session) {
        res.status(404).json({ error: "session not found" });
        return;
      }
      if (refuseNonHtmlArtifact(session, res)) return;
      const body = req.body || {};
      // The password is generated here rather than in the chrome because chrome-client.js is
      // served raw and cannot import modules: a browser-side generator would be a second copy of
      // the length rule, free to drift from the one the CLI uses.
      const generatePassword = body.generate_password === true;
      const password = generatePassword ? generateSharePassword() : optionalBodyString(body.password);
      const source = await readFile(session.file, "utf8");
      const root = path.dirname(session.file);
      const { html, warnings } = await buildSelfContainedHtml(source, {
        baseDir: root,
        confineDir: root,
        resolveAbsolute: resolveDesignAssetPath,
      });
      let site;
      try {
        const publishEnv = shareEnv();
        assertShownDestination(body.destination, publishEnv);
        site = await publishToHtmlApp(html, { password, env: publishEnv });
      } catch (error) {
        // Same three-way split the CLI makes, from the same shared classifiers, and the stakes
        // here are higher: the password was minted in this request, so a failure that discards it
        // can leave the page live behind a secret nobody was ever shown.
        const message = error instanceof Error ? error.message : String(error);
        // A 200 the host answered with an unreadable body is not an unknown outcome - the page
        // landed - so whatever fields did arrive go back rather than being hedged away.
        const landed = publishedDespiteError(error);
        if (landed) {
          res.status(502).json({
            error: message,
            outcome: "published-incomplete",
            public: !password,
            ...(landed.url ? { url: landed.url } : {}),
            ...(landed.siteId ? { site_id: landed.siteId } : {}),
            ...(landed.updateKey ? { update_key: landed.updateKey } : {}),
            ...(generatePassword ? { password } : {}),
          });
          return;
        }
        // Only a 4xx proves nothing was published.
        const rejected = hostRejectedShareWrite(error);
        res.status(502).json({
          error: message,
          outcome: rejected ? "rejected" : "indeterminate",
          ...(rejected
            ? {}
            : {
                public: !password,
                // A rejection gates nothing, so it must never carry the password.
                ...(generatePassword ? { password } : {}),
              }),
        });
        return;
      }
      const { unresolved, notices } = splitExportWarnings(warnings);
      res.json({
        ...site,
        // Only a password Folio minted goes back to the browser; one the user typed is already
        // theirs, and echoing it would put it in a field they did not ask to have filled.
        ...(generatePassword ? { password } : {}),
        ...(warnings.length ? { warnings: exportWarningSummaries(warnings) } : {}),
        ...(unresolved.length ? { unresolved_local_assets: exportWarningSummaries(unresolved) } : {}),
        ...(notices.length ? { notices: exportWarningSummaries(notices) } : {}),
      });
    } catch (error) {
      next(error);
    }
  });

  app.post("/api/end", async (req, res, next) => {
    try {
      // Folio (#373): a deleted HTML file has no realpath any more; fall back to the stored path.
      let key;
      try {
        key = sessionKey(await canonicalFile(req.body.file));
      } catch (error) {
        if (error?.code !== "ENOENT") throw error;
        const stored = await store.findByStoredFile(req.body.file);
        if (!stored) {
          res.status(404).json(endNotFound());
          return;
        }
        key = stored.key;
      }
      const session = await store.endSession(key, "agent");
      // Folio: a page that was never opened (or whose record was pruned) has nothing to end.
      if (!session) {
        res.status(404).json(endNotFound());
        return;
      }
      clearFeedbackDelivery(key, activePolls, deliveredFeedback, events);
      events.emit("ended", key, session?.ended_by);
      res.json({ status: "ended" });
      await shutdownIfNoLiveSessions();
    } catch (error) {
      next(error);
    }
  });

  app.get("/session/:key", async (req, res, next) => {
    try {
      const chromeLoad = await store.issueReviewerHandoff(req.params.key);
      if (!chromeLoad) {
        sendSessionNotFound(req, res);
        return;
      }
      const session = chromeLoad.session;
      if (refuseNonHtmlArtifact(session, res)) return;
      await watchSession(session, watchers, events, logEvent, reloadDebounceMs);
      const artifactHtml = await readFile(session.file, "utf8").catch(() => "");
      const { faviconTag, title } = extractArtifactHead(artifactHtml);
      // Nothing legitimately frames the review chrome - it is the top-level
      // page, and shares/exports ship standalone HTML rather than embedding it.
      // Refusing to be framed denies an attacker page both a window handle to
      // this chrome and a clickjacking surface over Send. Scoped to this route:
      // /artifact/* is framed by this page and /whiteboard-frame is framed by
      // that artifact document, whose sandbox gives it an opaque origin no
      // frame-ancestors expression can name.
      res.setHeader("x-frame-options", "DENY");
      res.setHeader("content-security-policy", "frame-ancestors 'none'");
      const project = projectForFile(session.file, { agentCwd: session.agent_cwd });
      res.type("html").send(
        createChromeHtml(session, {
          layoutGateEnabled: shouldEnableLayoutGate(req.query || {}),
          faviconTag,
          title: chromeTitle(title, project),
          project,
          artifactRevision: chromeLoad.artifact_revision,
          artifactLoadToken: chromeLoad.artifact_load_token,
          artifactLoadSequence: chromeLoad.artifact_load_sequence,
          chromeLoadToken: chromeLoad.chrome_load_token,
          attachmentMaxBytes: attachmentConfig.maxBytes,
          attachmentMaxCount: attachmentConfig.maxPerPrompt,
          shareBackend: shownShareBackend(),
          linkFrame: req[REMOTE_LINK]?.frame,
        }),
      );
    } catch (error) {
      next(error);
    }
  });

  app.get("/artifact/:key", (req, res) => {
    res.redirect(`/artifact/${req.params.key}/index.html`);
  });

  app.post("/api/:key/chrome-loads/begin", async (req, res, next) => {
    try {
      if (!isSameOriginRequest(req, allowedHostnames, allowAnyHostname)) {
        res.status(403).json({ error: "cross-origin chrome handoff rejected" });
        return;
      }
      const handoff = await store.issueReviewerHandoff(req.params.key);
      if (!handoff) {
        res.status(404).json({ error: "session not found" });
        return;
      }
      res.json({
        chrome_load_token: handoff.chrome_load_token,
        artifact_revision: handoff.artifact_revision,
        artifact_load_token: handoff.artifact_load_token,
        artifact_load_sequence: handoff.artifact_load_sequence,
      });
    } catch (error) {
      next(error);
    }
  });

  app.post("/api/:key/artifact-loads/begin", async (req, res, next) => {
    try {
      const result = await store.beginArtifactLoad(req.params.key, {
        requestId: req.body?.request_id,
        requestSequence: req.body?.request_sequence,
        handoffToken: req.body?.chrome_load_token,
      });
      if (!result) {
        res.status(404).json({ error: "session not found" });
        return;
      }
      if (result.stale) {
        res.status(409).json({ status: result.stale });
        return;
      }
      res.json({ artifact_revision: result.artifact_revision, artifact_load_token: result.artifact_load_token });
    } catch (error) {
      next(error);
    }
  });

  app.get(/^\/artifact\/([^/]+)\/index\.html$/, async (req, res, next) => {
    try {
      res.setHeader("content-security-policy", ARTIFACT_CONTENT_SECURITY_POLICY);
      const key = req.params[0];
      const token = String(req.query.artifact_load_token || "");
      const revision = req.query.artifact_revision;
      const beforeRead = await store.verifyArtifactLoad(key, token, revision);
      if (!beforeRead) {
        sendSessionNotFound(req, res);
        return;
      }
      if (refuseNonHtmlArtifact(beforeRead.session, res)) return;
      if (!beforeRead.valid) {
        res
          .status(409)
          .type("html")
          .send(
            "<!doctype html><title>Artifact load expired</title><p>This artifact load is no longer current. Reload Folio to continue.</p>",
          );
        return;
      }
      const html = await readFile(beforeRead.session.file, "utf8");
      const verified = await store.verifyArtifactLoad(key, token, revision);
      if (!verified?.valid) {
        res
          .status(409)
          .type("html")
          .send(
            "<!doctype html><title>Artifact load expired</title><p>This artifact load is no longer current. Reload Folio to continue.</p>",
          );
        return;
      }
      res.type("html").send(injectLavishSdk(html, key, verified.artifact_revision, verified.artifact_load_token));
    } catch (error) {
      next(error);
    }
  });

  app.get(/^\/artifact\/([^/]+)\/(.+)$/, async (req, res, next) => {
    try {
      res.setHeader("content-security-policy", ARTIFACT_CONTENT_SECURITY_POLICY);
      const key = req.params[0];
      const assetPath = req.params[1];
      const session = await store.findByKey(key);
      if (!session) {
        sendSessionNotFound(req, res);
        return;
      }
      if (refuseNonHtmlArtifact(session, res)) return;
      const root = artifactTreeRoot(session.file);
      const file = await resolveArtifactAsset(root, assetPath);
      if (!file) {
        res.status(403).send("Forbidden");
        return;
      }
      if (req[REMOTE_LINK] && remoteReview.isExcluded(file)) {
        next(Object.assign(new Error("Not found"), { status: 404 }));
        return;
      }
      const mediaType = passiveMediaType(file);
      if (mediaType && (await isRegularFile(file))) {
        // A video or audio file opened in its own tab (an artifact link, a middle-click) becomes a
        // top-level media document. Sandboxed, its origin is opaque, Chrome refuses the document's
        // own load of the file as a cross-origin request, and the video never plays. A media
        // document runs no script, so it needs no sandbox. The exact type plus nosniff keep the
        // browser from rendering these bytes as anything else; failures keep the sandbox.
        res.removeHeader("content-security-policy");
        res.setHeader("x-content-type-options", "nosniff");
        res.type(mediaType);
      }
      res.sendFile(file, { dotfiles: "allow" });
    } catch (error) {
      next(error);
    }
  });

  app.get("/events/:key", (_req, res) => {
    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      connection: "close",
    });
    res.end(`event: chrome-reload\ndata: ${JSON.stringify({ reason: "server-restarted" })}\n\n`);
  });

  app.get("/chrome-client.js", async (req, res, next) => {
    try {
      res.type("application/javascript").send(await readFile(chromeClientUrl, "utf8"));
    } catch (error) {
      next(error);
    }
  });

  app.get("/chrome.css", async (req, res, next) => {
    try {
      res.type("text/css").send(await readFile(chromeCssUrl, "utf8"));
    } catch (error) {
      next(error);
    }
  });

  app.get("/design/:asset", async (req, res, next) => {
    try {
      const asset = designAssetUrls[req.params.asset];
      if (!asset) {
        res.status(404).send("Not found");
        return;
      }
      res.type(asset.type).send(await readDesignAsset(asset));
    } catch (error) {
      next(error);
    }
  });

  app.get("/sdk.js", async (req, res, next) => {
    try {
      const verified = await store.verifyArtifactLoad(
        String(req.query.key || ""),
        req.query.artifact_load_token,
        req.query.artifact_revision,
      );
      if (!verified) {
        sendSessionNotFound(req, res);
        return;
      }
      if (!verified.valid) {
        res.status(409).json({ status: "stale" });
        return;
      }
      res.type("application/javascript").send(
        createSdkJs(String(req.query.key || ""), verified.artifact_revision, verified.artifact_load_token, {
          maxAttachmentCount: attachmentConfig.maxPerPrompt,
          maxAttachmentBytes: attachmentConfig.maxBytes,
        }),
      );
    } catch (error) {
      next(error);
    }
  });

  // The whiteboard frame page. Hosted by the chrome in a dedicated sandboxed
  // iframe (allow-scripts allow-popups, no allow-same-origin) so untrusted
  // Mermaid text renders - and the Excalidraw editor runs - inside an opaque
  // origin, matching the artifact iframe's trust posture. The chrome passes
  // the diagram source and saved scene over postMessage after the frame
  // reports ready.
  app.get("/whiteboard-frame", (req, res) => {
    res.setHeader("cache-control", "no-store");
    // The frame's channel token is minted for one session, so the caller must
    // name it. Both call sites (the chrome overlay and the artifact SDK's
    // inline embed) know their own key; a request without one could only
    // produce a token that authenticates nothing, so reject it outright.
    const sessionKey = String(req.query.key || "");
    if (!isValidWhiteboardKey(sessionKey)) {
      res.status(400).type("text/plain").send("Missing session key");
      return;
    }
    res.type("html").send(createWhiteboardFrameHtml(createWhiteboardChannelToken(whiteboardChannelSecret, sessionKey)));
  });

  // Whiteboard bundle, stylesheet, and vendored Excalidraw fonts. The frame
  // runs in an opaque origin, and font fetches from an opaque origin are
  // CORS-gated, so this static, public-content route must answer with
  // Access-Control-Allow-Origin: * or every canvas font falls back.
  app.get(/^\/whiteboard-assets\/(.+)$/, async (req, res, next) => {
    try {
      const file = await resolveArtifactAsset(whiteboardAssetsDir, req.params[0]);
      if (!file) {
        res.status(403).send("Forbidden");
        return;
      }
      if (!existsSync(file)) {
        res
          .status(404)
          .send(existsSync(whiteboardAssetsDir) ? "Not found" : "Whiteboard bundle missing - run `pnpm run build`");
        return;
      }
      res.setHeader("access-control-allow-origin", "*");
      // Revalidate on every use (304 via Last-Modified/ETag): the bundle URL
      // is unversioned, and a memory-cached stale bundle after an upgrade or
      // local rebuild is far worse than cheap loopback revalidations.
      res.setHeader("cache-control", "no-cache");
      // Traversal is already rejected by resolveArtifactAsset; "allow" keeps
      // dot components in the assets dir's own absolute path (e.g. a checkout
      // under a dot-directory) from 403ing every asset.
      res.sendFile(file, { dotfiles: "allow" });
    } catch (error) {
      next(error);
    }
  });

  // Mermaid sources for a session's artifact, extracted from the HTML on disk
  // in document order so `index` matches the browser's `.mermaid` element
  // order. The hash feeds whiteboard staleness detection.
  app.get("/api/:key/mermaid-sources", async (req, res, next) => {
    try {
      const session = await store.findByKey(req.params.key);
      if (!session) {
        res.status(404).json({ error: "session not found" });
        return;
      }
      if (refuseNonHtmlArtifact(session, res)) return;
      const html = await readFile(session.file, "utf8").catch(() => "");
      const extracted = extractMermaidSources(html);
      const usesLibraries = extracted.some(({ source }) => parseLibraryIconDirectives(source).length > 0);
      const snapshot = usesLibraries ? await loadExcalidrawLibraries(libraryDir) : null;
      const libraries = snapshot ? snapshot.libraries : [];
      const sources = extracted.map(({ index, source }) => ({
        index,
        source,
        hash: whiteboardSourceHash(source, libraries),
      }));
      // The chrome compares this with /api/whiteboard-libraries' version: a
      // library file that changed between the two requests means the frame's
      // libraries do not match these hashes.
      res.json(snapshot ? { sources, libraries_version: snapshot.version } : { sources });
    } catch (error) {
      next(error);
    }
  });

  // User-supplied Excalidraw libraries for every whiteboard's library panel and
  // for `%% lavish-icon` nodes. Read-only: Folio never writes that directory.
  app.get("/api/whiteboard-libraries", async (req, res, next) => {
    try {
      if (hasPresentOriginOrReferer(req) && !isSameOriginRequest(req, allowedHostnames, allowAnyHostname)) {
        res.status(403).json({ error: "cross-origin whiteboard library request rejected" });
        return;
      }
      const { libraries, version } = await loadExcalidrawLibraries(libraryDir);
      res.setHeader("cache-control", "no-store");
      res.json({ libraries: libraries.map(({ id, items }) => ({ id, items })), version });
    } catch (error) {
      next(error);
    }
  });

  app.get("/api/:key/whiteboard/:index", async (req, res, next) => {
    try {
      const session = await store.findByKey(req.params.key);
      if (!session || !isValidDiagramIndex(req.params.index)) {
        res.status(404).json({ error: "whiteboard not found" });
        return;
      }
      const whiteboard = await loadWhiteboard(whiteboardStateRoot, req.params.key, Number(req.params.index));
      res.json({ whiteboard });
    } catch (error) {
      next(error);
    }
  });

  app.post("/api/:key/whiteboard-channel", async (req, res, next) => {
    try {
      if (!isSameOriginRequest(req, allowedHostnames, allowAnyHostname)) {
        res.status(403).json({ error: "cross-origin whiteboard channel request rejected" });
        return;
      }
      const session = await store.findByKey(req.params.key);
      if (!session) {
        res.status(404).json({ error: "session not found" });
        return;
      }
      if (!isValidWhiteboardChannelToken(req.body?.token, whiteboardChannelSecret, req.params.key)) {
        res.status(403).json({ error: "invalid whiteboard channel" });
        return;
      }
      res.json({ status: "authenticated" });
    } catch (error) {
      next(error);
    }
  });

  // Writing to the local state directory is a state-changing action, so both
  // whiteboard write routes are same-origin guarded like /share - a hostile
  // cross-origin page must not be able to fill the state dir through the
  // loopback server.
  app.put("/api/:key/whiteboard/:index", async (req, res, next) => {
    try {
      if (!isSameOriginRequest(req, allowedHostnames, allowAnyHostname)) {
        res.status(403).json({ error: "cross-origin whiteboard write rejected" });
        return;
      }
      const session = await store.findByKey(req.params.key);
      if (!session || !isValidWhiteboardKey(req.params.key) || !isValidDiagramIndex(req.params.index)) {
        res.status(404).json({ error: "whiteboard not found" });
        return;
      }
      const body = req.body || {};
      await saveWhiteboard(whiteboardStateRoot, req.params.key, Number(req.params.index), {
        sourceHash: String(body.source_hash || body.sourceHash || ""),
        textMetricsVersion: Number(body.text_metrics_version || body.textMetricsVersion) || 0,
        scene: body.scene ?? null,
        baseline: body.baseline ?? null,
      });
      res.json({ status: "saved" });
    } catch (error) {
      next(error);
    }
  });

  // Publish the agent-facing feedback files (.excalidraw scene + PNG preview)
  // for a diagram, returning their absolute paths for the queued prompt's
  // target. Files stay on this machine; the prompt carries only the paths.
  app.post("/api/:key/whiteboard/:index/feedback-files", async (req, res, next) => {
    try {
      if (!isSameOriginRequest(req, allowedHostnames, allowAnyHostname)) {
        res.status(403).json({ error: "cross-origin whiteboard write rejected" });
        return;
      }
      const session = await store.findByKey(req.params.key);
      if (!session || !isValidWhiteboardKey(req.params.key) || !isValidDiagramIndex(req.params.index)) {
        res.status(404).json({ error: "whiteboard not found" });
        return;
      }
      const body = req.body || {};
      const { scenePath, previewPath } = await writeWhiteboardFeedbackFiles(
        whiteboardStateRoot,
        req.params.key,
        Number(req.params.index),
        { scene: body.scene ?? null, pngDataUrl: String(body.pngDataUrl || body.png_data_url || "") },
      );
      // Folio: a link holder is told no path on this machine; `ownWhiteboardFiles` puts them back.
      const shown = (file) => (req[REMOTE_LINK] ? path.basename(file) : file);
      res.json({ scene_path: shown(scenePath), preview_path: shown(previewPath) });
    } catch (error) {
      next(error);
    }
  });

  // Annotation image attachments. Upload writes raw bytes to the state dir and
  // returns server-vetted metadata (content-hash id + absolute path); the prompt
  // later references the id and the server re-resolves it (see queuePrompts).
  // Upload and delete write/remove local files, so they are same-origin guarded
  // like the whiteboard writes - a hostile cross-origin page must not drive them.
  app.post("/api/:key/attachments", async (req, res, next) => {
    try {
      if (!isSameOriginRequest(req, allowedHostnames, allowAnyHostname)) {
        res.status(403).json({ error: "cross-origin attachment upload rejected" });
        return;
      }
      if (!isValidAttachmentKey(req.params.key) || !(await store.findByKey(req.params.key))) {
        res.status(404).json({ error: "session not found" });
        return;
      }
      // Read the raw stream ourselves, draining past the cap to end-of-body before
      // responding. That guarantees the browser receives the 413 for an over-cap
      // upload instead of a mid-stream connection reset (only the same-origin chrome
      // can reach this route, so draining a rejected body is bounded and trusted).
      const { tooLarge, buffer } = await readAttachmentUploadBody(req, attachmentConfig.maxBytes);
      if (tooLarge) {
        res.status(413).json({ error: `attachment exceeds the ${attachmentConfig.maxBytes} byte limit` });
        return;
      }
      // Finalize under the lifecycle lock so the dedup mtime refresh (B3), the dims
      // sidecar write, AND the disk-cap admission (reference snapshot + reclaim +
      // write) are one atomic critical section. Admission is a HARD cap: a new object
      // that can't fit after reclaiming unreferenced files is refused with 507, so
      // concurrent pages can never push committed storage past `maxDiskBytes` via
      // queued references (the sweep alone never evicts referenced files). The
      // eviction grace keeps a just-uploaded ready card off the reclaim list so it
      // survives until the user sends it.
      const attachment = await store.runExclusive(async () => {
        const referenced = await store.referencedAttachmentIds();
        return writeAttachment(attachmentStateRoot, req.params.key, buffer, {
          maxBytes: attachmentConfig.maxBytes,
          maxDiskBytes: attachmentConfig.maxDiskBytes,
          maxObjects: attachmentConfig.maxObjects,
          ttlMs: attachmentConfig.ttlMs,
          referenced,
          evictionGraceMs: attachmentConfig.evictionGraceMs,
        });
      });
      res.json({ status: "stored", attachment: req[REMOTE_LINK] ? { ...attachment, path: undefined } : attachment });
    } catch (error) {
      next(error);
    }
  });

  app.get("/api/:key/attachments/:id", async (req, res, next) => {
    try {
      // D6: a render is one stat + one streamed read. `statAttachmentForServe`
      // confirms existence and derives the mime from the validated id extension
      // WITHOUT re-parsing the image to recover dimensions the route never uses.
      const serve = await statAttachmentForServe(attachmentStateRoot, req.params.key, req.params.id);
      if (!serve) {
        res.status(404).json({ error: "attachment not found" });
        return;
      }
      res.setHeader("cache-control", "private, max-age=300");
      res.type(serve.mime);
      res.sendFile(serve.file, { dotfiles: "allow" });
    } catch (error) {
      next(error);
    }
  });

  app.delete("/api/:key/attachments/:id", async (req, res, next) => {
    try {
      if (!isSameOriginRequest(req, allowedHostnames, allowAnyHostname)) {
        res.status(403).json({ error: "cross-origin attachment delete rejected" });
        return;
      }
      // Reference-counted delete under the lifecycle lock: a content-addressed file
      // shared by an already-queued prompt (the same image attached twice, deduped
      // to one id) must survive a chip removal, or the queued prompt's thumbnail and
      // path break. `referencedAttachmentIds` also covers attachments delivered
      // within the read grace, so a poll's images are not deletable out from under
      // the agent. The chrome never drives this route (see chrome-client's note on
      // the removed eager delete); it remains a same-origin-guarded server API.
      const status = await store.runExclusive(async () => {
        const referenced = await store.referencedAttachmentIds();
        if (referenced.has(`${req.params.key}/${req.params.id}`)) return "referenced";
        return (await removeAttachment(attachmentStateRoot, req.params.key, req.params.id)) ? "removed" : "absent";
      });
      res.json({ status });
    } catch (error) {
      next(error);
    }
  });

  app.use((error, req, res, _next) => {
    // Body-parser errors carry a meaningful HTTP status (413 payload-too-large,
    // 400 malformed JSON); surface it instead of flattening everything to 500.
    const status = Number(error?.statusCode || error?.status) || 500;
    // Folio: an unexpected error, or a file that is not there, names files on this machine, which a
    // link holder is not shown.
    if (req[REMOTE_LINK] && (status >= 500 || status === 404)) {
      if (status >= 500) {
        writeLog(`[folio] remote review request failed: ${error instanceof Error ? error.message : String(error)}`);
      }
      res.status(status).json({ error: "Folio could not answer this request." });
      return;
    }
    res.status(status).json({ error: error instanceof Error ? error.message : String(error) });
  });

  const eventWebSocketServer = new WebSocketServer({ noServer: true, maxPayload: 1024 });

  function rejectEventUpgrade(socket, status, message) {
    const body = `${message}\n`;
    socket.end(
      `HTTP/1.1 ${status} ${message}\r\nConnection: close\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
    );
  }

  function handleEventUpgrade(req, socket, head) {
    let pathname;
    try {
      pathname = new URL(String(req.url || ""), "http://lavish.local").pathname;
    } catch {
      rejectEventUpgrade(socket, 400, "Bad Request");
      return;
    }
    const match = pathname.match(/^\/events\/([^/]+)$/);
    if (!match) {
      rejectEventUpgrade(socket, 404, "Not Found");
      return;
    }

    const hostAllowed = allowAnyHostname
      ? parseHostAuthority(req.headers.host) !== null
      : isAllowedRequestHost(
          { host: req.headers.host, forwardedHost: req.headers["x-forwarded-host"] },
          allowedHostnames,
        );
    // WebSocket reads are not protected by CORS. Require the chrome page's exact Origin as well
    // as the normal Host allowlist so a foreign site cannot read a known session's live events.
    if (!hostAllowed || !req.headers.origin || !isSameOriginRequest(req, allowedHostnames, allowAnyHostname)) {
      rejectEventUpgrade(socket, 403, "Forbidden");
      return;
    }

    let key;
    try {
      key = decodeURIComponent(match[1]);
    } catch {
      rejectEventUpgrade(socket, 400, "Bad Request");
      return;
    }
    eventWebSocketServer.handleUpgrade(req, socket, head, (webSocket) => {
      const client = {
        sendEvent(type, data) {
          if (webSocket.readyState !== WebSocket.OPEN) return;
          if (type === "chat-sync" && req[REMOTE_LINK]) data = { ...data, chat: chatWithoutLocalFiles(data.chat) };
          webSocket.send(JSON.stringify({ type, data }));
        },
        close(code = 1001, reason = "Folio server shutdown") {
          webSocket.close(code, reason);
          const terminateTimer = setTimeout(() => {
            if (webSocket.readyState !== WebSocket.CLOSED) webSocket.terminate();
          }, WEBSOCKET_CLOSE_GRACE_MS);
          terminateTimer.unref?.();
          webSocket.once("close", () => clearTimeout(terminateTimer));
        },
        isClosed() {
          return webSocket.readyState === WebSocket.CLOSING || webSocket.readyState === WebSocket.CLOSED;
        },
      };
      webSocket.on("error", () => {});
      // Liveness, not latency: a reviewer whose machine slept leaves a socket that never emits
      // `close`, so only an unanswered ping proves they are gone. `terminate()` emits `close`,
      // which runs the same cleanup a graceful disconnect does - dropping the client from
      // liveEventClients and re-arming the idle timer.
      if (liveEventHeartbeatMs != null && liveEventHeartbeatMs > 0) {
        let awaitingPong = false;
        const heartbeat = setInterval(() => {
          if (awaitingPong) {
            logEvent?.(`event WebSocket heartbeat missed session=${key}, terminating`);
            webSocket.terminate();
            return;
          }
          awaitingPong = true;
          try {
            webSocket.ping();
          } catch {
            webSocket.terminate();
          }
        }, liveEventHeartbeatMs);
        heartbeat.unref?.();
        webSocket.on("pong", () => {
          awaitingPong = false;
        });
        webSocket.once("close", () => clearInterval(heartbeat));
      }
      const cleanup = attachLiveEventClient(client, key, (remove) => webSocket.once("close", remove));
      sendInitialLiveEventState(client, key, cleanup).catch((error) => {
        client.close(1011, "Failed to initialize live events");
        cleanup();
        logEvent?.(`event WebSocket initialization failed session=${key}: ${error?.message || error}`);
      });
    });
  }

  // Folio: opening a review link is a plain open. It brings back a page its agent or the stale sweep
  // ended, and leaves one the reviewer ended on this machine closed, as `/api/sessions` does.
  async function reopenForVisit(key) {
    const session = await pollOwnershipLock.runExclusive(() => store.reopenAgentEnded(key));
    if (!session) return;
    clearFeedbackDelivery(key, activePolls, deliveredFeedback, events);
    await syncOutstandingRepairs(key);
    await watchSession(session, watchers, events, logEvent, reloadDebounceMs);
  }

  const remoteReview = createRemoteReview({
    resolveAccess: () => resolveRemoteAccess(withConfiguredServerSettings(env, path.dirname(stateFile))),
    links: createRemoteLinks(path.join(path.dirname(stateFile), "remote-links.json")),
    app,
    handleUpgrade: handleEventUpgrade,
    findPage: async (key) => {
      const session = await store.findByKey(key);
      if (!session || !isHtmlPath(session.file)) return null;
      const { title } = await readArtifactTitle(session.file);
      return { file: session.file, title: title || path.basename(session.file) };
    },
    onVisit: reopenForVisit,
    localPort: () => publicPort || port,
    writeLog,
  });

  const httpServers = [];
  const boundHosts = [];
  let boundPort = port;
  let lastBindError = null;

  // One listen attempt. A listener that finishes binding after shutdown began is closed at once,
  // or it would keep the process alive with nothing left to serve.
  // A configured name is resolved here, through the same lookup and all-interfaces refusal as at
  // startup, so one that only resolves later is served at its address and reported by it. A name
  // that resolves to an address already bound is served by that listener.
  async function listenOnce(listenHost) {
    const address = isIP(listenHost) ? listenHost : (await resolveConcreteListenHosts([listenHost], lookupOptions))[0];
    if (address !== listenHost) {
      if (!listenHosts.includes(address)) listenHosts.push(address);
      if (boundHosts.includes(address)) {
        boundHosts.push(listenHost);
        return;
      }
    }
    const httpServer = await listenHttp(app, boundPort, address, (error) => {
      writeLog(`[folio] HTTP server error: ${error instanceof Error ? error.message : String(error)}`);
    });
    if (shuttingDown) {
      httpServer.close();
      throw new Error("Folio server is shutting down");
    }
    httpServer.on("upgrade", handleEventUpgrade);
    if (boundPort === 0) boundPort = httpServer.address().port;
    if (!publicPort) publicPort = boundPort;
    httpServers.push(httpServer);
    boundHosts.push(listenHost);
    if (address !== listenHost) boundHosts.push(address);
  }

  // Bind one address, retrying a transient failure. Whether anything else has bound yet is
  // deliberately NOT consulted here: that check used to run before the retry, which made both the
  // retry and the loopback fallback unreachable whenever the first (or only) host failed - exactly
  // the single pinned-host case, where the process then exited with no listener at all.
  async function bindListener(listenHost) {
    let retryIndex = 0;
    while (true) {
      try {
        await listenOnce(listenHost);
        return null;
      } catch (error) {
        if (!shuttingDown && retryIndex < BIND_RETRY_DELAYS_MS.length) {
          await new Promise((resolve) => setTimeout(resolve, BIND_RETRY_DELAYS_MS[retryIndex]));
          retryIndex += 1;
          continue;
        }
        return error instanceof Error ? error : new Error(String(error));
      }
    }
  }

  // Session URLs, the Host allowlist, and phone readiness all follow what is actually bound, so
  // they are recomputed whenever a listener comes up rather than frozen at startup.
  function applyNetworkState() {
    tailscalePhoneReady = Boolean(tailscale?.ipv4 && boundHosts.includes(tailscale.ipv4));
    if (linkHostName != null) {
      resolvedLinkHost = linkHostName;
    } else if (tailscalePhoneReady) {
      resolvedLinkHost = resolveLinkHost({ env: settingsEnv, tailscale, fallbackHost: host });
    } else if (boundHosts.includes(listenHosts[0])) {
      resolvedLinkHost = resolveLinkHost({ env: settingsEnv, tailscale: null, fallbackHost: host });
    } else {
      // Session URLs must name somewhere that is actually listening, so while the requested host
      // is unbound the link host moves to loopback unless the operator named one explicitly.
      resolvedLinkHost = resolveLinkHost({ env: settingsEnv, tailscale: null, fallbackHost: LOOPBACK_HOST });
    }
    const servesHost = (candidate) => candidate !== tailscale?.ipv4 || tailscalePhoneReady;
    const nextAllowedHostnames = buildAllowedHostnames({
      host: requestedListenHosts[0],
      hosts: [...requestedListenHosts.filter(servesHost), ...listenHosts.filter(servesHost), ...boundHosts],
      linkHost: resolvedLinkHost,
      allowedHosts: extraHosts,
    });
    allowedHostnames.clear();
    for (const allowedHostname of nextAllowedHostnames) allowedHostnames.add(allowedHostname);
  }

  // A later attempt for every requested address still unbound. Shared by the background schedule
  // and by /health?reconcile_network=1, so a CLI invocation right after the address frees up binds
  // it immediately instead of waiting for the next tick.
  let bindRecoveryInFlight = null;
  async function retryPendingBinds() {
    if (pendingBinds.size === 0 || shuttingDown) return;
    if (!bindRecoveryInFlight) {
      bindRecoveryInFlight = (async () => {
        let bound = false;
        for (const listenHost of [...pendingBinds.keys()]) {
          if (shuttingDown) return;
          try {
            await listenOnce(listenHost);
            pendingBinds.delete(listenHost);
            bound = true;
            writeLog(`[folio] now listening on ${hostForUrl(listenHost)}:${boundPort} after an earlier bind failure.`);
          } catch (error) {
            if (!shuttingDown) pendingBinds.set(listenHost, error instanceof Error ? error : new Error(String(error)));
          }
        }
        if (bound) applyNetworkState();
      })().finally(() => {
        bindRecoveryInFlight = null;
      });
    }
    await bindRecoveryInFlight;
  }

  let bindRecoveryAttempt = 0;
  function scheduleBindRecovery() {
    if (shuttingDown || pendingBinds.size === 0 || bindRecoveryTimer || !bindRecoveryDelaysMs.length) return;
    const delay = bindRecoveryDelaysMs[Math.min(bindRecoveryAttempt, bindRecoveryDelaysMs.length - 1)];
    bindRecoveryAttempt += 1;
    bindRecoveryTimer = setTimeout(() => {
      bindRecoveryTimer = null;
      retryPendingBinds()
        .catch(() => {})
        .finally(() => scheduleBindRecovery());
    }, delay);
    bindRecoveryTimer.unref?.();
  }

  // Loopback is bound first because it is this port's control address: every CLI probes it
  // whatever its own FOLIO_AXI_HOST says. Whoever holds it owns the port, so a second Folio
  // server started concurrently (two agents with different host settings) loses here and exits
  // instead of taking the remaining addresses and splitting one port across two daemons that share
  // one state file.
  const bindOrder = listenHosts.includes(LOOPBACK_HOST)
    ? [LOOPBACK_HOST, ...listenHosts.filter((listenHost) => listenHost !== LOOPBACK_HOST)]
    : listenHosts;
  for (const listenHost of bindOrder.filter((candidate) => isIP(candidate))) {
    const error = await bindListener(listenHost);
    if (!error) continue;
    lastBindError = error;
    if (listenHost === LOOPBACK_HOST && isAddressInUseBindError(error)) {
      const owner = await probeLavishHealth(LOOPBACK_HOST, boundPort);
      throw new Error(
        owner
          ? `Another Folio server (version ${owner.version || "unknown"}) already owns port ${boundPort} on ${LOOPBACK_HOST}; not starting a second one.`
          : `Loopback ${LOOPBACK_HOST}:${boundPort} is already in use; not starting a Folio server on another address.`,
        { cause: error },
      );
    }
    pendingBinds.set(listenHost, error);
  }
  for (const [listenHost, error] of unresolved) {
    if (isIP(listenHost)) continue;
    lastBindError = error;
    pendingBinds.set(listenHost, error);
  }

  // Loopback floor. A server that cannot reach its requested address is still far more useful on
  // loopback than absent: the local agent CLI keeps working, and the next invocation finds THIS
  // server instead of spawning a duplicate beside it. Only reached when nothing else bound and
  // loopback was not requested, so a healthy multi-listener startup is untouched.
  if (httpServers.length === 0 && !listenHosts.includes(LOOPBACK_HOST)) {
    const error = await bindListener(LOOPBACK_HOST);
    if (error) lastBindError = error;
  }
  if (httpServers.length === 0) {
    throw new Error(
      `Folio server failed to bind any address${lastBindError ? `: ${lastBindError.message}` : ""}`,
      lastBindError ? { cause: lastBindError } : undefined,
    );
  }
  // The CLI control channel only probes the primary requested host and loopback. A process that
  // bound neither is alive and unreachable, so close every listener already taken in this call.
  if (!boundHosts.includes(LOOPBACK_HOST) && !boundHosts.includes(listenHosts[0])) {
    const error = new Error(
      `Folio server failed to bind a control-channel address${lastBindError ? `: ${lastBindError.message}` : ""}`,
      lastBindError ? { cause: lastBindError } : undefined,
    );
    await Promise.all(
      httpServers.splice(0).map(
        (httpServer) =>
          new Promise((resolve) => {
            httpServer.close(() => resolve(undefined));
          }),
      ),
    );
    boundHosts.length = 0;
    throw error;
  }
  applyNetworkState();
  publicPort = httpServers[0].address().port;
  // Always logged, not only under --verbose: an address that silently stopped serving is what left
  // tailnet review links dead for most of an hour with nothing but a debug line to show for it.
  for (const [listenHost, error] of pendingBinds) {
    writeLog(`[folio] WARNING: ${describeBindFailure(listenHost, error)}`);
  }
  serverReady = true;
  scheduleBindRecovery();
  await remoteReview.sync();

  // `cause` is log-only and never reaches a chrome: `reason` is the user-facing SHUTDOWN_REASONS
  // value, and widening it here would let an internal cause render as a banner line that claims
  // something untrue. Without the log line, server.log records an exit with no explanation at all.
  function shutdown(reloadKey = "", reason = "", cause = "requested") {
    if (shuttingDown) return;
    shuttingDown = true;
    writeLog(`[folio] shutting down: ${cause}${reason ? ` (reason=${reason})` : ""}`);
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
    if (attachmentSweepTimer) {
      clearInterval(attachmentSweepTimer);
      attachmentSweepTimer = null;
    }
    if (bindRecoveryTimer) {
      clearTimeout(bindRecoveryTimer);
      bindRecoveryTimer = null;
    }
    if (staleSweepTimer) {
      clearTimeout(staleSweepTimer);
      staleSweepTimer = null;
    }
    // Only the chrome whose artifact is being reopened is reloaded: the replacement server
    // adopts that session via state.json once it binds, and the caller named it. Every other
    // open review page is told why this server went away and left alone - a forced reload of a
    // page the user is reading or writing in is exactly what this avoids.
    // Both events carry the same reason: the reloaded page can end up showing a line from it too,
    // and two pages describing one shutdown differently is how a false claim gets in.
    const shutdownData = { reason };
    for (const [client, clientKey] of liveEventClients) {
      try {
        if (reloadKey && clientKey === reloadKey) {
          client.sendEvent("chrome-reload", shutdownData);
        } else {
          client.sendEvent("chrome-outdated", shutdownData);
        }
        client.close();
      } catch {
        // best effort
      }
    }
    liveEventClients.clear();
    for (const timer of browserDisconnectTimers.values()) clearTimeout(timer);
    browserDisconnectTimers.clear();
    for (const w of watchers.values()) {
      w.close().catch(() => {});
    }
    watchers.clear();
    let remaining = httpServers.length + 1;
    const closed = () => {
      remaining -= 1;
      if (remaining === 0) shutdownResolve();
    };
    remoteReview.close().then(closed, closed);
    for (const httpServer of httpServers) {
      httpServer.close(closed);
      // Force-close keep-alive sockets so legacy SSE / long-polls don't keep us alive.
      if (typeof httpServer.closeAllConnections === "function") {
        httpServer.closeAllConnections();
      }
    }
  }

  // Idle self-shutdown: the timer only runs while nothing is connected. Any live event chrome or
  // active long-poll cancels it; losing the last connection (re)arms it.
  function refreshIdleTimer() {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
    if (shuttingDown || idleTimeoutMs == null) return;
    if (liveEventClients.size > 0 || activePolls.size > 0 || agentWaits.size > 0) return;
    idleTimer = setTimeout(() => {
      idleTimer = null;
      // A review link may be opened hours after it was sent, and nothing would start the server again.
      if (remoteReview.serving()) {
        refreshIdleTimer();
        return;
      }
      if (!shuttingDown && liveEventClients.size === 0 && activePolls.size === 0 && agentWaits.size === 0) {
        shutdown("", "", `idle-timeout after ${idleTimeoutMs}ms with no connections`);
      }
    }, idleTimeoutMs);
    idleTimer.unref?.();
  }

  // When the final open session ends with nothing connected, there is nothing left to serve,
  // so step down immediately rather than waiting out the idle timeout. If a browser chrome or
  // poll is still attached (e.g. the user is about to reopen), leave the server up and let the
  // idle timer reap it once those connections drop. Best-effort: never let a read failure
  // block the end response.
  async function shutdownIfNoLiveSessions() {
    // A waiting wake hook does not count: with every page ended it has nothing left to wait for.
    if (liveEventClients.size > 0 || activePolls.size > 0 || remoteReview.serving()) return;
    try {
      const sessions = await store.listSessions();
      if (sessions.every((session) => session.status === "ended")) {
        setImmediate(() => shutdown("", "", "last open session ended with no live connections"));
      }
    } catch {
      // ignore - the idle timer remains as a backstop
    }
  }

  // A queued repair batch is outstanding until a diagnostic pass re-checks it. While it is, the
  // agent's related saves coalesce into one artifact refresh for that group.
  async function syncOutstandingRepairs(key) {
    try {
      if (await store.hasOutstandingLayoutRepairs(key)) {
        outstandingRepairBatches.add(key);
      } else {
        outstandingRepairBatches.delete(key);
      }
    } catch {
      // Best effort - the normal debounce still applies.
    }
  }

  function reloadDebounceMs(key) {
    return outstandingRepairBatches.has(key) ? BATCH_RELOAD_DEBOUNCE_MS : RELOAD_DEBOUNCE_MS;
  }

  // Reference-aware attachment cleanup: reap files that are both past their TTL
  // and unreferenced, plus the optional disk-cap backstop. Runs once at startup
  // and then on a fixed interval; skipped entirely when neither a TTL nor a disk
  // cap is configured. Never touches attachments referenced by pending prompts.
  const attachmentSweepEnabled = attachmentConfig.ttlMs != null || attachmentConfig.maxDiskBytes != null;
  async function sweepAttachmentsNow() {
    try {
      // The reference snapshot AND the enumerate/delete run as one critical section
      // so a reference acquired mid-sweep (a concurrent upload finalize or /prompts
      // resolve) can never point at a file this sweep is about to remove (D5).
      const result = await store.runExclusive(async () => {
        const referenced = await store.referencedAttachmentIds();
        return sweepAttachments(attachmentStateRoot, {
          ttlMs: attachmentConfig.ttlMs,
          maxDiskBytes: attachmentConfig.maxDiskBytes,
          maxObjects: attachmentConfig.maxObjects,
          referenced,
          evictionGraceMs: attachmentConfig.evictionGraceMs,
        });
      });
      if (result.deleted > 0) {
        logEvent?.(`attachment sweep removed ${result.deleted} file(s), freed ${result.freedBytes} bytes`);
      }
    } catch (error) {
      logEvent?.(`attachment sweep failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (attachmentSweepEnabled) {
    sweepAttachmentsNow();
    attachmentSweepTimer = setInterval(() => {
      sweepAttachmentsNow();
    }, ATTACHMENT_SWEEP_INTERVAL_MS);
    attachmentSweepTimer.unref?.();
  }

  // Folio: end open pages nobody came back to (FOLIO_AXI_STALE_OPEN_DAYS). "Nobody there" is only
  // knowable once the polls and review tabs a restart cut off have had time to reattach - at
  // startup itself no page has anyone - so the pass runs once, a while after startup. It takes the
  // poll ownership lock, so a poll cannot claim a page between the check and the write. It never
  // steps the server down: a page ended here was not anyone's last act.
  async function endStalePagesNow() {
    try {
      const ended = await pollOwnershipLock.runExclusive(() =>
        store.endStaleSessions(staleOpenMs, { isBusy: (key) => activePolls.has(key) || hasLiveEventClient(key) }),
      );
      if (ended.length === 0) return;
      // A review tab that attached during the pass still learns its page ended.
      for (const session of ended) events.emit("ended", session.key, session.ended_by);
      writeLog(
        `[folio] ended ${ended.length} open page${ended.length === 1 ? "" : "s"} untouched for more than ${staleOpenMs / 86_400_000} days (FOLIO_AXI_STALE_OPEN_DAYS); a plain open brings one back`,
      );
    } catch (error) {
      writeLog(`[folio] ending stale pages failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (staleOpenMs != null) {
    staleSweepTimer = setTimeout(() => {
      staleSweepTimer = null;
      if (!shuttingDown) void endStalePagesNow();
    }, staleSweepDelayMs);
    staleSweepTimer.unref?.();
  }

  // Arm the idle timer for a server that is spawned but never opens a session.
  refreshIdleTimer();

  return {
    port: publicPort,
    hosts: boundHosts,
    addresses: httpServers.map((server) => server.address()),
    close: async () => {
      shutdown("", "", "close() called");
      await done;
    },
    done,
  };
}

function listenHttp(app, port, host, onRuntimeError) {
  return new Promise((resolve, reject) => {
    const server = createServer(app);
    let listening = false;
    const onError = (error) => {
      if (!listening) {
        server.off("listening", onListening);
        reject(error);
        return;
      }
      onRuntimeError?.(error);
    };
    const onListening = () => {
      listening = true;
      const address = server.address();
      if (address && typeof address === "object" && isWildcardHost(address.address)) {
        server.close(() => reject(new Error(`Refusing all-interfaces listener at ${address.address}`)));
        return;
      }
      resolve(server);
    };
    // Keep this listener after startup: removing it when `listening` fires turns any later server
    // error into an unhandled EventEmitter error that terminates the detached process silently.
    server.on("error", onError);
    server.once("listening", onListening);
    // `host` has already been sanitized by resolveListenHosts. Keeping this helper
    // concrete is an important defense: Tailscale reachability must never turn into
    // an all-interfaces wildcard listener.
    server.listen({ port, host });
  });
}

function tailscaleNetworkKey(tailscale) {
  if (!tailscale) return "down";
  if (tailscale.warning) return "incomplete";
  if (!tailscale.ipv4 || !tailscale.magicDnsName) return "incomplete";
  return `up\n${tailscale.ipv4}\n${tailscale.magicDnsName}`;
}

function isAddressInUseBindError(error) {
  return error instanceof Error && "code" in error && error.code === "EADDRINUSE";
}

// Whether a Folio server answers /health at this address. Bounded, because a foreign process
// that accepts the connection and never answers must not stall startup, and the socket is
// destroyed on every exit path: a lingering probe connection keeps a failed server process alive
// and holds the other process's close() open.
function probeLavishHealth(host, port) {
  return new Promise((resolve) => {
    const request = httpGet({ host, port, path: "/health", agent: false }, (response) => {
      let body = "";
      response.setEncoding("utf8");
      response.on("data", (chunk) => {
        body += chunk;
        if (body.length > 64 * 1024) request.destroy();
      });
      response.on("end", () => {
        request.destroy();
        try {
          const parsed = JSON.parse(body);
          resolve(parsed && typeof parsed === "object" && parsed.app === "folio-axi" ? parsed : null);
        } catch {
          resolve(null);
        }
      });
      response.on("error", () => resolve(null));
    });
    request.setTimeout(LOOPBACK_OWNER_PROBE_TIMEOUT_MS, () => {
      request.destroy();
      resolve(null);
    });
    request.on("error", () => resolve(null));
    request.on("close", () => resolve(null));
  });
}

function wantsHtml(req) {
  const accept = String(req.get("accept") || "");
  return accept.toLowerCase().includes("text/html");
}

function createLandingHtml() {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Folio</title><style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#f7f4ef;color:#25221f;font:16px/1.5 system-ui,sans-serif}.card{width:min(560px,calc(100% - 40px));padding:32px;border:1px solid #d9d0c5;border-radius:16px;background:#fffdf9;box-shadow:0 12px 40px #25221f18}h1{margin:0 0 12px;font-size:26px}p{margin:0}</style></head><body><main class="card"><h1>Folio is running</h1><p>Open the review session URL printed by your agent.</p></main></body></html>`;
}

// Folio: who gets the page list at the server root (FOLIO_AXI_INDEX). "local", the default, is a
// request made on this machine; "lan" is every request the Host allowlist admits; `0`/`off` is
// nobody. An unknown value stays "local": a typo must never widen who can enumerate the pages.
export function resolveSessionIndexMode(env = process.env) {
  const raw = String(env.FOLIO_AXI_INDEX ?? "")
    .trim()
    .toLowerCase();
  if (raw === "lan") return "lan";
  if (raw === "0" || raw === "off") return "off";
  return "local";
}

function isLoopbackAddress(value) {
  const address = String(value || "")
    .toLowerCase()
    .replace(/^::ffff:/, "");
  if (isIP(address) === 4) return address.startsWith("127.");
  return address === "::1";
}

// Headers a tunnel, CDN or reverse proxy adds to a request it relays. One alone is enough, since
// each relay sends its own set and can be configured to drop the usual ones: a request carrying
// only `CF-Connecting-IP` or only `True-Client-IP` used to get the list. Matched by shape as
// well as by name so the next vendor's variant is caught too: any name that says "forwarded", any
// name whose last word is "ip" (`X-Real-IP`, `True-Client-IP`, `X-Client-IP`, ...), `Via`,
// `CDN-Loop`, `X-Original-*`, and the prefixes relays use for their own headers. Nothing a browser
// or a CLI on this machine sends has any of these shapes.
const RELAY_HEADER_PATTERN = /forwarded|(^|-)ip$|^(via|cdn-loop)$|^x-original-/;
const RELAY_HEADER_PREFIXES = [
  "cf-",
  "cloudfront-",
  "x-amz-cf-",
  "x-amzn-",
  "x-azure-",
  "x-arr-",
  "x-envoy-",
  "x-appengine-",
  "x-vercel-",
  "x-nf-",
  "x-akamai-",
  "akamai-",
  "fastly-",
  "fly-",
  "tailscale-",
  "ngrok-",
];

function isRelayHeader(name) {
  const lower = String(name).toLowerCase();
  return RELAY_HEADER_PATTERN.test(lower) || RELAY_HEADER_PREFIXES.some((prefix) => lower.startsWith(prefix));
}

// A request made on this machine: the socket's own peer is loopback (a LAN client can put any name
// in Host, and the loopback names are always allowlisted), the name it asked for is loopback, and
// nothing says a tunnel or reverse proxy on this machine is relaying it for someone else. That
// last part can only be as good as the relay is honest: one that rewrites Host to loopback and
// adds no header of its own looks exactly like a local browser (docs/reference.md, Page index).
/**
 * @param {{ remoteAddress?: string, host?: string, headers?: Record<string, unknown> }} request
 */
export function isLocalIndexRequest({ remoteAddress, host, headers = {} }) {
  if (!isLoopbackAddress(remoteAddress)) return false;
  const hostname = hostnameFromHostHeader(host ?? "");
  if (!hostname || !(hostname === "localhost" || isLoopbackAddress(hostname))) return false;
  return !Object.keys(headers).some(isRelayHeader);
}

export const SESSION_INDEX_LIMIT = 50;
const SESSION_KEY_PATTERN = /^[0-9a-f]{16}$/;
const SESSION_INDEX_CONTENT_SECURITY_POLICY =
  "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
const ARTIFACT_TITLE_READ_BYTES = 16 * 1024;

// The page's own <title>, from the first bytes of its file only. A file that is gone still has a
// session (its chat, `folio-axi end`), so it is reported rather than dropped.
async function readArtifactTitle(file) {
  let handle;
  try {
    handle = await open(file, "r");
    const { bytesRead, buffer } = await handle.read(
      Buffer.alloc(ARTIFACT_TITLE_READ_BYTES),
      0,
      ARTIFACT_TITLE_READ_BYTES,
      0,
    );
    return { title: extractArtifactHead(buffer.toString("utf8", 0, bytesRead)).title, missing: false };
  } catch (error) {
    return { title: "", missing: error?.code === "ENOENT" };
  } finally {
    await handle?.close().catch(() => {});
  }
}

/**
 * Every value is escaped, and a row links by relative `/session/<key>` path so it works from
 * whichever address the list was loaded at (a stored absolute URL can name a host that is gone).
 * @param {{ key: string, title: string, project: string, worktree?: string, path: string, status: string, updatedAt?: string, waiting?: number, missing?: boolean }[]} rows
 * @param {{ total?: number }} [options]
 */
export function createSessionIndexHtml(rows, { total = rows.length } = {}) {
  const style =
    "body{margin:0;background:#f7f4ef;color:#25221f;font:16px/1.5 system-ui,sans-serif}main{width:min(760px,calc(100% - 32px));margin:0 auto;padding:32px 0 48px}h1{margin:0 0 4px;font-size:26px;line-height:1.25}p{max-width:60ch;margin:0 0 20px;color:#5f574e}code{padding:1px 5px;border-radius:5px;background:#efe9e1;color:#25221f;font:14px/1.5 ui-monospace,Consolas,monospace}ul{list-style:none;margin:0;padding:0;display:grid;gap:10px}a{display:grid;gap:4px;padding:14px 16px;border:1px solid #d9d0c5;border-radius:12px;background:#fffdf9;color:inherit;text-decoration:none}a:hover{border-color:#8f8475}a:focus-visible{outline:3px solid #1f5fbf;outline-offset:2px}.title{font-weight:650;overflow-wrap:anywhere}.meta{display:flex;flex-wrap:wrap;align-items:center;gap:6px 10px;font-size:14px;color:#5f574e}.project{font-weight:600;color:#25221f;overflow-wrap:anywhere}.status{padding:1px 8px;border-radius:999px;background:#efe9e1;color:#4d463e}.status.open{background:#e3f1e7;color:#1b5e33}.status.waiting{background:#fbead0;color:#7a4300}.path{font:13px/1.5 ui-monospace,Consolas,monospace;color:#5f574e;overflow-wrap:anywhere}";
  const items = rows.map((row) => {
    const stamp = formatSavedAt(row.updatedAt || "");
    const waiting = Number(row.waiting) > 0;
    const statusClass = waiting ? "waiting" : row.status === "ended" ? "ended" : "open";
    const status = waiting ? `${Number(row.waiting)} waiting` : row.status === "ended" ? "ended" : row.status || "open";
    const project = row.worktree ? `${row.project} (${row.worktree})` : row.project;
    return [
      `<li><a href="/session/${escapeHtml(row.key)}">`,
      `<span class="title">${escapeHtml(row.title)}</span>`,
      `<span class="meta"><span class="project">${escapeHtml(project)}</span>`,
      `<span class="status ${statusClass}">${escapeHtml(status)}</span>`,
      stamp ? `<time datetime="${escapeHtml(new Date(row.updatedAt).toISOString())}">${escapeHtml(stamp)}</time>` : "",
      row.missing ? `<span>file missing</span>` : "",
      `</span><span class="path">${escapeHtml(row.path)}</span></a></li>`,
    ].join("");
  });
  const lede =
    rows.length === 0
      ? `No review pages yet. Run <code>folio-axi &lt;html-file&gt;</code> to open one.`
      : total > rows.length
        ? `The ${rows.length} most recent of ${total} review pages on this machine. Run <code>folio-axi --all</code> in a project folder to list every open page of that project.`
        : `${rows.length} review page${rows.length === 1 ? "" : "s"} on this machine, most recent first.`;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Folio</title><style>${style}</style></head><body><main><h1>Folio is running</h1><p>${lede}</p>${rows.length ? `<ul>${items.join("")}</ul>` : ""}</main></body></html>`;
}

function createDeniedHtml({ title, message, workingUrl }) {
  const safeTitle = escapeHtml(title);
  const safeMessage = escapeHtml(message);
  const safeUrl = escapeHtml(workingUrl);
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${safeTitle} - Folio</title><style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#f7f4ef;color:#25221f;font:16px/1.5 system-ui,sans-serif}.card{width:min(560px,calc(100% - 40px));padding:32px;border:1px solid #d9d0c5;border-radius:16px;background:#fffdf9;box-shadow:0 12px 40px #25221f18}h1{margin:0 0 12px;font-size:26px}p{margin:0 0 18px}.url{display:block;padding:12px 14px;border-radius:10px;background:#f0ebe4;color:#25221f;overflow-wrap:anywhere}a{color:inherit;font-weight:700}</style></head><body><main class="card"><h1>${safeTitle}</h1><p>${safeMessage}</p><p>Open this working URL:</p><a class="url" href="${safeUrl}">${safeUrl}</a></main></body></html>`;
}

async function readDesignAsset(asset) {
  try {
    return await readFile(asset.packaged, "utf8");
  } catch (error) {
    if (error && error.code !== "ENOENT") throw error;
    return readFile(asset.source, "utf8");
  }
}

// Map a legacy root-absolute `/design/<asset>` reference to the packaged design file on disk
// (falling back to the node_modules source for source runs) so an export can inline it instead
// of pointing back at this server's `/design` route.
export function resolveDesignAssetPath(refPath) {
  const match = /^\/design\/([^/?#]+)(?:[?#].*)?$/.exec(refPath);
  if (!match) return null;
  const asset = designAssetUrls[match[1]];
  if (!asset) return null;
  const packaged = fileURLToPath(asset.packaged);
  if (existsSync(packaged)) return packaged;
  const source = fileURLToPath(asset.source);
  return existsSync(source) ? source : null;
}

export function exportContentDisposition(file) {
  const filename = exportFileName(file);
  return `attachment; filename="${sanitizeDispositionFilename(filename)}"; filename*=UTF-8''${encodeRfc5987Value(filename)}`;
}

function sanitizeDispositionFilename(filename) {
  const fallback = Array.from(String(filename || ""), (char) => {
    const codePoint = char.codePointAt(0) || 0;
    if (codePoint < 0x20 || codePoint > 0x7e || char === '"' || char === "\\") return "_";
    return char;
  }).join("");
  return fallback || "artifact.export.html";
}

function encodeRfc5987Value(value) {
  return encodeURIComponent(String(value)).replace(
    /['()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

// The set of Host header hostnames this server answers to: loopback names plus
// every concrete listener and the resolved link host. Wildcard bind values and the
// explicit "*" opt-out never become hostnames. Lowercased for case-insensitive
// comparison against the incoming Host.
export function buildAllowedHostnames({ host, hosts = [], linkHost: linkHostName, allowedHosts = [] }) {
  return new Set(
    [LOOPBACK_HOST, IPV6_LOOPBACK_HOST, "localhost", host, ...hosts, linkHostName, ...allowedHosts]
      .map((value) =>
        String(value || "")
          .trim()
          .toLowerCase(),
      )
      .filter((value) => value && value !== "*" && !isWildcardHost(value)),
  );
}

// A lone "*" in FOLIO_AXI_ALLOWED_HOSTS is an explicit opt-out of the Host
// allowlist, for operators who front the server with their own auth/proxy.
export function allowsAllHosts(allowedHosts = []) {
  return allowedHosts.some((value) => String(value).trim() === "*");
}

function parseHostAuthority(value) {
  const raw = String(value).trim();
  if (!raw || /[@/\\?#\s]/.test(raw)) return null;

  let hostname;
  let port;
  let bracketed = false;
  if (raw.startsWith("[")) {
    const match = /^\[([0-9A-Fa-f:.]+)\](?::(\d+))?$/.exec(raw);
    if (!match || isIP(match[1]) !== 6) return null;
    [, hostname, port = ""] = match;
    bracketed = true;
  } else {
    const match = /^([A-Za-z0-9._-]+)(?::(\d+))?$/.exec(raw);
    if (!match) return null;
    [, hostname, port = ""] = match;
  }
  if (port && Number(port) > 65535) return null;

  hostname = hostname.toLowerCase();
  const authority = `${bracketed ? `[${hostname}]` : hostname}${port ? `:${port}` : ""}`;
  try {
    const parsed = new URL(`http://${authority}`);
    if (!parsed.origin || parsed.origin === "null") return null;
  } catch {
    return null;
  }
  return { hostname, port, authority };
}

// Extract the hostname (without port) from a Host header value, honoring
// bracketed IPv6 literals ("[::1]:4387"). Returns null for a malformed authority.
export function hostnameFromHostHeader(value) {
  return parseHostAuthority(value)?.hostname ?? null;
}

// DNS-rebinding defense: a loopback-bound server answers only to its own known
// hostnames. A rebound browser carries the attacker's domain in Host and is
// rejected. Host is mandatory in HTTP/1.1 and every browser sends it, so a
// missing or blank value is never a legitimate client - reject it rather than
// fail open.
export function isAllowedHostHeader(hostHeader, allowedHostnames) {
  if (hostHeader === undefined || hostHeader === null) return false;
  const authority = parseHostAuthority(hostHeader);
  return authority !== null && allowedHostnames.has(authority.hostname);
}

// Validate a request's effective host for DNS-rebinding protection. The Host
// header is required and must be allowlisted. When an X-Forwarded-Host is present
// - a reverse proxy in front of the loopback server - its outermost (last) value
// must ALSO be allowlisted, so a proxy works once its public hostname is added to
// FOLIO_AXI_ALLOWED_HOSTS. This is an AND check: a client-spoofed forwarded host
// can only narrow access (Host is still checked), never widen it into a bypass. A
// blank forwarded host is treated as absent, matching how proxies omit it.
/**
 * @param {{ host?: string|undefined|null, forwardedHost?: string|undefined|null }} headers
 * @param {Set<string>} allowedHostnames
 */
export function isAllowedRequestHost({ host, forwardedHost }, allowedHostnames) {
  if (!isAllowedHostHeader(host, allowedHostnames)) return false;
  const forwarded = forwardedHost === undefined || forwardedHost === null ? "" : String(forwardedHost).trim();
  if (forwarded === "") return true;
  return isAllowedHostHeader(forwarded.split(",").pop(), allowedHostnames);
}

const DEFAULT_ENDED_SESSION_RETENTION_DAYS = 7;

function endedSessionRetentionMs(env = process.env) {
  const days = Number(env.FOLIO_AXI_ENDED_RETENTION_DAYS);
  const value = Number.isFinite(days) && days > 0 ? days : DEFAULT_ENDED_SESSION_RETENTION_DAYS;
  return value * 24 * 60 * 60 * 1000;
}

const DEFAULT_STALE_OPEN_DAYS = 14;

// Folio: how long an open page may sit untouched, with nothing waiting and nobody there, before
// the server ends it (FOLIO_AXI_STALE_OPEN_DAYS). Parsed like the other limits: unset falls back
// to the default, only `0`/`off` disables it, and a non-positive or unparseable value falls back.
export function resolveStaleOpenMs(env = process.env) {
  const raw = String(env.FOLIO_AXI_STALE_OPEN_DAYS ?? "").trim();
  if (raw === "") return DEFAULT_STALE_OPEN_DAYS * 24 * 60 * 60 * 1000;
  if (raw === "0" || raw.toLowerCase() === "off") return null;
  const days = Number(raw);
  return (Number.isFinite(days) && days > 0 ? days : DEFAULT_STALE_OPEN_DAYS) * 24 * 60 * 60 * 1000;
}

function hasPresentOriginOrReferer(req) {
  return Boolean(req.get("origin") || req.get("referer"));
}

// Guard state-changing, outward-facing routes (publishing to a third-party host) against CSRF: a
// browser attaches an Origin/Referer that must match this server's own origin. The global
// mutating-route middleware reuses this helper so forwarded Host/Proto stay in lockstep; that
// middleware is lenient (absent headers pass) while per-route callers still reject header-less
// requests.
function isSameOriginRequest(req, allowedHostnames, allowAnyHostname = false) {
  const host = parseHostAuthority(req.headers.host);
  if (!host) return false;

  let protocol = req.protocol || "http";
  let authority = host;
  const forwardedHost = String(req.headers["x-forwarded-host"] || "")
    .split(",")
    .pop()
    .trim();
  if (forwardedHost) {
    const forwardedAuthority = parseHostAuthority(forwardedHost);
    if (
      !forwardedAuthority ||
      (!allowAnyHostname &&
        (!allowedHostnames.has(host.hostname) || !allowedHostnames.has(forwardedAuthority.hostname)))
    )
      return false;
    protocol = String(req.headers["x-forwarded-proto"] || protocol)
      .split(",")
      .pop()
      .trim()
      .toLowerCase();
    if (protocol !== "http" && protocol !== "https") return false;
    authority = forwardedAuthority;
  }
  const expectedOrigin = normalizeOrigin(`${protocol}://${authority.authority}`);
  if (!expectedOrigin) return false;
  const origin = req.headers.origin;
  if (origin) {
    return normalizeOrigin(origin) === expectedOrigin;
  }
  const referer = req.headers.referer;
  return Boolean(referer) && normalizeOrigin(referer) === expectedOrigin;
}

function normalizeOrigin(value) {
  try {
    return new URL(value).origin;
  } catch {
    return "";
  }
}

function optionalBodyString(value) {
  const trimmed = String(value ?? "").trim();
  return trimmed || undefined;
}

/**
 * The media type to serve an artifact asset with when it may skip the sandbox, else "".
 * @param {string} file
 */
function passiveMediaType(file) {
  return PASSIVE_MEDIA_TYPES.get(path.extname(file).toLowerCase()) || "";
}

/** @param {string} file */
async function isRegularFile(file) {
  return stat(file).then(
    (info) => info.isFile(),
    () => false,
  );
}

// Confines an asset request lexically first, then - like export-bundle.js's guardedRead -
// resolves the real (symlink-followed) path and refuses anything that escapes the session's
// artifact tree (the HTML file's directory), so a symlink placed beside the artifact can't
// make this route serve an outside file (e.g. ~/.ssh/id_rsa).
export async function resolveArtifactAsset(root, assetPath) {
  const file = path.resolve(root, assetPath);
  const relative = path.relative(root, file);
  if (relative.startsWith("..") || path.isAbsolute(relative)) {
    return null;
  }
  let real;
  try {
    real = await realpath(file);
  } catch (error) {
    // Nonexistent path (e.g. an asset that hasn't been built yet): nothing to read, so the
    // lexical confinement above is enough - the caller's existsSync/sendFile handles the 404.
    // Every other realpath failure fails closed, like guardedRead.
    if (error?.code === "ENOENT" || error?.code === "ENOTDIR") {
      return file;
    }
    throw error;
  }
  let realRoot;
  try {
    realRoot = await realpath(root);
  } catch {
    realRoot = path.resolve(root);
  }
  const relativeReal = path.relative(realRoot, real);
  if (relativeReal === ".." || relativeReal.startsWith(`..${path.sep}`) || path.isAbsolute(relativeReal)) {
    return null;
  }
  // Hand back the resolved path, not the requested one: a real path contains no symlinks, so
  // sendFile re-opening it cannot be redirected by a link swapped in after this check.
  return real;
}

/**
 * @param {(key: string) => number} reloadDebounceMs
 */
async function watchSession(session, watchers, events, logEvent, reloadDebounceMs = () => RELOAD_DEBOUNCE_MS) {
  if (watchers.has(session.key)) {
    return;
  }
  const target = await resolveWatchTarget(session);
  if (watchers.has(session.key)) {
    return;
  }
  logEvent?.(`watch session=${session.key} scope=${target.scope} path=${target.path}`);
  const watcher = chokidar.watch(target.path, target.options);
  let timer = null;
  watcher.on("all", (event, file) => {
    logEvent?.(`watch event=${event} session=${session.key} file=${file ?? ""}`);
    clearTimeout(timer);
    timer = setTimeout(() => {
      stat(session.file).then(
        (stats) => events.emit("reload", session.key, stats.mtime.toISOString()),
        () => events.emit("reload", session.key, ""),
      );
    }, reloadDebounceMs(session.key));
  });
  watcher.on("error", (error) => {
    const message = error instanceof Error ? error.message : String(error);
    logEvent?.(`watch error session=${session.key} message=${message}`);
  });
  watchers.set(session.key, watcher);
}

// Watching the artifact's parent directory recursively can stall the event loop when the
// artifact lives in a large tree (e.g. ~/Downloads). Default to watching only the artifact
// itself; an artifact opts back into directory-wide live reload via either a
// `data-lavish-live-reload-root` attribute on its root element or
// `<meta name="lavish-live-reload" content="root">`.
export async function resolveWatchTarget(session) {
  const baseOptions = {
    ignoreInitial: true,
    awaitWriteFinish: { stabilityThreshold: 100, pollInterval: 50 },
  };
  try {
    const html = await readFile(session.file, "utf8");
    if (hasLiveReloadRootOptIn(html)) {
      return {
        path: path.dirname(session.file),
        scope: "directory",
        options: {
          ...baseOptions,
          ignored: /(^|[/\\])(\.git|node_modules|dist|build|\.folio-axi)([/\\]|$)/,
        },
      };
    }
  } catch {
    // Fall through to file-only watching when the artifact can't be read.
  }
  return { path: session.file, scope: "file", options: baseOptions };
}

export function hasLiveReloadRootOptIn(html) {
  if (typeof html !== "string") return false;
  const searchableHtml = html.replace(/<!--[\s\S]*?-->/g, "");
  if (/<html\b[^>]*\sdata-lavish-live-reload-root(?:[\s=>/]|$)[^>]*>/i.test(searchableHtml)) return true;
  return /<meta\b(?=[^>]*name=["']lavish-live-reload["'])(?=[^>]*content=["']root["'])[^>]*>/i.test(searchableHtml);
}

function releasePollListener(holder, activePolls, deliveredFeedback, events) {
  if (activePolls.get(holder.key) !== holder) return;
  const previousPresence = computePresence(holder.key, activePolls, deliveredFeedback);
  activePolls.delete(holder.key);
  const nextPresence = computePresence(holder.key, activePolls, deliveredFeedback);
  if (nextPresence !== previousPresence) events.emit("agent-presence", holder.key, nextPresence);
}

function listenerLabel(holder) {
  return holder.owner || AGENT_LISTENER_LABEL;
}

function endNotFound() {
  return {
    status: "missing",
    code: "NOT_FOUND",
    error: "No Folio session for this file: it was never opened, or its ended record was pruned",
  };
}

// Folio A1: the events after which a wake hook's wait looks at its pages again: feedback queued, a
// page ended, a batch acked (feedback queued behind it is free now), a poll started or stopped,
// feedback handed out (the session is busy now), a page moved to another agent session.
const AGENT_WAIT_EVENTS = ["feedback", "ended", "delivery-acked", "agent-presence", "handed-out", "owner-changed"];

// Folio A1: how long a wake hook's pages stay listened to after its wait answered "feedback" or
// "timeout": the hook takes that feedback or waits again within moments, and the page must not show
// nobody listening in between. Short, so a hook that died instead is not shown as a listener for long.
export const AGENT_WAIT_HANDOFF_MS = 2000;

// Folio A1: a batch handed out and not acked this long after its last hand-out is stranded: its
// taker died or lost its ack, since every taker acks right after writing it out. The wake hook may
// then hand it over, marked redelivered, but only MAX_WAKE_HANDOUTS times in all, so a batch that
// is never acked cannot keep waking the session. A batch whose response was never written (`unsent`)
// is stranded at once.
export const AGENT_WAIT_STRANDED_MS = 30_000;
export const MAX_WAKE_HANDOUTS = 2;

// Folio A1: Claude Code starts the wake hook and the synchronous Stop hook together. Feedback that
// is already waiting then belongs to Stop, which hands it over before the session goes idle, so a
// wait reports nothing until this long after its hook started.
export const AGENT_WAIT_STOP_GRACE_MS = 3000;

// How far apart two hooks of one Stop event can start. A wait that close to what that Stop hook did
// (handing a batch over, or blocking) belongs to the turn it kept running. Keep it well under the
// time an agent takes to answer and stop again (1.8 s measured), or the next Stop's wait is refused.
const AGENT_WAIT_SIBLING_MS = 1000;

/** When `session`'s unacked batch is stranded (ms since epoch); 0 for one never sent; null when never. */
function strandedAt(session, strandedMs) {
  const unacked = session?.unacked_delivery;
  if (!unacked || typeof unacked !== "object") return null;
  if (unacked.unsent === true) return 0;
  if ((Number(unacked.wake_handouts) || 0) >= MAX_WAKE_HANDOUTS) return null;
  const handedAt = Date.parse(unacked.handed_at || unacked.at || "");
  return Number.isFinite(handedAt) ? handedAt + strandedMs : 0;
}

// Folio A1: a wait's start or a release time as the hook sent it, never later than now. Both set
// the session's floor, so one value from the future would keep every later wait of it out.
function agentWaitTime(value) {
  const now = Date.now();
  const time = Number(value);
  return Number.isFinite(time) && time > 0 ? Math.min(time, now) : now;
}

function freshPromptCount(session) {
  return Array.isArray(session?.prompts) ? session.prompts.length : 0;
}

function freshFailureCount(session) {
  return Array.isArray(session?.artifact_failures) ? session.artifact_failures.length : 0;
}

/**
 * Folio A1: the waits of Claude Code's wake hooks (`/api/agent-wait`). Each agent session has at
 * most one; a wait started later replaces an earlier one, and `floors` keeps a replaced or
 * released wait from registering again. A wait only reports pages: an owned page with fresh
 * feedback, no poll holding it and no batch out with another taker, or one whose batch out is
 * stranded (`strandedAt`), reported with `stranded: true`. Nothing is reported until `stopGraceMs`
 * after the hook started (`started_at`), so the Stop hook keeps what was waiting at the turn's end.
 * Taking stays with `/api/poll`.
 * `listened` holds the pages a waiting hook would wake its session for (open, owned, no batch out),
 * which the review page shows as listening; `onListenedChanged` names the pages that changed.
 * @param {{ store: SessionStore, events: EventEmitter, activePolls: Map<string, any>, strandedMs?: number, stopGraceMs?: number, onConnectionsChanged: () => void, onListenedChanged?: (keys: string[]) => void }} options
 */
function createAgentWaits({
  store,
  events,
  activePolls,
  strandedMs = AGENT_WAIT_STRANDED_MS,
  stopGraceMs = AGENT_WAIT_STOP_GRACE_MS,
  onConnectionsChanged,
  onListenedChanged = () => {},
}) {
  const siblingMs = Math.min(AGENT_WAIT_SIBLING_MS, stopGraceMs);
  /** @type {Map<string, { startedAt: number, finish: (body: any) => void }>} */
  const waits = new Map();
  /** @type {Map<string, number>} */
  const floors = new Map();
  /** Page key -> the agent session whose wake hook listens on it. @type {Map<string, string>} */
  const listened = new Map();
  /** Per agent session, the timer that ends a hand-off (`AGENT_WAIT_HANDOFF_MS`). @type {Map<string, NodeJS.Timeout>} */
  const handOffs = new Map();

  function setListened(/** @type {string} */ sessionId, /** @type {string[]} */ keys) {
    /** @type {string[]} */
    const changed = [];
    for (const [key, owner] of listened) {
      if (owner === sessionId && !keys.includes(key)) {
        listened.delete(key);
        changed.push(key);
      }
    }
    for (const key of keys) {
      if (listened.get(key) === sessionId) continue;
      listened.set(key, sessionId);
      changed.push(key);
    }
    if (changed.length > 0) onListenedChanged(changed);
  }

  function cancelHandOff(/** @type {string} */ sessionId) {
    const timer = handOffs.get(sessionId);
    if (!timer) return;
    clearTimeout(timer);
    handOffs.delete(sessionId);
  }

  /** The session's wait ended: its pages stop being listened to, now or after a hand-off. */
  function stopListening(/** @type {string} */ sessionId, /** @type {boolean} */ handOff) {
    cancelHandOff(sessionId);
    if (!handOff) {
      setListened(sessionId, []);
      return;
    }
    const timer = setTimeout(() => {
      handOffs.delete(sessionId);
      if (!waits.has(sessionId)) setListened(sessionId, []);
    }, AGENT_WAIT_HANDOFF_MS);
    timer.unref?.();
    handOffs.set(sessionId, timer);
  }

  // The hand-off of a page ends when the hook's take reaches it: from then on the take's poll, and
  // what it delivers, say who is there.
  events.on("agent-presence", (/** @type {string} */ key) => {
    const owner = listened.get(key);
    if (owner === undefined || waits.has(owner) || !activePolls.has(key)) return;
    listened.delete(key);
    onListenedChanged([key]);
  });

  // A page another agent session opened or took over is not the old owner's to wake for: it stops
  // counting at once, even during a hand-off, and the waits look again (the new owner's adds it).
  events.on("owner-changed", (/** @type {string} */ key, /** @type {string} */ owner) => {
    const listener = listened.get(key);
    if (listener === undefined || listener === owner) return;
    listened.delete(key);
    onListenedChanged([key]);
  });

  /**
   * @param {{ req: import("express").Request, res: import("express").Response, sessionId: string, startedAt: number, timeoutMs: number | null, promptsOnly: boolean }} options
   */
  function wait({ res, sessionId, startedAt, timeoutMs, promptsOnly }) {
    const current = waits.get(sessionId);
    if (startedAt < (floors.get(sessionId) || 0) || (current && current.startedAt > startedAt)) {
      res.json({ status: "superseded" });
      return;
    }
    floors.set(sessionId, startedAt);
    let finished = false;
    let evaluating = false;
    let again = false;
    /** @type {NodeJS.Timeout | null} */
    let timer = null;
    /** Looks again when a batch out becomes stranded or the Stop grace ends. @type {NodeJS.Timeout | null} */
    let lookTimer = null;
    const cleanup = (handOff = false) => {
      if (timer) clearTimeout(timer);
      if (lookTimer) clearTimeout(lookTimer);
      for (const name of AGENT_WAIT_EVENTS) events.off(name, onChange);
      res.off("close", onClose);
      if (waits.get(sessionId) === holder) {
        waits.delete(sessionId);
        onConnectionsChanged();
        stopListening(sessionId, handOff);
      }
    };
    const finish = (/** @type {any} */ body) => {
      if (finished) return;
      finished = true;
      // The hook takes this feedback, or waits again, at once: hand its pages over to that.
      cleanup(body?.status === "feedback" || body?.status === "timeout");
      if (!res.writableEnded && !res.destroyed) res.json(body);
    };
    const holder = { startedAt, finish };
    const evaluate = async () => {
      if (finished) return;
      if (evaluating) {
        again = true;
        return;
      }
      evaluating = true;
      try {
        do {
          again = false;
          const owned = (await store.listSessions()).filter((session) => session?.owner_session_id === sessionId);
          if (finished) return;
          // Feedback went to the session after this hook started, or with the Stop hook it started
          // beside: the session is running a turn that no prompt started, so UserPromptSubmit never
          // released this wait. It ends; the turn's own Stop hook delivers what comes meanwhile, and
          // the wait that Stop starts covers the pages again.
          const busySince = startedAt - siblingMs;
          if (owned.some((session) => Date.parse(session.last_handout_at || "") > busySince)) {
            finish({ status: "busy" });
            return;
          }
          // The pages this wait would wake its session for are the ones it listens on.
          if (waits.get(sessionId) === holder) {
            setListened(
              sessionId,
              owned.filter((session) => session.status !== "ended" && !session.unacked_delivery).map((s) => s.key),
            );
          }
          const fresh = (session) => freshPromptCount(session) > 0 || (!promptsOnly && freshFailureCount(session) > 0);
          // A batch out with another taker that may still go to the session: stranded, or to be.
          const strandable = (session) => {
            const unacked = session.unacked_delivery;
            if (!unacked || strandedAt(session, strandedMs) === null) return false;
            const prompts = Array.isArray(unacked.prompts) ? unacked.prompts.length : 0;
            const failures = Array.isArray(unacked.artifact_failures) ? unacked.artifact_failures.length : 0;
            return prompts > 0 || (!promptsOnly && failures > 0);
          };
          // A page the user ended with feedback still waiting counts: that is Send & End's last batch.
          if (!owned.some((session) => session.status !== "ended" || fresh(session) || strandable(session))) {
            finish({ status: "idle" });
            return;
          }
          const now = Date.now();
          let nextLook = Infinity;
          const pages = [];
          for (const session of owned) {
            if (activePolls.has(session.key)) continue;
            const unacked = session.unacked_delivery;
            if (!unacked) {
              if (fresh(session)) {
                pages.push({
                  key: session.key,
                  file: session.file,
                  prompts: freshPromptCount(session),
                  failures: freshFailureCount(session),
                });
              }
              continue;
            }
            if (!strandable(session)) continue;
            const at = /** @type {number} */ (strandedAt(session, strandedMs));
            if (at > now) {
              nextLook = Math.min(nextLook, at);
              continue;
            }
            pages.push({
              key: session.key,
              file: session.file,
              prompts: Array.isArray(unacked.prompts) ? unacked.prompts.length : 0,
              failures: Array.isArray(unacked.artifact_failures) ? unacked.artifact_failures.length : 0,
              stranded: true,
            });
          }
          const graceUntil = startedAt + stopGraceMs;
          if (pages.length > 0 && Date.now() >= graceUntil) {
            finish({ status: "feedback", pages });
            return;
          }
          // Inside the Stop grace, look again when it is over.
          if (pages.length > 0) nextLook = Math.min(nextLook, graceUntil);
          if (lookTimer) clearTimeout(lookTimer);
          lookTimer = null;
          if (Number.isFinite(nextLook)) {
            lookTimer = setTimeout(onChange, Math.max(0, nextLook - Date.now()) + 20);
            lookTimer.unref?.();
          }
        } while (again && !finished);
      } catch {
        // A failed read leaves the wait as it is: the next event or the timeout looks again.
      } finally {
        evaluating = false;
      }
    };
    const onChange = () => void evaluate();
    // The connection dropped: the hook process is gone, and so is the listener.
    const onClose = () => {
      if (finished) return;
      finished = true;
      cleanup();
    };
    // The new wait is installed before the old one ends, so its pages never show a gap.
    cancelHandOff(sessionId);
    waits.set(sessionId, holder);
    current?.finish({ status: "superseded" });
    onConnectionsChanged();
    for (const name of AGENT_WAIT_EVENTS) events.on(name, onChange);
    res.on("close", onClose);
    if (timeoutMs !== null) timer = setTimeout(() => finish({ status: "timeout" }), timeoutMs);
    void evaluate();
  }

  return {
    get size() {
      return waits.size;
    },
    get listened() {
      return listened;
    },
    wait,
    /**
     * Ends the session's wait if it started no later than `before`, and refuses such waits after.
     * A `busy` release comes from a Stop hook that blocked, so the turn goes on: the wait Claude
     * Code started beside that Stop may register a moment later, so the refusal reaches `siblingMs`
     * further, as a hand-out does.
     */
    release(/** @type {string} */ sessionId, /** @type {number} */ before, /** @type {string} */ status) {
      const until = status === "busy" ? before + siblingMs : before;
      floors.set(sessionId, Math.max(floors.get(sessionId) || 0, until + 1));
      const current = waits.get(sessionId);
      if (!current) {
        // A hook that answered moments ago is not coming back to this session now.
        stopListening(sessionId, false);
        return false;
      }
      if (current.startedAt > until) return false;
      current.finish({ status });
      return true;
    },
  };
}

function listenerConflict(holder, code) {
  return {
    status: "error",
    code,
    error:
      code === "LISTENER_ACTIVE" ? "Folio already has an active poll listener" : "Folio poll listener was replaced",
    holder: { label: listenerLabel(holder), age_ms: Math.max(0, Date.now() - holder.startedAt) },
    ...(code === "LISTENER_REPLACED" && holder.sameSession ? { same_session: true } : {}),
  };
}

function markFeedbackDelivered(key, activePolls, deliveredFeedback, events) {
  const previousPresence = computePresence(key, activePolls, deliveredFeedback);
  deliveredFeedback.add(key);
  const nextPresence = computePresence(key, activePolls, deliveredFeedback);
  if (nextPresence !== previousPresence) {
    events.emit("agent-presence", key, nextPresence);
  }
}

function clearFeedbackDelivery(key, activePolls, deliveredFeedback, events) {
  const previousPresence = computePresence(key, activePolls, deliveredFeedback);
  deliveredFeedback.delete(key);
  const nextPresence = computePresence(key, activePolls, deliveredFeedback);
  if (nextPresence !== previousPresence) {
    events.emit("agent-presence", key, nextPresence);
  }
}

/** No page is listened to by a wake hook. */
const NO_WAKE_LISTENERS = new Map();

/**
 * `wakeListened`: pages whose owning agent session has Folio's wake hook waiting (Folio A1). They
 * count as listening, because what the user sends wakes that session.
 * @param {{ has: (key: string) => boolean }} [wakeListened]
 */
export function computePresence(key, activePolls, deliveredFeedback, wakeListened = NO_WAKE_LISTENERS) {
  if (deliveredFeedback.has(key)) return "working";
  return activePolls.has(key) || wakeListened.has(key) ? "listening" : "waiting";
}

function presenceSignature(key, activePolls, deliveredFeedback) {
  return `${computePresence(key, activePolls, deliveredFeedback)}:${presenceMode(key, activePolls, deliveredFeedback)}`;
}

/** @param {{ has: (key: string) => boolean }} [wakeListened] */
export function presenceMode(key, activePolls, deliveredFeedback, wakeListened = NO_WAKE_LISTENERS) {
  if (deliveredFeedback.has(key)) return "agent-busy";
  const holder = activePolls.get(key);
  // A waiting wake hook is the owning agent session's own listener.
  if (!holder) return wakeListened.has(key) ? "agent-listener" : "waiting-on-captain";
  // --owner is used by a supervisor process listening on behalf of a worker. A bare poll is the
  // agent's own waiting round; an identified holder must not make the composer invite captain
  // input while the owning worker is busy elsewhere.
  return holder.owner ? "external-listener" : "agent-listener";
}

function presenceEventData(key, state, activePolls, deliveredFeedback, wakeListened = NO_WAKE_LISTENERS) {
  const mode = presenceMode(key, activePolls, deliveredFeedback, wakeListened);
  return mode === "waiting-on-captain" ? { state } : { state, mode };
}

function chromeIcon(paths, size = 16, strokeWidth = 1.7) {
  return `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="${strokeWidth}" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg>`;
}

const chromeIcons = {
  more: chromeIcon(
    '<circle cx="12" cy="5" r="1.4"/><circle cx="12" cy="12" r="1.4"/><circle cx="12" cy="19" r="1.4"/>',
  ),
  file: chromeIcon(
    '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/>',
    13,
  ),
  copy: chromeIcon(
    '<rect x="9" y="9" width="13" height="13" rx="2" ry="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>',
    12,
  ),
  check: chromeIcon('<polyline points="20 6 9 17 4 12"/>', 12),
  refresh: chromeIcon(
    '<path d="M3 12a9 9 0 0 1 15-6.7L21 8"/><path d="M21 3v5h-5"/><path d="M21 12a9 9 0 0 1-15 6.7L3 16"/><path d="M3 21v-5h5"/>',
    15,
  ),
  camera: chromeIcon(
    '<path d="M14.5 4h-5L7 7H4a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-3z"/><circle cx="12" cy="13" r="3"/>',
    15,
  ),
  download: chromeIcon(
    '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/>',
    15,
  ),
  languages: chromeIcon(
    '<path d="m5 8 6 6"/><path d="m4 14 6-6 2-3"/><path d="M2 5h12"/><path d="M7 2h1"/><path d="m22 22-5-10-5 10"/><path d="M14 18h6"/>',
  ),
  globe: chromeIcon(
    '<circle cx="12" cy="12" r="9"/><path d="M3 12h18"/><path d="M12 3a14.5 14.5 0 0 1 0 18a14.5 14.5 0 0 1 0-18z"/>',
    15,
  ),
  exit: chromeIcon(
    '<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><polyline points="16 17 21 12 16 7"/><line x1="21" y1="12" x2="9" y2="12"/>',
    15,
  ),
  warning: chromeIcon(
    '<path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/>',
    16,
  ),
  reveal: chromeIcon('<path d="M1 12s4-7 11-7 11 7 11 7-4 7-11 7-11-7-11-7z"/><circle cx="12" cy="12" r="3"/>', 13),
  dismiss: chromeIcon('<line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>', 13),
  // The desktop conversation-panel toggle: a window with its right-hand column marked off.
  sidebar: chromeIcon('<rect x="3" y="4" width="18" height="16" rx="2"/><line x1="15" y1="4" x2="15" y2="20"/>'),
  // The mobile conversation sheet's only chevron: CSS rotates it when the sheet is open.
  chevronUp: chromeIcon('<polyline points="6 15 12 9 18 15"/>', 18, 2),
};

// Display the path with the home directory shortened to "~", split so the directory part can
// ellipsize in the menu while the file name itself always stays visible.
export function displayPathParts(file, home = homedir()) {
  const normalizedFile = file.replaceAll("\\", "/");
  const normalizedHome = home.replaceAll("\\", "/");
  const display =
    normalizedHome && normalizedFile.startsWith(`${normalizedHome}/`)
      ? `~/${normalizedFile.slice(normalizedHome.length + 1)}`
      : normalizedFile;
  const tailStart = display.lastIndexOf("/") + 1;
  return { head: display.slice(0, tailStart), tail: display.slice(tailStart) };
}

export function shouldEnableLayoutGate(query = {}) {
  const noGate = query["no-gate"] ?? query.noGate ?? query.no_gate;
  if (isTruthyFlag(noGate)) return false;

  const gate = query.gate ?? query.layoutGate ?? query.layout_gate;
  if (isFalseyFlag(gate)) return false;

  return true;
}

function shouldDisableLayoutGateOpen(body = {}) {
  const noGate = body["no-gate"] ?? body.noGate ?? body.no_gate;
  if (isTruthyFlag(noGate)) return true;

  const gate = body.gate ?? body.layoutGate ?? body.layout_gate;
  return isFalseyFlag(gate);
}

function appendNoGateParam(url) {
  const parsed = new URL(url);
  parsed.searchParams.set("no-gate", "1");
  return parsed.toString();
}

function isTruthyFlag(value) {
  const normalized = normalizeFlagValue(value);
  return normalized === "1" || normalized === "true" || normalized === "yes" || normalized === "on";
}

function isFalseyFlag(value) {
  const normalized = normalizeFlagValue(value);
  return normalized === "0" || normalized === "false" || normalized === "no" || normalized === "off";
}

function normalizeFlagValue(value) {
  if (Array.isArray(value)) return normalizeFlagValue(value[0]);
  return value === undefined || value === null ? "" : String(value).trim().toLowerCase();
}

const LAVISH_DEFAULT_FAVICON =
  "<link rel=\"icon\" href=\"data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 100 100'><text y='.9em' font-size='90'>\u{1F48E}</text></svg>\">";

function readTagAttr(tag, name) {
  // Tokenize real attributes rather than searching for the bare name anywhere in
  // the tag: a `\b`-anchored name matches attribute-name suffixes (e.g. `href`
  // inside `data-href`) and names that appear inside another attribute's quoted
  // value (e.g. `href=` inside a `title="... href=x"`), both of which would make
  // us adopt the wrong href. Walking whole `name="value"` pairs consumes each
  // value as one unit, so only genuine attribute names are matched.
  const attrRe = /([a-z][\w:-]*)\s*=\s*("([^"]*)"|'([^']*)'|([^\s>]+))/gi;
  const target = name.toLowerCase();
  let match;
  while ((match = attrRe.exec(tag)) !== null) {
    if (match[1].toLowerCase() === target) {
      return (match[3] ?? match[4] ?? match[5] ?? "").trim();
    }
  }
  return "";
}

// Pull a tab favicon + title out of the artifact's own <head>. Folio renders the
// artifact in a sandboxed iframe, so the artifact's own <link rel="icon"> and
// <title> never reach the browser tab; surfacing them here makes a wall of Folio
// tabs identifiable. Falls back to the Folio default favicon. Only data: and
// absolute (http/https/protocol-relative) icon hrefs are adopted verbatim;
// artifact-relative hrefs would not resolve against the chrome page, so they fall
// back to the default.
export function extractArtifactHead(html) {
  const head = String(html || "").slice(0, 10000);
  let faviconTag = LAVISH_DEFAULT_FAVICON;
  const linkTags = head.match(/<link\b(?:"[^"]*"|'[^']*'|[^"'>])*>/gi) || [];
  const iconTag = linkTags.find((tag) => /(^|\s)icon(\s|$)/i.test(readTagAttr(tag, "rel")));
  const iconHref = iconTag ? readTagAttr(iconTag, "href") : "";
  if (iconHref && /^(data:|https?:|\/\/)/i.test(iconHref)) {
    const safeHref = iconHref.replace(/&/g, "&amp;").replace(/"/g, "&quot;");
    faviconTag = `<link rel="icon" href="${safeHref}">`;
  }
  let title = "";
  // A comment may mention <title> (templates do), and script/style text is raw, so a "<!--" there is
  // no comment. Skip complete comments and whole script/style elements; the first <title> left wins.
  const titleScan = /<!--[\s\S]*?-->|<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>|<title[^>]*>([\s\S]*?)<\/title>/gi;
  const titleMatch = [...head.matchAll(titleScan)].find((match) => match[2] !== undefined);
  if (titleMatch) title = titleMatch[2].replace(/\s+/g, " ").trim();
  return { faviconTag, title };
}

// The chrome page ships with the layout-gate overlay already covering the artifact area. Install
// its bounded escape and manual bypass inline before `chrome-client.js`, so they still work if the
// shared server shuts down between serving the page and serving that script. This block also arms
// the boot-failure card before the external script tag, surviving a request that hangs instead of
// erroring; `chrome-client.js` cancels that boot timer once it has run to completion and reuses the
// gate escape for every later overlay state.
export const CHROME_BOOT_FAILSAFE_MS = 15000;
export const CHROME_LAYOUT_GATE_MAX_HOLD_MS = 12000;
// The failsafe's button is the only control on a page whose client script is dead, so its own
// probe is bounded too: a port that accepts and never answers must not disable it for good.
const CHROME_BOOT_FAILSAFE_PROBE_TIMEOUT_MS = 4000;
const CHROME_LOCALIZER_JS = createChromeLocalizerJs();
const CHROME_BOOT_FAILSAFE_JS = `(function(){
var t=setTimeout(fail,${CHROME_BOOT_FAILSAFE_MS});
var o=document.getElementById("layoutGateOverlay"),h,c,a,b,gt=0,manual=false,ended=false;
try{ended=JSON.parse(document.getElementById("lavish-session").textContent).initialEnded===true;}catch(e){}
function cancelGate(){if(gt)clearTimeout(gt);gt=0;}
function reveal(){cancelGate();if(o)o.hidden=true;if(document.body)document.body.classList.remove("layout-gate-active");}
function manualReveal(){if(ended)return false;manual=true;reveal();return true;}
function armGate(ms,onTimeout){cancelGate();if(!ended)gt=setTimeout(function(){if(ended)return;if(onTimeout)onTimeout();else reveal();},ms);}
function showBypass(){b=document.getElementById("layoutGateBypass");if(b){b.hidden=false;b.onclick=manualReveal;}}
window.__lavishLayoutGateEscape={arm:armGate,cancel:cancelGate,reveal:reveal,manualReveal:manualReveal,showBypass:showBypass,end:function(){ended=true;cancelGate();},isEnded:function(){return ended;},isManuallyBypassed:function(){return manual;}};
a=document.getElementById("layoutGateAction");
if(ended){reveal();b=document.getElementById("endedOverlay");if(b)b.hidden=false;}
if(a&&!ended)a.onclick=manualReveal;
if(o&&!o.hidden&&!ended)armGate(${CHROME_LAYOUT_GATE_MAX_HOLD_MS});
window.__lavishCancelChromeBootFailsafe=function(){clearTimeout(t);};
window.__lavishChromeBootFailed=function(){clearTimeout(t);fail();};
function fail(){
if(window.__lavishChromeReady||ended)return;
h=document.getElementById("layoutGateTitle");
c=document.getElementById("layoutGateCopy");
a=document.getElementById("layoutGateAction");
if(h)h.textContent="Folio could not finish loading.";
if(c)c.textContent="The Folio editor script did not load. The server usually restarted while this page was opening. Check and reload to reconnect.";
if(a){a.textContent="Check and reload";a.disabled=false;a.onclick=check;}
showBypass();
if(o)o.hidden=false;
if(document.body)document.body.classList.add("layout-gate-active");
armGate(${CHROME_LAYOUT_GATE_MAX_HOLD_MS});
}
function check(){
if(a)a.disabled=true;
var ctl=new AbortController();
var pt=setTimeout(function(){ctl.abort();},${CHROME_BOOT_FAILSAFE_PROBE_TIMEOUT_MS});
fetch("/health",{cache:"no-store",signal:ctl.signal}).then(function(r){return r&&r.ok?"running":"not-running";},function(){return ctl.signal.aborted?"no-answer":"not-running";}).then(function(outcome){
clearTimeout(pt);
if(outcome==="running"){location.reload();return;}
if(a)a.disabled=false;
if(c)c.textContent=outcome==="no-answer"?"Folio did not answer the check, so this page cannot tell whether it is running. Try again in a moment.":"Folio is still not running. Start it again with your agent, then use Check and reload.";
});
}
})();`;

// Folio: the tab reads "<page title> · <project> · Folio" so tabs from different projects differ.
export function chromeTitle(title, project) {
  const suffix = project?.name ? `${project.name} · Folio` : "Folio";
  return title ? `${title} · ${suffix}` : suffix;
}

// Folio: the page-info strip under the top bar. Every value is read from disk (project-info.js);
// the project chip shows or hides it.
function pageInfoStrip(project, info) {
  const item = (label, value, extra = "") =>
    `<div class="info-item"><dt>${label}</dt><dd class="info-value"${extra}>${value}</dd></div>`;
  const saved = info.saved_at
    ? `<time id="pageSavedAt" datetime="${escapeHtml(info.saved_at)}" data-saved-at="${escapeHtml(info.saved_at)}">${escapeHtml(formatSavedAt(info.saved_at))}</time>`
    : `<time id="pageSavedAt"></time>`;
  return [
    `<div class="page-info" id="pageInfo" role="region" aria-label="Page info" tabindex="0"><dl>`,
    project.path ? item("Project", escapeHtml(project.path), ` title="${escapeHtml(project.path)}"`) : "",
    info.branch ? item("Branch", escapeHtml(info.branch)) : "",
    item("Page", escapeHtml(info.page), ` title="${escapeHtml(info.page)}"`),
    info.machine ? item("Machine", escapeHtml(info.machine)) : "",
    item("Last saved", saved),
    `</dl></div>`,
  ].join("");
}

// "2026-11-20 10:32" in this machine's time; the chrome rewrites it the same way after a save.
function formatSavedAt(iso) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const pad = (n) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

// Folio: the Publish dialog's statements about who receives the page, for ht-ml.app and for a share
// server the owner configured. Vietnamese for both is in src/chrome-i18n.js.
function shareDialogCopy({ selfHosted, address, blocked = false }) {
  if (!selfHosted) {
    return {
      kicker:
        'Publish to <a class="share-link" href="https://ht-ml.app" target="_blank" rel="noopener noreferrer">ht-ml.app</a>',
      host: "ht-ml.app is a separate, third-party hosting service, not part of Folio. Publishing sends this artifact to its servers.",
      upload:
        "This uploads this artifact to ht-ml.app with local assets inlined. Without a password, the page is PUBLIC and anyone with the link can open it. With a password, the page is PRIVATE and viewers must supply the password to view.",
      updateKey:
        "Keep the update key private. ht-ml.app returns it once and it is the only way to update this page later; the service has no delete. Republish this page&#39;s HTML with",
    };
  }
  const updateKey =
    "Keep the update key private. Your share server returns it once and it is the only way to update this page later. Republish this page&#39;s HTML with";
  if (blocked) {
    return {
      kicker: "Publishing is blocked",
      host: "Folio cannot use the share settings in config.json in its state directory, so it refuses to publish and sends nothing.",
      upload: "Fix that file, or remove its shareApiUrl key to use ht-ml.app, then reload this page.",
      updateKey,
    };
  }
  return {
    kicker: `Publish to your share server <span class="share-address">${escapeHtml(address)}</span>`,
    host: "Publishing sends this artifact to your own share server. Nothing is sent to ht-ml.app.",
    upload:
      "This uploads this artifact to your share server with local assets inlined. Without a password, the page is PUBLIC and anyone with the link can open it. With a password, the page is PRIVATE and viewers must supply the password to view.",
    updateKey,
  };
}

export function createChromeHtml(
  session,
  {
    layoutGateEnabled = true,
    faviconTag = LAVISH_DEFAULT_FAVICON,
    title = "Folio",
    artifactRevision = 0,
    artifactLoadToken = "",
    artifactLoadSequence = 0,
    chromeLoadToken = "",
    attachmentMaxBytes = 0,
    attachmentMaxCount = 0,
    attachmentAcceptedMime = ACCEPTED_IMAGE_MIME,
    project = projectForFile(session.file, { agentCwd: session.agent_cwd }),
    shareBackend: backend = shareBackend({}),
    linkFrame = "",
  } = {},
) {
  const viaLink = Boolean(linkFrame);
  let pageInfo = pageInfoFor(session.file, project);
  if (viaLink) {
    // Folio: whoever holds a review link sees the page's name, not where it lives on this machine,
    // and none of the notes another tab has not sent (src/remote-review.js).
    const name = path.basename(session.file);
    session = { ...session, file: name, drafts: undefined, chat: chatWithoutLocalFiles(session.chat) };
    project = { name: project.name, path: "", worktree: "" };
    pageInfo = { ...pageInfo, branch: "", page: name, machine: "" };
  }
  const unsentNotes = viaLink
    ? "Unsent notes stay in this browser tab until you send them."
    : "Unsent notes are saved with this review, so opening it again in a new tab, window or device brings them back.";
  const shareCopy = shareDialogCopy(backend);
  const acceptedMime = attachmentAcceptedMime.map(String);
  const sessionJson = jsonScript({
    key: session.key,
    file: session.file,
    project,
    viaLink,
    // A page loaded (or reloaded) after the session already ended has no future live `ended`
    // event to wait for - it must start read-only instead of looking live until the user tries
    // to send and gets refused (#171).
    initialEnded: session.status === "ended",
    initialEndedBy: session.ended_by || null,
    // Folio: the agent session that owns this page has ended (reported by the SessionEnd hook).
    initialOwnerClosed: Boolean(session.owner_closed_at),
    initialChat: serializeChat(session.chat || []),
    initialChatAckIds: serializeChatAckIds(session.chat_ack_ids),
    initialChatRevision:
      Number.isSafeInteger(session.chat_revision) && session.chat_revision >= 0 ? session.chat_revision : 0,
    // Unsent notes other tabs left behind, so a reopened link restores them instead of starting
    // from an empty queue (src/review-drafts.js). An ended page shows them read-only.
    initialDrafts: serializeDrafts(session),
    draftMaxPrompts: MAX_DRAFT_PROMPTS,
    // Bootstrapping the inbox from the server is what makes it survive a browser refresh or a
    // reconnect: the chrome never owns warning state, it only renders it.
    initialLayoutWarnings: serializeLayoutWarnings(session.layout_warnings),
    initialArtifactRevision: artifactRevision,
    initialArtifactLoadToken: artifactLoadToken,
    initialArtifactLoadSequence: artifactLoadSequence,
    chromeLoadToken,
    layoutGateEnabled,
    modeToggleHotkeyKey: MODE_TOGGLE_HOTKEY_KEY,
    attachmentMaxBytes,
    attachmentMaxCount,
    attachmentAcceptedMime: acceptedMime,
    shareSelfHosted: backend.selfHosted,
    shareDestination: backend.destination,
    // The legend's swatches are server-owned, not artifact-owned. The chrome
    // derives every swatch from this palette by registry position, so an
    // artifact cannot hand all its revisions the same colour and pattern and
    // collapse the one signal that tells the rounds apart.
    revisionPalette: artifactRevisions.revisionPalette(),
  });
  const { head: pathHead, tail: pathTail } = displayPathParts(session.file);
  // Folio: the page-info strip starts open; the chrome closes it at once when this browser chose so.
  const bodyClass = layoutGateEnabled ? "lavish layout-gate-active page-info-open" : "lavish page-info-open";
  const layoutGateHidden = layoutGateEnabled ? "" : " hidden";
  const modeHotkeyUpper = MODE_TOGGLE_HOTKEY_KEY.toUpperCase();
  const modeToggleHint = `Toggle annotate/explore mode (⌘${modeHotkeyUpper} / Ctrl+${modeHotkeyUpper})`;
  return `<!doctype html>
<html lang="vi">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover, interactive-widget=resizes-content">
<title>${escapeHtml(title)}</title>
${faviconTag}
<link rel="stylesheet" href="/chrome.css">
<script data-folio-localizer>${CHROME_LOCALIZER_JS}</script>
</head>
<body class="${bodyClass}">
<div class="bar"><div class="brand"><span class="brand-mark">Folio</span><span class="brand-support">Editor</span></div><button class="project-label" id="projectLabel" type="button" aria-controls="pageInfo" aria-expanded="true" title="${escapeHtml(project.path)}">${chromeIcons.file}<span class="project-name">${escapeHtml(project.name)}</span>${project.worktree ? `<span class="project-worktree">${escapeHtml(project.worktree)}</span>` : pageInfo.branch ? `<span class="project-branch">${escapeHtml(pageInfo.branch)}</span>` : ""}</button><div class="spacer" aria-hidden="true"></div><div class="warnings-wrap" id="warningsWrap" hidden><button class="warnings-button" id="warningsButton" type="button" aria-haspopup="dialog" aria-expanded="false" aria-controls="warningsDrawer">${chromeIcons.warning}<span class="warnings-count" id="warningsCount">0</span></button><div class="menu warnings-drawer" id="warningsDrawer" role="dialog" aria-labelledby="warningsTitle" aria-describedby="warningsSummary" hidden><div class="warnings-head"><h2 class="warnings-title" id="warningsTitle">Layout issues</h2><p class="warnings-summary" id="warningsSummary"></p></div><div class="warnings-toolbar"><label class="warnings-selectall"><input type="checkbox" id="warningsSelectAll"><span>Select all</span></label><span class="warnings-selected" id="warningsSelected" role="status" aria-live="polite"></span></div><div class="warnings-list" id="warningsList"></div><div class="warnings-foot"><p class="warnings-note">Queueing sends a repair request with your next feedback. An issue is marked resolved only after a newer artifact load and a complete check at the same viewport no longer finds it.</p><button class="button" id="warningsQueueButton" type="button" disabled>Queue selected fixes</button></div></div></div><div class="revisions-wrap" id="revisionsWrap" hidden><button class="revisions-button" id="revisionsButton" type="button" aria-haspopup="dialog" aria-expanded="false" aria-controls="revisionsDrawer"><span class="revisions-button-text">Revisions</span><span class="revisions-count" id="revisionsCount">0</span></button><div class="menu revisions-drawer" id="revisionsDrawer" role="dialog" aria-labelledby="revisionsTitle" aria-describedby="revisionsSummary" hidden><div class="revisions-head"><h2 class="revisions-title" id="revisionsTitle">Revisions</h2><p class="revisions-summary" id="revisionsSummary"></p></div><div class="revisions-list" id="revisionsList"></div><div class="revisions-foot"><p class="revisions-note">The agent declares these in the artifact itself. Reveal flashes the next block it marked for that revision; nothing about the page is restyled, so the saved file still looks the way it does here.</p></div></div></div><button class="annotate-switch" id="annotation" type="button" aria-pressed="true" title="${escapeHtml(modeToggleHint)}"><span class="switch-track" aria-hidden="true"><span class="switch-knob"></span></span><span>Annotate</span></button><button class="sidebar-toggle" id="sidebarToggle" type="button" aria-controls="panel" aria-expanded="true" aria-label="Hide conversation" title="Hide conversation">${chromeIcons.sidebar}<span class="sidebar-toggle-count" id="sidebarToggleCount" aria-hidden="true" hidden></span></button><div class="more-wrap" id="moreWrap"><button class="more-button" id="moreButton" type="button" title="More" aria-haspopup="menu" aria-expanded="false">${chromeIcons.more}</button><div class="menu more-menu" id="moreMenu" hidden><div class="menu-head"><div class="menu-label">Editing</div><button class="menu-file" id="copyPath" type="button" title="${escapeHtml(session.file)}">${chromeIcons.file}<span class="menu-file-text"><span class="path-head">${escapeHtml(pathHead)}</span><span class="path-tail">${escapeHtml(pathTail)}</span></span><span class="copy-hint" id="copyHint"><span class="icon-copy">${chromeIcons.copy}</span><span class="icon-check">${chromeIcons.check}</span><span id="copyHintText">Copy</span></span></button></div><div class="menu-rule"></div><button class="menu-item" id="reloadArtifact" type="button">${chromeIcons.refresh}<span>Reload artifact</span></button><button class="menu-item" id="copySnapshot" type="button">${chromeIcons.camera}<span>Copy DOM snapshot</span></button><button class="menu-item" id="exportArtifact" type="button">${chromeIcons.download}<span>Export standalone HTML</span></button><button class="menu-item" id="shareArtifact" type="button"${viaLink ? " hidden" : ""}>${chromeIcons.globe}<span>Publish link</span></button><button class="menu-item" id="languageToggle" type="button">${chromeIcons.languages}<span class="language-option" data-language-option="en" lang="en">English</span><span class="language-option" data-language-option="vi" lang="vi">Tiếng Việt</span></button><div class="menu-rule"${viaLink ? " hidden" : ""}></div><button class="menu-item danger" id="end" type="button"${viaLink ? " hidden" : ""}>${chromeIcons.exit}<span>End session</span></button></div></div></div>
${pageInfoStrip(project, pageInfo)}
<div class="layout"><div class="frame"><iframe id="artifact" sandbox="allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox allow-downloads" data-artifact-src="${linkFrame || `/artifact/${session.key}/index.html`}" title="Page under review"></iframe><div class="artifact-silent" id="artifactSilentNotice" role="alert" hidden><div class="artifact-silent-title">Folio could not show this artifact.</div><p class="artifact-silent-copy" id="artifactSilentCopy"></p><code class="artifact-silent-url" id="artifactSilentUrl"></code><div class="artifact-silent-actions"><button class="button" id="artifactSilentCopyLink" type="button">Copy link</button><button class="button" id="artifactSilentDismiss" type="button">Show anyway</button></div></div></div><div class="panel-scrim" id="panelScrim"></div><aside class="panel" id="panel"><div class="panel-head" id="panelHead"><span class="panel-handle" aria-hidden="true"></span><div class="panel-head-row"><h2>Conversation</h2><span class="panel-summary" id="panelSummary" role="status" aria-live="polite"></span><button class="panel-toggle" id="panelToggle" type="button" aria-expanded="false" aria-controls="panel" aria-label="Show conversation">${chromeIcons.chevronUp}</button></div></div><div class="panel-scroll" id="panelScroll"><div class="chat" id="chatLog"></div><div class="chat chat-queued" id="queuedLog"></div></div><div class="composer" id="chatComposer"><div class="presence-banner handoff-banner" id="handoffBanner" hidden><span>This review is open in another Folio tab. ${unsentNotes}</span><button class="handoff-takeover" id="handoffTakeover" type="button">Take over here</button></div><div class="presence-banner handoff-banner" id="outdatedBanner" hidden><span id="outdatedText">The Folio server this page was connected to is no longer running. Reloading will work once it is running again.</span><span class="outdated-actions"><button class="handoff-takeover" id="outdatedReload" type="button">Check and reload</button><button class="handoff-takeover" id="outdatedDismiss" type="button">Dismiss</button></span></div><div class="presence-banner" id="draftSaveBanner" role="status" hidden>Your latest unsent notes are only in this tab: Folio could not save them with this review, so closing this tab would lose them. Folio tries again on your next change and when it reconnects.</div><div class="presence-banner handoff-banner" id="presenceBanner" hidden><span id="presenceText" role="status">The agent session is not waiting on this page right now. What you send is saved and reaches it the next time it is active.</span><button class="handoff-takeover" id="copyAnswers" type="button" hidden>Copy my answers</button></div><textarea id="chatInput" placeholder="Write a message for the agent..."></textarea><div class="chat-attachments" id="chatAttachments"></div><div class="chat-attachment-toolbar"><button class="chat-attach" id="chatAttach" type="button">Attach images</button><input id="chatAttachInput" type="file" accept="${escapeHtml(acceptedMime.join(","))}" multiple hidden><span class="chat-attachment-notice" id="chatAttachmentNotice" role="status"></span></div><div class="queued-hint" id="queuedHint" role="status" hidden>Not sent yet. Click Send to Agent to deliver it.</div><div class="send-hint" id="sendHint" hidden>Nothing queued in this tab. ${unsentNotes}</div><div class="actions" id="sendActions"><button class="button button-danger" id="sendAndEnd" type="button"${viaLink ? " hidden" : ""}>${chromeIcons.exit}<span>Send &amp; End</span></button><button class="button" id="send">Send to Agent</button></div></div></aside></div>
<div class="share-overlay" id="shareDialog" role="dialog" aria-modal="true" aria-labelledby="shareTitleText" hidden><form class="share-card" id="shareForm"><div class="share-head"><div><div class="share-kicker">${shareCopy.kicker}</div><h2 id="shareTitleText">Publish artifact</h2></div><button class="share-close" id="shareClose" type="button" aria-label="Close publish dialog"><svg width="14" height="14" viewBox="0 0 10 10" fill="none" aria-hidden="true" focusable="false"><path d="M1 1L9 9M9 1L1 9" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg></button></div><p class="share-note">${shareCopy.host}</p><p class="share-copy">${shareCopy.upload}</p><p class="share-note">Do not publish secrets. The Folio annotation SDK is not included.</p><div class="share-grid"><label class="share-check"><input id="shareGenerate" type="checkbox"><span>Generate a password (makes this page private)</span></label><label>Password (optional)<input id="sharePassword" name="password" type="password" autocomplete="new-password" placeholder="Leave blank for a public page"></label></div><div class="share-status" id="shareStatus" role="status"></div><div class="share-result" id="shareResult" hidden><label id="shareUrlResult">Share URL<div class="share-copy-row"><input id="shareUrl" readonly><button class="share-copy-btn" id="copyShareUrl" type="button">Copy URL</button></div></label><label id="sharePasswordResult" hidden>Password (shared secret)<div class="share-copy-row"><input id="sharePasswordOut" readonly><button class="share-copy-btn" id="copySharePassword" type="button">Copy password</button></div></label><label id="shareSiteIdResult" hidden>Site ID<div class="share-copy-row"><input id="shareSiteId" readonly><button class="share-copy-btn" id="copyShareSiteId" type="button">Copy site ID</button></div></label><label id="shareUpdateKeyResult">Update key (secret)<div class="share-copy-row"><input id="shareUpdateKey" readonly><button class="share-copy-btn" id="copyUpdateKey" type="button">Copy key</button></div></label><p class="share-note" id="shareUpdateKeyNote">${shareCopy.updateKey} <code>folio-axi share &lt;file&gt; --site &lt;site id&gt; --update-key &lt;key&gt;</code>, and add <code>--private</code> to also lock it behind a new generated password.</p></div><div class="share-actions"><button class="share-cancel" id="shareCancel" type="button">Cancel</button><button class="button" id="sharePublish" type="submit">Publish</button></div></form></div>
<div class="ended-overlay layout-gate-overlay" id="layoutGateOverlay"${layoutGateHidden}><div class="ended-card"><div class="ended-title" id="layoutGateTitle">Checking layout.<br>One moment.</div><p class="ended-copy" id="layoutGateCopy">Folio is waiting for this artifact's fonts and first paint.</p><button class="button ended-action" id="layoutGateAction" type="button">Show anyway</button><button class="button ended-action layout-gate-bypass" id="layoutGateBypass" type="button" hidden>Show anyway</button></div></div>
<div class="ended-overlay" id="endedOverlay" hidden><div class="ended-card"><div class="ended-title">Session ended.<br>Return to your agent to continue.</div><p class="ended-copy">${escapeHtml(session.file)}</p><p class="ended-note" id="endedNote" role="status" hidden></p><button class="button ended-action" id="endedCopyAnswers" type="button" hidden>Copy my answers</button><div class="ended-reply" id="endedReply" hidden><div class="ended-reply-label">Last reply from the agent</div><div class="ended-reply-body" id="endedReplyBody" tabindex="0" role="group" aria-label="Last reply from the agent"></div></div></div></div>
<div class="whiteboard-overlay" id="whiteboardOverlay" hidden><div class="whiteboard-shell"><div class="whiteboard-error" id="whiteboardError" hidden></div><button class="whiteboard-close" id="whiteboardClose" type="button" aria-label="Close whiteboard"><svg width="14" height="14" viewBox="0 0 10 10" fill="none" aria-hidden="true" focusable="false"><path d="M1 1L9 9M9 1L1 9" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg></button><iframe id="whiteboardFrame" title="Excalidraw whiteboard" sandbox="allow-scripts allow-popups"></iframe></div></div>
<script id="lavish-session" type="application/json">${sessionJson}</script>
<script>${CHROME_BOOT_FAILSAFE_JS}</script>
<script src="/chrome-client.js" onerror="window.__lavishChromeBootFailed()"></script>
</body>
</html>`;
}

export function createWhiteboardFrameHtml(channelToken = "") {
  return `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Folio Whiteboard</title>
<link rel="stylesheet" href="/whiteboard-assets/whiteboard.css">
</head>
<body>
<script>window.__lavishWhiteboardChannelToken=${JSON.stringify(channelToken)};</script>
<script src="/whiteboard-assets/whiteboard.js"></script>
</body>
</html>`;
}

// Serialize every helper a shared module exports as a same-scope const so cross-helper calls
// (e.g. mermaidNodeFrom → mermaidNodeElement) resolve in the browser. Deriving these from the
// module's exports — rather than a hand-kept list — means adding a helper can never silently
// ReferenceError at runtime.
// Only functions survive `toString()` round-tripping: a Set, Map, or RegExp would serialize to a
// valid-looking `{}` and reach the browser semantically empty, which is far harder to find than
// this throw. A shared module must therefore export nothing but helpers.
function serializeModuleHelpers(module) {
  const entries = Object.entries(module);
  const unsupported = entries.filter(([, value]) => typeof value !== "function").map(([name]) => name);
  if (unsupported.length > 0) {
    throw new TypeError(
      `Cannot serialize non-function SDK helper export(s) into the artifact bundle: ${unsupported.join(", ")}`,
    );
  }
  return {
    declarations: entries.map(([name, fn]) => `const ${name}=${fn.toString()};`).join("\n"),
    names: entries.map(([name]) => name),
  };
}

/**
 * @param {string} key
 * @param {number} [artifactRevision]
 * @param {string} [artifactLoadToken]
 * @param {{ maxAttachmentCount?: number, maxAttachmentBytes?: number, acceptedImageMime?: string[] }} [options]
 */
export function createSdkJs(
  key,
  artifactRevision = 0,
  artifactLoadToken = "",
  { maxAttachmentCount, maxAttachmentBytes, acceptedImageMime = ACCEPTED_IMAGE_MIME } = {},
) {
  const mermaidHelperSource = serializeModuleHelpers(mermaidNode);
  const tableHelperSource = serializeModuleHelpers(tableCellHelpers);
  const revisionHelperSource = serializeModuleHelpers(artifactRevisions);
  const revisionNumber = Number(artifactRevision);
  const revision = Number.isFinite(revisionNumber) && revisionNumber >= 0 ? Math.trunc(revisionNumber) : 0;
  const loadToken = String(artifactLoadToken || "").slice(0, 200);
  // The per-prompt attachment cap is authoritative on the server (attachment-store.js);
  // pass it to the SDK so the annotation card's local count guard matches the server
  // limit instead of a hardcoded literal (W1). The card is still only a UX guide - the
  // server re-enforces the cap on /prompts and rejects the whole batch on a mismatch.
  const sdkOptions = {
    maxAttachmentCount: Number.isFinite(maxAttachmentCount) ? maxAttachmentCount : undefined,
    maxAttachmentBytes: Number.isFinite(maxAttachmentBytes) ? maxAttachmentBytes : undefined,
    acceptedImageMime: acceptedImageMime.map(String),
    cardLocalization: { table: cardViTable(), foreignSelector: CARD_FOREIGN_CONTENT_SELECTOR },
  };
  return `(() => {
const key=${JSON.stringify(key)};
const artifactRevision=${revision};
const artifactLoadToken=${JSON.stringify(loadToken)};
const deriveQueueKey=${deriveLavishQueueKey.toString()};
const compileChromeTable=${compileChromeTable.toString()};
const createDomLocalizer=${createDomLocalizer.toString()};
const localizeChromeText=${localizeChromeText.toString()};
const isNativeInteractiveControl=${isNativeInteractiveControl.toString()};
const MODE_TOGGLE_HOTKEY_KEY=${JSON.stringify(MODE_TOGGLE_HOTKEY_KEY)};
const isModeToggleHotkeyEvent=${isModeToggleHotkeyEvent.toString()};
const classifySevereTextOverflow=${classifySevereTextOverflow.toString()};
const classifyMaterialRectEscape=${classifyMaterialRectEscape.toString()};
const isMaterialPageOverflow=${isMaterialPageOverflow.toString()};
const findStableLayoutFindings=${findStableLayoutFindings.toString()};
const isNearTotalOcclusion=${isNearTotalOcclusion.toString()};
const attachmentSizeError=${attachmentSizeError.toString()};
const classifyAttachmentBatch=${classifyAttachmentBatch.toString()};
const partitionDroppedFiles=${partitionDroppedFiles.toString()};
const planClipboardPaste=${planClipboardPaste.toString()};
const acceptedImageTypes=${acceptedImageTypes.toString()};
const isTrustedAttachmentResult=${isTrustedAttachmentResult.toString()};
const deriveAttachmentNoticeState=${deriveAttachmentNoticeState.toString()};
${mermaidHelperSource.declarations}
const mermaidHelpers={ ${mermaidHelperSource.names.join(", ")} };
${tableHelperSource.declarations}
${revisionHelperSource.declarations}
(${createArtifactSdk.toString()})(deriveQueueKey, isNativeInteractiveControl, mermaidHelpers, artifactRevision, artifactLoadToken, key, ${JSON.stringify(sdkOptions)});
})();`;
}

function escapeHtml(value) {
  return String(value).replace(
    /[&<>"']/g,
    (char) =>
      ({
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&#39;",
      })[char],
  );
}

function jsonScript(value) {
  return JSON.stringify(value)
    .replace(/&/g, "\\u0026")
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}
