import { createHash } from "node:crypto";
import { lookup as dnsLookup } from "node:dns/promises";
import { readFileSync, realpathSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { isIP } from "node:net";
import os from "node:os";
import path from "node:path";

export const LOOPBACK_HOST = "127.0.0.1";
export const IPV6_LOOPBACK_HOST = "::1";

export function isWildcardHost(host) {
  const value = String(host || "")
    .trim()
    .toLowerCase();
  const unbracketed = value.startsWith("[") && value.endsWith("]") ? value.slice(1, -1) : value;
  const family = isIP(unbracketed);
  if (family === 4) return unbracketed === "0.0.0.0";
  if (family !== 6) return false;
  try {
    const normalized = new URL(`http://[${unbracketed}]/`).hostname.slice(1, -1);
    return normalized === "::" || normalized === "::ffff:0:0";
  } catch {
    return false;
  }
}

// Address the server binds to (FOLIO_AXI_HOST). Defaults to loopback. A wildcard value
// (0.0.0.0 or ::) is never listened on; resolveListenHosts maps it to loopback.
export function bindHost(env = process.env) {
  return env.FOLIO_AXI_HOST?.trim() || LOOPBACK_HOST;
}

// Folio: FOLIO_AXI_HOST for a process whose environment has none. The server is spawned by
// whichever CLI finds it missing, with that CLI's environment, so an address set only in some
// sessions' environments was lost whenever another session's waiting poll restarted the server.
// `<state dir>/config.json` (`{"host": "..."}`) is one place every CLI and the server read; the
// environment still wins, and the returned host goes through the same wildcard, lookup and retry
// rules as one from the environment. Folio never writes the file. `dir` is the state dir the
// caller actually uses, so a test with its own state dir never sees the owner's file.
/**
 * @param {NodeJS.ProcessEnv} env
 * @param {string} dir
 * @returns {NodeJS.ProcessEnv}
 */
export function withConfiguredHost(env, dir) {
  if (env.FOLIO_AXI_HOST?.trim() || !dir) return env;
  const host = configFileHost(dir);
  return host ? { ...env, FOLIO_AXI_HOST: host } : env;
}

function configFileHost(dir) {
  const config = readConfigFile(dir);
  const host = typeof config?.host === "string" ? config.host.trim() : "";
  return /^\S+$/.test(host) ? host : "";
}

function readConfigFile(dir) {
  try {
    return parseConfigFile(dir);
  } catch {
    // No file, or one that is not JSON: nothing is configured.
    return null;
  }
}

function parseConfigFile(dir) {
  // A file saved by a Windows editor may start with a byte-order mark.
  const raw = readFileSync(path.join(dir, "config.json"), "utf8");
  return JSON.parse(raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw);
}

// Folio: the settings only the server reads have the weakness `withConfiguredHost` fixes for the
// address. A server respawned by a waiting poll runs with that poll's environment, so variables set
// only in some sessions' environments were lost with the restart: the page list and the stale-page
// sweep went back to their defaults, and a LAN reviewer's host name was answered with 403.
// `config.json` may name them by the keys below. A value from the file is handed on
// as the text the variable would hold (a JSON number is as natural as a string for a day count),
// so it is parsed by the same resolver, with the same fallback for a value that means nothing.
// A non-blank variable wins, typo included: a typo never falls through to a file that could
// widen who lists the pages. Anything that is not a string or a finite number is not a setting,
// except a list or object in `remoteExclude`, which its resolver refuses.
const SERVER_SETTINGS_IN_CONFIG_FILE = {
  index: "FOLIO_AXI_INDEX",
  staleOpenDays: "FOLIO_AXI_STALE_OPEN_DAYS",
  linkHost: "FOLIO_AXI_LINK_HOST",
  allowedHosts: "FOLIO_AXI_ALLOWED_HOSTS",
  remoteUrl: "FOLIO_AXI_REMOTE_URL",
  remoteListen: "FOLIO_AXI_REMOTE_LISTEN",
  remoteProxy: "FOLIO_AXI_REMOTE_PROXY",
  remoteExclude: "FOLIO_AXI_REMOTE_EXCLUDE",
};

/**
 * @param {NodeJS.ProcessEnv} env
 * @param {string} dir
 * @returns {NodeJS.ProcessEnv}
 */
export function withConfiguredServerSettings(env, dir) {
  const config = dir ? readConfigFile(dir) : null;
  if (!config || typeof config !== "object") return env;
  let filled = env;
  for (const [key, name] of Object.entries(SERVER_SETTINGS_IN_CONFIG_FILE)) {
    if (String(env[name] ?? "").trim() !== "") continue;
    const value = config[key];
    let text = typeof value === "string" || (typeof value === "number" && Number.isFinite(value)) ? `${value}` : "";
    if (key === "remoteExclude" && value && typeof value === "object") text = JSON.stringify(value);
    if (text.trim() !== "") filled = { ...filled, [name]: text.trim() };
  }
  return filled;
}

export const SHARE_CONFIG_REFUSAL =
  "Folio refuses to publish and sent nothing: config.json in its state directory cannot be read, is not a JSON object, or has a shareApiUrl that is not an address. Fix the file, or remove its shareApiUrl key to use ht-ml.app.";

// Folio: the owner's own share server, for `share` and the Publish dialog, under the same file for
// the same reason. The file's token belongs to the file's address: it is never added to a backend
// the environment names, and a token with no address is ignored, because it would go to ht-ml.app.
/**
 * @param {NodeJS.ProcessEnv} env
 * @param {string} dir
 * @returns {NodeJS.ProcessEnv}
 */
export function withConfiguredShareBackend(env, dir) {
  if (env.FOLIO_AXI_HTML_APP_API_URL?.trim() || !dir) return env;
  const refusal = () => Object.assign(new Error(SHARE_CONFIG_REFUSAL), { status: 400 });
  let config;
  try {
    config = parseConfigFile(dir);
  } catch (error) {
    if (error?.code === "ENOENT") return env;
    throw refusal();
  }
  if (!config || typeof config !== "object" || Array.isArray(config)) throw refusal();
  if (!Object.hasOwn(config, "shareApiUrl")) return env;
  const apiUrl = typeof config.shareApiUrl === "string" ? config.shareApiUrl.trim() : "";
  if (!apiUrl) throw refusal();
  const token = typeof config.shareToken === "string" ? config.shareToken.trim() : "";
  /** @type {NodeJS.ProcessEnv} */
  const filled = { ...env, FOLIO_AXI_HTML_APP_API_URL: apiUrl };
  if (token && !env.FOLIO_AXI_HTML_APP_TOKEN?.trim()) filled.FOLIO_AXI_HTML_APP_TOKEN = token;
  return filled;
}

/**
 * Concrete listen addresses. Never includes 0.0.0.0 / ::.
 * The first entry is the primary (requested) host. Loopback is always included: it is the one
 * address every CLI probes whatever its own FOLIO_AXI_HOST says, so a server pinned to a
 * Tailscale or LAN address is still found by a client configured without one instead of that
 * client spawning a second daemon on the same port. When FOLIO_AXI_HOST is unset, the Tailscale
 * IPv4 is added when present.
 * @param {{ host?: string, env?: NodeJS.ProcessEnv, tailscale?: { ipv4?: string } | null, extraHosts?: string[] }} [options]
 * @returns {string[]}
 */
export function resolveListenHosts({ host, env = process.env, tailscale = null, extraHosts = [] } = {}) {
  const envHost = env.FOLIO_AXI_HOST?.trim() || "";
  const autoTailscale = !envHost;
  const requested = host || bindHost(env);
  const primary = isWildcardHost(requested) ? LOOPBACK_HOST : requested || LOOPBACK_HOST;
  const hosts = [primary, LOOPBACK_HOST];
  if (autoTailscale && tailscale?.ipv4 && tailscale.ipv4 !== primary && !isWildcardHost(tailscale.ipv4)) {
    hosts.push(tailscale.ipv4);
  }
  hosts.push(...extraHosts);
  return sanitizeListenHosts(hosts);
}

/**
 * @param {string[] | undefined} hosts
 * @returns {string[]}
 */
export function sanitizeListenHosts(hosts) {
  const out = [];
  for (const value of hosts || []) {
    const host = String(value || "").trim();
    if (!host || isWildcardHost(host)) continue;
    if (!out.includes(host)) out.push(host);
  }
  return out.length ? out : [LOOPBACK_HOST];
}

// A resolver that loses a packet stalls for its own 5-second retry, and the server resolves its
// hosts before it binds loopback, so an unbounded lookup outlasts the CLI's start window.
const LISTEN_HOST_LOOKUP_TIMEOUT_MS = 1000;
export const LISTEN_HOST_LOOKUP_TIMEOUT = "LISTEN_HOST_LOOKUP_TIMEOUT";

function boundedLookup(lookup, host) {
  let timer;
  const timedOut = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const error = new Error(`Listen host lookup timed out: ${host}`);
      reject(Object.assign(error, { code: LISTEN_HOST_LOOKUP_TIMEOUT }));
    }, LISTEN_HOST_LOOKUP_TIMEOUT_MS);
  });
  return Promise.race([lookup(host, { all: true, verbatim: true }), timedOut]).finally(() => clearTimeout(timer));
}

