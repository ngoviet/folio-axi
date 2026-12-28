import crypto from "node:crypto";
import { readFileSync } from "node:fs";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { isIP } from "node:net";
import path from "node:path";

import { AsyncMutex } from "./async-mutex.js";
import { escapeHtml } from "./chat-messages.js";
import { hostForUrl, isWildcardHost, LOOPBACK_HOST } from "./paths.js";

// Folio: review from the internet. The owner's HTTPS reverse proxy forwards one public address to a
// second listener here, and the link is the key: whoever holds a page's link can read that page and
// send feedback on it, and can reach nothing else. The main port keeps its rule (this machine and
// trusted networks) and is never what a proxy should point at. docs/invariants.md, Remote review.

/** Set on a request that came through a review link, after the gate has checked it. */
export const REMOTE_LINK = Symbol("folio remote link");

const COOKIE_NAME = "__Secure-folio-link";
const COOKIE_MAX_AGE_SECONDS = 30 * 24 * 60 * 60;
const BIND_RETRY_DELAYS_MS = [500, 1000, 2000, 5000, 15_000, 30_000];

const KEY = "[0-9a-f]{16}";
const TOKEN = "[0-9a-f]{48}";
const TOKEN_ONLY = new RegExp(`^${TOKEN}$`);
const LINK_PATH = new RegExp(`^/r/(${TOKEN})(/review)?$`);
const ASSET_PATH = new RegExp(`^/a/(${TOKEN})/artifact/(${KEY})/(.+)$`);

// Product code, the same for every page. Frames ask for most of it, and their opaque origin sends no
// cookie.
const PUBLIC_PATHS = [
  /^\/chrome-client\.js$/,
  /^\/chrome\.css$/,
  /^\/sdk\.js$/,
  /^\/whiteboard-frame$/,
  /^\/whiteboard-assets\/.+$/,
  /^\/design\/[^/]+$/,
];

// Everything a review link may ask for. A path that is not here does not exist for a link holder,
// so a route added to the server stays private until it is named here.
const PAGE_ROUTES = [
  ["GET", `/api/(${KEY})/(?:export|layout-warnings|mermaid-sources|whiteboard/\\d{1,3}|attachments/[^/]+)`],
  [
    "POST",
    `/api/(${KEY})/(?:prompts|attachments|layout-diagnostics|layout-warnings/(?:queue|dismiss)|chrome-loads/begin|artifact-loads/begin|whiteboard-channel|whiteboard/\\d{1,3}/feedback-files)`,
  ],
  ["PUT", `/api/(${KEY})/whiteboard/\\d{1,3}`],
  ["DELETE", `/api/(${KEY})/attachments/[^/]+`],
].map(([method, pattern]) => ({ method, pattern: new RegExp(`^${pattern}$`) }));
const EVENTS_PATH = new RegExp(`^/events/(${KEY})$`);
const LIBRARIES_PATH = "/api/whiteboard-libraries";

// Asked for by every review page and refused to a link holder, each with its own answer.
const REFUSED_ROUTES = [
  // One visitor would close the page for everyone else who has its link.
  { method: "POST", action: "end", error: "Only the machine that runs Folio can end a review." },
  // Publishing sends the page somewhere else under the owner's account.
  { method: "POST", action: "share", error: "Publishing is only available on the machine that runs Folio." },
  // A stored draft is restored into the next tab that opens the page, the owner's included, where
  // one click sends it as that person's own words. The tab says its notes are only in this tab.
  { method: "PUT", action: "drafts", error: "Unsent notes stay in this browser tab on a review link." },
  // It wakes the agent with text the browser supplies, and a file this gate holds back is not a
  // broken page.
  { method: "POST", action: "artifact-failures", error: "Only the machine that runs Folio reports page failures." },
].map((route) => ({ ...route, pattern: new RegExp(`^/api/(${KEY})/${route.action}$`) }));