/**
 * With `keepUnresolved`, a name that does not resolve right now is kept as the name, so it is bound
 * and retried like any other unavailable address and reported, instead of failing or vanishing. A
 * name that resolves to an all-interfaces address is always refused.
 * @param {string[]} hosts
 * @param {{ lookup?: typeof dnsLookup, keepUnresolved?: boolean, unresolved?: Map<string, Error> }} [options]
 * @returns {Promise<string[]>}
 */
export async function resolveConcreteListenHosts(
  hosts,
  { lookup = dnsLookup, keepUnresolved = false, unresolved } = {},
) {
  // Concurrent, so several stalled names cost one timeout, not one each.
  const lookups = await Promise.all(
    hosts.map((host) =>
      boundedLookup(lookup, host)
        .then((addresses) => ({ addresses, error: null }))
        .catch((error) => {
          if (keepUnresolved)
            return { addresses: [], error: error instanceof Error ? error : new Error(String(error)) };
          throw error;
        }),
    ),
  );
  const resolved = [];
  for (const [index, host] of hosts.entries()) {
    const { addresses, error } = lookups[index];
    if (!Array.isArray(addresses) || addresses.length === 0) {
      if (!keepUnresolved) throw new Error(`Listen host did not resolve: ${host}`);
      unresolved?.set(host, error ?? new Error(`Listen host did not resolve: ${host}`));
      if (!resolved.includes(host)) resolved.push(host);
      continue;
    }
    if (addresses.some(({ address }) => isWildcardHost(address))) {
      throw new Error(`Listen host resolves to an all-interfaces address: ${host}`);
    }
    const address = addresses[0]?.address;
    if (!address || !isIP(address)) throw new Error(`Listen host did not resolve to an IP address: ${host}`);
    if (!resolved.includes(address)) resolved.push(address);
  }
  return resolved;
}

/**
 * Hostname written into session URLs. A running Tailscale MagicDNS name is the
 * phone-ready headline host; an explicit link host is used only without MagicDNS.
 * @param {{ env?: NodeJS.ProcessEnv, tailscale?: { magicDnsName?: string | null, ipv4?: string } | null, fallbackHost?: string }} [options]
 */
export function resolveLinkHost({ env = process.env, tailscale = null, fallbackHost = LOOPBACK_HOST } = {}) {
  if (tailscale?.magicDnsName) return tailscale.magicDnsName;
  const explicit = env.FOLIO_AXI_LINK_HOST?.trim();
  if (explicit) return explicit;
  return isWildcardHost(fallbackHost) ? LOOPBACK_HOST : fallbackHost || LOOPBACK_HOST;
}

// Host the CLI uses to reach the server it spawned. A wildcard bind address can't be
// dialed directly, so the local control channel falls back to loopback.
export function clientHost(env = process.env) {
  return resolveListenHosts({ env })[0];
}

// Hostname written into the session URLs the server generates (FOLIO_AXI_LINK_HOST).
// Defaults to the host the CLI dials.
export function linkHost(env = process.env) {
  return env.FOLIO_AXI_LINK_HOST?.trim() || clientHost(env);
}

// Extra Host header values the server's DNS-rebinding guard accepts beyond the
// loopback names and the resolved bind/link host, set via FOLIO_AXI_ALLOWED_HOSTS
// (whitespace-separated). A lone "*" disables the guard entirely - an explicit
// opt-out for operators fronting the server with their own auth/proxy.
export function extraAllowedHosts(env = process.env) {
  return (env.FOLIO_AXI_ALLOWED_HOSTS || "").split(/\s+/).filter(Boolean);
}

// Brackets an IPv6 literal so it can be safely interpolated into a URL authority.
// IPv4 addresses and hostnames pass through unchanged.
export function hostForUrl(host) {
  if (host.includes(":") && !host.startsWith("[")) return `[${host}]`;
  return host;
}

export function stateDir() {
  return process.env.FOLIO_AXI_STATE_DIR || path.join(os.homedir(), ".folio-axi");
}

export function stateFile() {
  return path.join(stateDir(), "state.json");
}

// Which Folio installation a server belongs to, reported by /health. A CLI only ever stops a
// duplicate daemon that shares its own state file, so another user's (or another test's) server on
// the same port at a different address is never touched. Resolve the directory, not the state file:
// state.json may not exist yet when the server first reports its identity.
export function stateId(file = stateFile()) {
  return hashStatePath(upperDriveLetter(canonicalStatePath(file)));
}

// Folio: every id one installation may be known by. Before 0.3.2 the id hashed the drive letter as
// typed (`c:` and `C:` gave two ids), so a server started by such a release reports the legacy id;
// it is still this installation.
export function stateIds(file = stateFile()) {
  const canonical = canonicalStatePath(file);
  return [...new Set([hashStatePath(upperDriveLetter(canonical)), hashStatePath(canonical)])];
}

function canonicalStatePath(file) {
  const directory = path.dirname(path.resolve(file));
  let canonicalDirectory;
  try {
    canonicalDirectory = realpathSync(directory);
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
    canonicalDirectory = directory;
  }
  return path.join(canonicalDirectory, path.basename(file));
}

// Windows drive letters are case-insensitive; one installation must hash to one id.
function upperDriveLetter(filePath) {
  return filePath.replace(/^([a-z]):/, (_, letter) => `${letter.toUpperCase()}:`);
}

function hashStatePath(filePath) {
  return createHash("sha256").update(filePath).digest("hex").slice(0, 16);
}

export function serverLogFile() {
  return path.join(stateDir(), "server.log");
}

export async function ensureStateDir() {
  await mkdir(stateDir(), { recursive: true });
}

export function defaultPort() {
  return Number(process.env.FOLIO_AXI_PORT || 4388);
}