// What a page loads to draw itself. Any other file beside it is served only when the page points at
// it, because the folder usually holds other reports under guessable names.
const PASSIVE_EXTENSIONS = new Set(
  "css js mjs png apng jpg jpeg gif webp avif svg ico bmp woff woff2 ttf otf eot mp4 m4v webm ogv ogg mp3 m4a wav flac aac vtt wasm".split(
    " ",
  ),
);
const REFERENCE_ATTRIBUTE = /\b(?:href|src|data|poster)\s*=\s*(?:"([^"]*)"|'([^']*)')/gi;

/**
 * @typedef {{ state: "off" } | { state: "invalid", problem: string } |
 *   { state: "on", origin: string, hostname: string, listen: { host: string, port: number }, proxies: string[], exclude: string[] }} RemoteAccess
 */

/**
 * The settings, from the environment or `config.json` (`withConfiguredServerSettings`). Anything
 * unusable keeps the listener closed and says why.
 * @param {NodeJS.ProcessEnv} env
 * @returns {RemoteAccess}
 */
export function resolveRemoteAccess(env = process.env) {
  const url = String(env.FOLIO_AXI_REMOTE_URL ?? "").trim();
  if (!url) return { state: "off" };
  const invalid = (problem) => /** @type {RemoteAccess} */ ({ state: "invalid", problem });
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return invalid("remoteUrl is not an address");
  }
  if (
    parsed.protocol !== "https:" ||
    parsed.username ||
    parsed.password ||
    parsed.pathname !== "/" ||
    parsed.search ||
    parsed.hash
  ) {
    return invalid("remoteUrl must be https:// and a host name, with a port if it needs one and nothing after it");
  }
  const listen = parseListenAddress(String(env.FOLIO_AXI_REMOTE_LISTEN ?? "").trim());
  if (!listen) {
    return invalid("remoteListen must be one IP address of this machine and a port, such as 192.168.1.5:4389");
  }
  const proxies = String(env.FOLIO_AXI_REMOTE_PROXY ?? "")
    .split(/[\s,]+/)
    .filter(Boolean);
  if (proxies.length === 0) {
    if (!isLoopback(listen.host)) {
      return invalid("remoteProxy must name the IP address of the reverse proxy, the only machine let in");
    }
    proxies.push(LOOPBACK_HOST, "::1");
  }
  if (proxies.some((proxy) => !isIP(proxy) || isWildcardHost(proxy))) {
    return invalid("remoteProxy must be IP addresses, separated by spaces");
  }
  const exclude = String(env.FOLIO_AXI_REMOTE_EXCLUDE ?? "")
    .split(",")
    .map((name) => name.trim())
    .filter(Boolean);
  if (exclude.some((name) => /[\\/:*?"<>|\p{Cc}]/u.test(name) || /^\.+$/.test(name))) {
    return invalid("remoteExclude must be text with folder names, not paths, separated by commas");
  }
  return { state: "on", origin: parsed.origin, hostname: parsed.hostname, listen, proxies, exclude };
}

function parseListenAddress(value) {
  const match = /^(?:\[([0-9A-Fa-f:.]+)\]|([0-9.]+)):(\d{1,5})$/.exec(value);
  if (!match) return null;
  const host = match[1] ?? match[2];
  const port = Number(match[3]);
  if (!isIP(host) || isWildcardHost(host) || port > 65535) return null;
  return { host, port };
}

function plainAddress(address) {
  return String(address || "")
    .toLowerCase()
    .replace(/^::ffff:(?=\d+\.)/, "");
}

function isLoopback(address) {
  return address === "::1" || address.startsWith("127.");
}

/**
 * The links. A link is the page's key and a keyed hash of it, so nothing is stored per page and a
 * reopened page keeps its link. `remote-links.json` holds the secret and how often each page's link
 * was replaced; both go into the hash, so replacing either ends the old links at once.
 * @param {string} file
 */
export function createRemoteLinks(file) {
  const lock = new AsyncMutex();
  /** @type {{ secret: string, resets: Record<string, number> } | null} */
  let state = null;
  try {
    const stored = JSON.parse(readFileSync(file, "utf8"));
    if (/^[0-9a-f]{64}$/.test(stored?.secret)) {
      state = {
        secret: stored.secret,
        resets: stored.resets && typeof stored.resets === "object" ? stored.resets : {},
      };
    }
  } catch {
    // No file yet, or an unreadable one: a new secret is made on first use, and old links end.
  }

  async function save(next) {
    const temp = `${file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
    await writeFile(temp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
    for (let attempt = 0; ; attempt += 1) {
      try {
        await rename(temp, file);
        break;
      } catch (error) {
        if (["EPERM", "EACCES", "EBUSY"].includes(error?.code) && attempt < 20) {
          await new Promise((resolve) => setTimeout(resolve, 100));
          continue;
        }
        await rm(temp, { force: true }).catch(() => {});
        throw error;
      }
    }
    // Only a stored change counts: a link that would be gone after a restart is never handed out.
    state = next;
  }

  const freshState = () => ({ secret: crypto.randomBytes(32).toString("hex"), resets: {} });

  function sign(purpose, key) {
    if (!state) return "";
    const turn = Number(state.resets[key]) || 0;
    const mac = crypto.createHmac("sha256", state.secret).update(`${purpose}\n${key}\n${turn}`).digest("hex");
    return `${key}${mac.slice(0, 32)}`;
  }

  function keyFor(purpose, token) {
    // Checked first: `timingSafeEqual` throws on values of unequal byte length.
    if (!TOKEN_ONLY.test(token)) return "";
    const key = token.slice(0, 16);
    const expected = sign(purpose, key);
    return expected && crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(token)) ? key : "";
  }

  return {
    prepare: () =>
      lock.runExclusive(async () => {
        if (!state) await save(freshState());
      }),
    /** The token in a page's link. */
    linkToken: (key) => sign("link", key),
    /** The token in the address of the page's own frame: it reads the page's files, nothing more. */
    assetToken: (key) => sign("asset", key),
    keyForLink: (token) => keyFor("link", token),
    keyForAsset: (token) => keyFor("asset", token),
    reset: (key) =>
      lock.runExclusive(async () => {
        const current = state ?? freshState();
        await save({ ...current, resets: { ...current.resets, [key]: (Number(current.resets[key]) || 0) + 1 } });
      }),
    resetAll: () => lock.runExclusive(() => save(freshState())),
  };
}

/**
 * @param {{
 *   resolveAccess: () => RemoteAccess,
 *   links: ReturnType<typeof createRemoteLinks>,
 *   app: (req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse) => void,
 *   handleUpgrade: (req: import("node:http").IncomingMessage, socket: import("node:stream").Duplex, head: Buffer) => void,
 *   findPage: (key: string) => Promise<{ file: string, title: string } | null>,
 *   onVisit: (key: string) => Promise<void>,
 *   localPort: () => number,
 *   writeLog?: (line: string) => void,
 * }} options
 */
export function createRemoteReview({
  resolveAccess,
  links,
  app,
  handleUpgrade,
  findPage,
  onVisit,
  localPort,
  writeLog = () => {},
}) {
  const lock = new AsyncMutex();
  /** @type {RemoteAccess} */
  let access = { state: "off" };
  /** @type {import("node:http").Server | null} */
  let server = null;
  let bindProblem = "";
  let retryTimer = null;
  let retryAttempt = 0;
  let closed = false;
  /** @type {{ reason: string, address: string, at: string } | null} */
  let refused = null;
  /** @type {Map<import("node:stream").Duplex, string>} */
  const eventSockets = new Map();

  function noteRefused(reason, address) {
    if (refused?.reason !== reason || refused.address !== address) {
      writeLog(`[folio] remote review refused a request: ${reason} (${address})`);
    }
    refused = { reason, address, at: new Date().toISOString() };
  }

  const isProxy = (socket) =>
    access.state === "on" && access.proxies.some((proxy) => plainAddress(proxy) === plainAddress(socket.remoteAddress));

  // Read the settings again and make the listener match them. The file can change while the server
  // runs, and turning remote review on or off must not cost every open page a restart.
  function sync() {
    return lock.runExclusive(async () => {
      if (closed) return;
      const next = resolveAccess();
      if (JSON.stringify(next) !== JSON.stringify(access)) {
        dropEventSockets(() => true);
        await stopListening();
        access = next;
        bindProblem = "";
        retryAttempt = 0;
        refused = null;
        if (next.state === "invalid") writeLog(`[folio] WARNING: remote review is off: ${next.problem}`);
      }
      if (access.state === "on" && !server) await startListening(access);
    });
  }

  async function startListening(current) {
    try {
      await links.prepare();
      const candidate = createServer((req, res) => {
        handleRequest(req, res).catch((error) => {
          writeLog(`[folio] remote review request failed: ${error?.message || error}`);
          if (!res.headersSent) sendText(res, 500, "Something went wrong.");
          else res.destroy();
        });
      });
      candidate.on("connection", (socket) => {
        if (isProxy(socket)) return;
        noteRefused("not the configured proxy", plainAddress(socket.remoteAddress));
        socket.destroy();
      });
      candidate.on("upgrade", handleRemoteUpgrade);
      await new Promise((resolve, reject) => {
        candidate.once("error", reject);
        candidate.listen({ host: current.listen.host, port: current.listen.port }, () => {
          candidate.off("error", reject);
          resolve(undefined);
        });
      });
      candidate.on("error", (error) => writeLog(`[folio] remote review listener error: ${error.message}`));
      server = candidate;
      bindProblem = "";
      retryAttempt = 0;
      writeLog(`[folio] remote review is listening on ${listenLabel()} for ${current.origin}`);
    } catch (error) {
      const code = error?.code ? `${error.code}: ` : "";
      const why =
        error?.code === "EADDRINUSE"
          ? "another program is already listening there"
          : error?.code === "EADDRNOTAVAIL"
            ? "that address is not on this machine right now"
            : error?.message || String(error);
      const problem = `could not listen on ${hostForUrl(current.listen.host)}:${current.listen.port} (${code}${why})`;
      if (problem !== bindProblem) writeLog(`[folio] WARNING: remote review ${problem}`);
      bindProblem = problem;
      scheduleRetry();
    }
  }

  function scheduleRetry() {
    if (retryTimer || closed) return;
    const delay = BIND_RETRY_DELAYS_MS[Math.min(retryAttempt, BIND_RETRY_DELAYS_MS.length - 1)];
    retryAttempt += 1;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      sync().catch(() => {});
    }, delay);
    retryTimer.unref?.();
  }

  async function stopListening() {
    clearTimeout(retryTimer);
    retryTimer = null;
    if (!server) return;
    const closing = server;
    server = null;
    await new Promise((resolve) => {
      closing.close(() => resolve(undefined));
      closing.closeAllConnections();
    });
  }

  function dropEventSockets(matches) {
    for (const [socket, key] of eventSockets) {
      if (matches(key)) socket.destroy();
    }
  }

  function listenLabel() {
    const address = server?.address();
    if (address && typeof address === "object") return `${hostForUrl(address.address)}:${address.port}`;
    return access.state === "on" ? `${hostForUrl(access.listen.host)}:${access.listen.port}` : "";
  }

  // ----- requests -----

  function acceptsHost(req) {
    if (access.state !== "on") return false;
    try {
      return new URL(`http://${req.headers.host}`).hostname === access.hostname;
    } catch {
      return false;
    }
  }

  const isOwnOrigin = (req) => access.state === "on" && req.headers.origin === access.origin;

  /** Whether the page or file lies in a folder the owner keeps off the internet, at any depth. */
  function isExcluded(file) {
    if (access.state !== "on") return false;
    const comparable = (name) => name.normalize("NFC").toLowerCase();
    const folders = comparable(path.dirname(file)).split(/[\\/]/);
    return access.exclude.some((name) => folders.includes(comparable(name)));
  }

  // Asked on every request, not only when a link is made: the setting also ends links given out before.
  async function isWithheld(key) {
    if (access.state !== "on" || access.exclude.length === 0) return false;
    const page = await findPage(key);
    return !page || isExcluded(page.file);
  }

  /** The pages this browser has opened by their links, from the cookie each link set. */
  function linkedKeys(req) {
    const keys = [];
    for (const part of String(req.headers.cookie || "").split(";")) {
      const [name, value] = part.trim().split("=");
      const key = name === COOKIE_NAME ? links.keyForLink(value || "") : "";
      if (key) keys.push(key);
    }
    return keys;
  }

  // The server only ever sees a request as its own page on this machine would make it: the public
  // name, its proxy headers and the link's cookie end here, after this gate has checked them.
  function toLocal(req, url, key) {
    const local = `http://${LOOPBACK_HOST}:${localPort()}`;
    const headers = req.headers;
    if (isOwnOrigin(req)) headers.origin = local;
    if (headers.referer && access.state === "on" && String(headers.referer).startsWith(`${access.origin}/`)) {
      headers.referer = `${local}/`;
    }
    headers.host = local.slice("http://".length);
    for (const name of ["x-forwarded-host", "x-forwarded-proto", "forwarded", "cookie"]) delete headers[name];
    req.url = url;
    // The frame's own requests carry no cookie, because its origin is opaque, and an in-app browser may
    // not send one even for the frame itself. Its address therefore reads the page's files by itself.
    req[REMOTE_LINK] = { key, frame: key ? `/a/${links.assetToken(key)}/artifact/${key}/index.html` : "" };
  }

  function pass(req, res, url, key) {
    toLocal(req, url, key);
    app(req, res);
  }

  async function handleRequest(req, res) {
    res.setHeader("x-robots-tag", "noindex, nofollow, noarchive");
    res.setHeader("referrer-policy", "same-origin");
    res.setHeader("cache-control", "private, no-cache");
    if (!acceptsHost(req)) {
      noteRefused("wrong host name", String(req.headers.host || "none"));
      sendText(res, 421, "This address is not served here.");
      return;
    }
    const url = String(req.url || "");
    if (!url.startsWith("/") || url.startsWith("//") || /[#\\]/.test(url)) {
      sendText(res, 400, "Bad request.");
      return;
    }
    const pathname = url.split("?")[0];
    const search = url.slice(pathname.length);
    const method = req.method === "HEAD" ? "GET" : req.method;
    const reading = method === "GET";

    // The review page probes this to tell "stopped" from "unreachable".
    if (reading && pathname === "/health") {
      sendJson(res, 200, { ok: true, app: "folio-axi" });
      return;
    }

    const link = reading && LINK_PATH.exec(pathname);
    if (link) {
      const key = links.keyForLink(link[1]);
      const page = key ? await findPage(key) : null;
      if (!page || isExcluded(page.file)) {
        sendNotice(req, res, 404, COPY[language(req)].gone);
        return;
      }
      if (!link[2]) {
        sendDoor(req, res, page, `${pathname}/review${search}`);
        return;
      }
      await onVisit(key);
      res.setHeader("set-cookie", linkCookies(key, link[1]));
      pass(req, res, `/session/${key}${search}`, key);
      return;
    }

    const asset = reading && ASSET_PATH.exec(pathname);
    if (asset) {
      if (links.keyForAsset(asset[1]) !== asset[2] || (await isWithheld(asset[2]))) sendText(res, 404, "Not found.");
      else await sendPageFile(req, res, asset[2], asset[3], search);
      return;
    }

    if (reading && PUBLIC_PATHS.some((pattern) => pattern.test(pathname))) {
      pass(req, res, url, "");
      return;
    }

    const isLibraries = reading && pathname === LIBRARIES_PATH;
    const key = isLibraries ? "" : routeKey([...PAGE_ROUTES, ...REFUSED_ROUTES], method, pathname);
    if (!isLibraries && !key) {
      sendNotice(req, res, 404, COPY[language(req)].gone);
      return;
    }
    const keys = linkedKeys(req);
    if (isLibraries ? keys.length === 0 : !keys.includes(key) || (await isWithheld(key))) {
      sendJson(res, 401, { error: "Open the review link again." });
      return;
    }
    if (!reading && !isOwnOrigin(req)) {
      sendJson(res, 403, { error: "cross-origin request rejected" });
      return;
    }
    const refusal = REFUSED_ROUTES.find((route) => route.method === method && route.pattern.test(pathname));
    if (refusal) {
      sendJson(res, 403, { error: refusal.error });
      return;
    }
    pass(req, res, url, key);
  }

  async function sendPageFile(req, res, key, assetPath, search) {
    if (assetPath !== "index.html" && !(await isPageFile(key, assetPath))) {
      sendText(res, 404, "Not found.");
      return;
    }
    // The frame's address holds the token that reads the page's files.
    res.setHeader("referrer-policy", "no-referrer");
    pass(req, res, `/artifact/${key}/${assetPath}${search}`, key);
  }

  async function isPageFile(key, assetPath) {
    let decoded;
    try {
      decoded = decodeURIComponent(assetPath);
    } catch {
      return false;
    }
    // Names Windows reads as another file (a stream, a trailing dot or space) are never a page's own.
    if (/[\\:%\0]/.test(decoded) || /[. ]$/.test(decoded)) return false;
    const extension = path.posix.extname(decoded).slice(1).toLowerCase();
    if (PASSIVE_EXTENSIONS.has(extension)) return true;
    if (extension === "html" || extension === "htm") return false;
    const page = await findPage(key);
    const html = page ? await readFile(page.file, "utf8").catch(() => "") : "";
    const wanted = path.posix.normalize(`/${decoded}`);
    for (const [, double, single] of html.matchAll(REFERENCE_ATTRIBUTE)) {
      try {
        const target = new URL((double ?? single).replaceAll("&amp;", "&"), "http://page.invalid/");
        if (target.origin === "http://page.invalid" && decodeURIComponent(target.pathname) === wanted) return true;
      } catch {
        // Not an address.
      }
    }
    return false;
  }

  // Nothing above this catches: Node hands the socket over without an error listener, and a throw here
  // would end the server that every review page and agent shares.
  async function handleRemoteUpgrade(req, socket, head) {
    socket.on("error", () => {});
    try {
      const key = EVENTS_PATH.exec(String(req.url || ""))?.[1];
      const allowed = () => acceptsHost(req) && isOwnOrigin(req) && linkedKeys(req).includes(key);
      if (key && allowed()) {
        eventSockets.set(socket, key);
        socket.once("close", () => eventSockets.delete(socket));
        const withheld = await isWithheld(key);
        if (socket.destroyed) return;
        if (!withheld && allowed()) {
          toLocal(req, req.url, key);
          handleUpgrade(req, socket, head);
          return;
        }
      }
      socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
    } catch (error) {
      writeLog(`[folio] remote review upgrade failed: ${error?.message || error}`);
      socket.destroy();
    }
  }

  return {
    sync,
    /** True while links work, which is what keeps an otherwise idle server running. */
    serving: () => access.state === "on" && server !== null,
    /** The page's link, or "" while remote review is not being served. */
    linkFor(key, file) {
      return access.state === "on" && this.serving() && !isExcluded(file)
        ? `${access.origin}/r/${links.linkToken(key)}`
        : "";
    },
    isExcluded,
    problem() {
      return access.state === "invalid" ? access.problem : access.state === "on" ? bindProblem : "";
    },
    status() {
      const problem = this.problem();
      return {
        status: problem ? "problem" : access.state === "on" ? "on" : "off",
        ...(access.state === "on"
          ? {
              url: access.origin,
              listen: listenLabel(),
              proxy: access.proxies.join(" "),
              ...(access.exclude.length ? { exclude: access.exclude.join(", ") } : {}),
            }
          : {}),
        ...(problem ? { problem } : {}),
        ...(refused ? { last_refused: refused } : {}),
      };
    },
    async reset(key) {
      await links.reset(key);
      dropEventSockets((socketKey) => socketKey === key);
    },
    async resetAll() {
      await links.resetAll();
      dropEventSockets(() => true);
    },
    // The server says goodbye on the open event sockets itself, as it does on its own port.
    close() {
      closed = true;
      return lock.runExclusive(stopListening);
    },
  };
}

function routeKey(routes, method, pathname) {
  for (const route of routes) {
    const match = route.method === method ? route.pattern.exec(pathname) : null;
    if (match) return match[1];
  }
  return "";
}

// One cookie per place the page asks, each limited to this page's paths, so many open pages neither
// overwrite each other nor pile up in one request.
function linkCookies(key, token) {
  return [`/api/${key}`, `/events/${key}`, LIBRARIES_PATH].map(
    (scope) =>
      `${COOKIE_NAME}=${token}; Path=${scope}; Max-Age=${COOKIE_MAX_AGE_SECONDS}; Secure; HttpOnly; SameSite=Lax`,
  );
}

// ----- the two pages this gate draws itself -----

const COPY = {
  vi: {
    review: "Duyệt trang",
    hint: "Mở để xem trang và gửi ghi chú.",
    open: "Mở trang duyệt",
    gone: {
      title: "Link không dùng được",
      hint: "Link có thể bị chép thiếu, đã được thay, hoặc trang đã được dọn. Hãy hỏi lại người gửi.",
    },
  },
  en: {
    review: "Review",
    hint: "Open it to read the page and send notes.",
    open: "Open the review page",
    gone: {
      title: "This link does not work",
      hint: "It may be incomplete, replaced, or the page was cleaned up. Ask the sender for it again.",
    },
  },
};

function language(req) {
  const accepted = String(req.headers["accept-language"] || "vi");
  return /\bvi\b/i.test(accepted) ? "vi" : "en";
}

const PAGE_STYLE =
  "body{margin:0;min-height:100vh;display:grid;place-items:center;background:#f7f4ef;color:#25221f;font:16px/1.5 system-ui,sans-serif}main{width:min(520px,calc(100% - 40px));padding:32px 0}h1{margin:0 0 12px;font-size:26px;line-height:1.25;overflow-wrap:anywhere}p{margin:0 0 20px;color:#5f574e}a{display:inline-block;padding:12px 18px;border-radius:10px;background:#25221f;color:#fff;font-weight:600;text-decoration:none}a:focus-visible{outline:3px solid #1f5fbf;outline-offset:2px}";

function sendPage(req, res, status, { title, description, body, script = "" }) {
  const nonce = crypto.randomBytes(16).toString("base64");
  res.setHeader(
    "content-security-policy",
    `default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
  );
  const safeTitle = escapeHtml(title);
  const html = `<!doctype html><html lang="${language(req)}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${safeTitle}</title><meta property="og:title" content="${safeTitle}"><meta property="og:description" content="${escapeHtml(description)}"><style nonce="${nonce}">${PAGE_STYLE}</style></head><body><main><h1>${safeTitle}</h1><p>${escapeHtml(description)}</p>${body}</main>${script ? `<script nonce="${nonce}">${script}</script>` : ""}</body></html>`;
  send(res, status, "text/html; charset=utf-8", html);
}

// The link's own address. Chat apps fetch every link they carry to draw a preview, and opening the
// review page moves the review to the newest visitor, so a fetch gets this page and only a browser
// that runs its script goes on.
function sendDoor(req, res, page, target) {
  const copy = COPY[language(req)];
  const href = escapeHtml(target);
  sendPage(req, res, 200, {
    title: `${copy.review}: ${page.title}`,
    description: copy.hint,
    body: `<a id="open" href="${href}">${copy.open}</a>`,
    script: 'location.replace(document.getElementById("open").href)',
  });
}

function sendNotice(req, res, status, { title, hint }) {
  sendPage(req, res, status, { title, description: hint, body: "" });
}

function sendText(res, status, text) {
  send(res, status, "text/plain; charset=utf-8", text);
}

function sendJson(res, status, value) {
  send(res, status, "application/json; charset=utf-8", JSON.stringify(value));
}

function send(res, status, type, body) {
  // A body nobody will read must not hold the connection open for the next request.
  if (res.req.method !== "GET" && res.req.method !== "HEAD") res.setHeader("connection", "close");
  res.writeHead(status, { "content-type": type, "content-length": Buffer.byteLength(body) });
  res.end(res.req.method === "HEAD" ? undefined : body);
}
