import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { networkInterfaces, tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { withConfiguredServerSettings } from "../src/paths.js";
import {
  createSessionIndexHtml,
  isLocalIndexRequest,
  resolveSessionIndexMode,
  serve,
  SESSION_INDEX_LIMIT,
} from "../src/server.js";
import { canonicalFile, sessionKey } from "../src/session-store.js";

// Folio: `GET /` lists the review pages so the owner can find one from a browser without being
// sent its link. The session key is not a secret, but a list hands every page and its send
// controls to whoever can load it, so by default only a request made on this machine gets it.

function otherLocalIpv4() {
  for (const entries of Object.values(networkInterfaces())) {
    for (const entry of entries || []) {
      if (entry.family === "IPv4" && !entry.internal && entry.address !== "127.0.0.1") return entry.address;
    }
  }
  return null;
}

// A request with full control of the address dialed and the headers sent.
function get(address, port, { host = `${address}:${port}`, headers = {}, method = "GET", requestPath = "/" } = {}) {
  return new Promise((resolve, reject) => {
    const request = httpRequest(
      { host: address, port, path: requestPath, method, headers: { host, ...headers }, agent: false },
      (response) => {
        let body = "";
        response.setEncoding("utf8");
        response.on("data", (chunk) => (body += chunk));
        response.on("end", () => resolve({ status: response.statusCode, headers: response.headers, body }));
      },
    );
    request.on("error", reject);
    request.end();
  });
}

async function withServer(options, fn) {
  const dir = await mkdtemp(path.join(tmpdir(), "folio-index-"));
  const stateFile = path.join(dir, "state.json");
  let server = null;
  try {
    const seeded = options.seed ? await options.seed(dir) : null;
    server = await serve({
      port: 0,
      stateFile,
      version: "9.9.9-test",
      env: options.env ?? {},
      detectTailscale: null,
      hosts: options.hosts ?? ["127.0.0.1"],
      log: () => {},
      idleTimeoutMs: null,
    });
    await fn({ dir, port: server.port, seeded });
  } finally {
    await server?.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 10 });
  }
}

async function openPage(port, file) {
  const response = await fetch(`http://127.0.0.1:${port}/api/sessions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ file }),
  });
  return response.json();
}

async function twoPages(dir, port) {
  const project = path.join(dir, "Tom & Jerry's project");
  await mkdir(path.join(project, ".git"), { recursive: true });
  const older = path.join(project, "older.html");
  const newer = path.join(project, "newer.html");
  await writeFile(older, "<!doctype html><html><head><title>Older plan</title></head><body>a</body></html>");
  await writeFile(
    newer,
    "<!doctype html><html><head><title><script>alert(1)</script> & co</title></head><body>b</body></html>",
  );
  const first = await openPage(port, older);
  await new Promise((resolve) => setTimeout(resolve, 20));
  const second = await openPage(port, newer);
  return { older: first.key, newer: second.key, project };
}

test("FOLIO_AXI_INDEX is local by default, and only lan, 0 or off change it", () => {
  assert.equal(resolveSessionIndexMode({}), "local");
  assert.equal(resolveSessionIndexMode({ FOLIO_AXI_INDEX: "" }), "local");
  assert.equal(resolveSessionIndexMode({ FOLIO_AXI_INDEX: " LAN " }), "lan");
  assert.equal(resolveSessionIndexMode({ FOLIO_AXI_INDEX: "off" }), "off");
  assert.equal(resolveSessionIndexMode({ FOLIO_AXI_INDEX: "0" }), "off");
  // An unknown value never widens who gets the list.
  for (const typo of ["all", "*", "1", "true", "public"]) {
    assert.equal(resolveSessionIndexMode({ FOLIO_AXI_INDEX: typo }), "local", typo);
  }
});

test("a request counts as local only from a loopback socket, under a loopback name, with no proxy headers", () => {
  const local = { remoteAddress: "127.0.0.1", host: "127.0.0.1:4388", headers: {} };
  assert.equal(isLocalIndexRequest(local), true);
  assert.equal(isLocalIndexRequest({ ...local, remoteAddress: "::1", host: "[::1]:4388" }), true);
  assert.equal(isLocalIndexRequest({ ...local, remoteAddress: "::ffff:127.0.0.1", host: "localhost:4388" }), true);
  assert.equal(isLocalIndexRequest({ ...local, remoteAddress: "127.8.9.10" }), true);

  // The LAN client that names loopback in Host to look local: the socket says otherwise.
  assert.equal(isLocalIndexRequest({ ...local, remoteAddress: "192.168.1.20" }), false);
  assert.equal(isLocalIndexRequest({ ...local, remoteAddress: "::ffff:192.168.1.20" }), false);
  assert.equal(isLocalIndexRequest({ ...local, remoteAddress: undefined }), false);
  // A tunnel or reverse proxy on this machine connects from loopback on someone else's behalf.
  assert.equal(isLocalIndexRequest({ ...local, host: "pc1.tailnet.ts.net:4388" }), false);
  assert.equal(isLocalIndexRequest({ ...local, host: "192.168.1.5:4388" }), false);
  assert.equal(isLocalIndexRequest({ ...local, host: undefined }), false);
  for (const header of ["x-forwarded-for", "x-forwarded-host", "x-forwarded-proto", "forwarded", "x-real-ip", "via"]) {
    assert.equal(isLocalIndexRequest({ ...local, headers: { [header]: "203.0.113.9" } }), false, header);
  }
});

// One header is all a tunnel, CDN or reverse proxy on this machine may add. Each of these, alone,
// has to keep the list back: a relay that sends only `CF-Connecting-IP` used to get it.
const SINGLE_RELAY_HEADERS = [
  "CF-Connecting-IP",
  "CF-Connecting-IPv6",
  "CF-Ray",
  "CF-Visitor",
  "CF-IPCountry",
  "CDN-Loop",
  "True-Client-IP",
  "X-Real-IP",
  "X-Client-IP",
  "Client-IP",
  "X-Cluster-Client-IP",
  "X-ProxyUser-Ip",
  "X-Forwarded-For",
  "X-Forwarded-Host",
  "X-Forwarded-Proto",
  "X-Forwarded-Port",
  "X-Forwarded-Server",
  "X-Forwarded",
  "Forwarded-For",
  "Forwarded",
  "Via",
  "X-Original-Forwarded-For",
  "X-Original-URL",
  "X-Original-Host",
  "X-ARR-LOG-ID",
  "X-Azure-ClientIP",
  "X-Azure-FDID",
  "X-Amzn-Trace-Id",
  "X-Amz-Cf-Id",
  "CloudFront-Viewer-Address",
  "X-Envoy-External-Address",
  "X-AppEngine-User-IP",
  "X-Vercel-Forwarded-For",
  "X-NF-Client-Connection-IP",
  "Fly-Client-IP",
  "Fastly-Client-IP",
  "Tailscale-User-Login",
  "Tailscale-Funnel-Request",
  "Ngrok-Skip-Browser-Warning",
];

// What a browser on this machine sends with the address typed into its bar. None of it is a relay.
const BROWSER_HEADERS = {
  accept: "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
  "accept-encoding": "gzip, deflate, br, zstd",
  "accept-language": "vi-VN,vi;q=0.9,en;q=0.8",
  "cache-control": "max-age=0",
  connection: "keep-alive",
  cookie: "theme=dark",
  dnt: "1",
  pragma: "no-cache",
  priority: "u=0, i",
  "sec-ch-ua": '"Chromium";v="156", "Not A Brand";v="24"',
  "sec-ch-ua-mobile": "?0",
  "sec-ch-ua-platform": '"Windows"',
  "sec-fetch-dest": "document",
  "sec-fetch-mode": "navigate",
  "sec-fetch-site": "none",
  "sec-fetch-user": "?1",
  "sec-gpc": "1",
  "upgrade-insecure-requests": "1",
  "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/156.0.0.0 Safari/537.36",
  "x-requested-with": "XMLHttpRequest",
};

test("any single relay header makes a loopback request not local, and a browser's own headers do not", () => {
  const local = { remoteAddress: "127.0.0.1", host: "127.0.0.1:4388", headers: {} };
  for (const header of SINGLE_RELAY_HEADERS) {
    // Node hands header names to the server in lower case; the check must not depend on that.
    for (const name of [header, header.toLowerCase()]) {
      assert.equal(isLocalIndexRequest({ ...local, headers: { [name]: "203.0.113.9" } }), false, name);
    }
  }
  assert.equal(isLocalIndexRequest({ ...local, headers: BROWSER_HEADERS }), true);
  for (const name of Object.keys(BROWSER_HEADERS)) {
    assert.equal(isLocalIndexRequest({ ...local, headers: { [name]: BROWSER_HEADERS[name] } }), true, name);
  }
});

test("the index escapes every value and links by relative session path", () => {
  const hostile = `"><img src=x onerror=alert(1)>`;
  const html = createSessionIndexHtml(
    [
      {
        key: "aaaaaaaabbbbbbbb",
        title: `<script>alert("t")</script>`,
        project: `<b>proj</b>`,
        worktree: hostile,
        path: `C:\\pages\\${hostile}\\a&b's.html`,
        status: hostile,
        updatedAt: hostile,
        waiting: 2,
        missing: true,
      },
    ],
    { total: 1 },
  );
  assert.doesNotMatch(html, /<script>alert|<img|<b>proj/);
  assert.match(html, /&lt;script&gt;alert\(&quot;t&quot;\)&lt;\/script&gt;/);
  assert.match(html, /&lt;b&gt;proj&lt;\/b&gt;/);
  assert.match(html, /a&amp;b&#39;s\.html/);
  assert.match(html, /href="\/session\/aaaaaaaabbbbbbbb"/);
  assert.doesNotMatch(html, /href="http/);
  // No script runs on this page at all.
  assert.doesNotMatch(html, /<script/i);
});

test("the index says how many pages it left out, and what to do when there are none", () => {
  const row = (index) => ({
    key: index.toString(16).padStart(16, "0"),
    title: `Page ${index}`,
    project: "p",
    path: `/p/${index}.html`,
    status: "open",
    updatedAt: "2026-11-20T10:00:00.000Z",
  });
  const capped = createSessionIndexHtml([row(1), row(2)], { total: 9 });
  assert.match(capped, /2 most recent of 9/);
  const empty = createSessionIndexHtml([], { total: 0 });
  assert.match(empty, /Folio is running/);
  assert.match(empty, /folio-axi &lt;html-file&gt;/);
});

test("a request from this machine gets the page list, most recent first", async () => {
  await withServer({}, async ({ dir, port }) => {
    const { older, newer } = await twoPages(dir, port);
    const response = await get("127.0.0.1", port, { headers: { accept: "text/html" } });
    assert.equal(response.status, 200);
    assert.match(response.body, /Folio is running/);
    const newerAt = response.body.indexOf(`/session/${newer}`);
    const olderAt = response.body.indexOf(`/session/${older}`);
    assert.ok(newerAt > 0 && olderAt > newerAt, "newest page first");
    // Title, project, path, status and last update of each page.
    assert.match(response.body, /Older plan/);
    assert.match(response.body, /Tom &amp; Jerry&#39;s project/);
    assert.match(response.body, /older\.html/);
    assert.match(response.body, />open</);
    assert.match(response.body, /<time datetime="\d{4}-\d\d-\d\dT/);
    // The hostile title from the newer page is text, never markup.
    assert.match(response.body, /&lt;script&gt;alert\(1\)&lt;\/script&gt; &amp; co/);
    assert.doesNotMatch(response.body, /<script/i);
    // It is a list of every page: not cached, not framed, and no script may run on it.
    assert.equal(response.headers["cache-control"], "no-store");
    assert.equal(response.headers["x-frame-options"], "DENY");
    assert.match(String(response.headers["content-security-policy"]), /default-src 'none'/);
    assert.match(String(response.headers["content-security-policy"]), /frame-ancestors 'none'/);
  });
});

test("a hostile record in state.json cannot inject markup or a link target", async () => {
  const seed = async (dir) => {
    const hostile = `"><img src=x onerror=alert(1)>`;
    const sessions = {
      [hostile]: { key: hostile, file: path.join(dir, "evil-key.html"), status: "open", delivery_seq: 0 },
      "00000000000000aa": {
        key: "00000000000000aa",
        file: path.join(dir, `not-html-${hostile.replace(/[<>"]/g, "")}.txt`),
        status: "open",
        delivery_seq: 0,
        updated_at: new Date().toISOString(),
      },
      "00000000000000bb": {
        key: "00000000000000bb",
        file: path.join(dir, "gone.html"),
        status: hostile,
        agent_cwd: hostile,
        delivery_seq: 0,
        updated_at: hostile,
      },
    };
    await writeFile(path.join(dir, "state.json"), JSON.stringify({ sessions }));
  };
  await withServer({ seed }, async ({ port }) => {
    const response = await get("127.0.0.1", port);
    assert.equal(response.status, 200);
    assert.doesNotMatch(response.body, /<img|onerror=alert\(1\)>/);
    assert.match(response.body, /href="\/session\/00000000000000bb"/);
    // A key that is not a session key gets no link, and a non-HTML path is never listed.
    assert.equal(response.body.match(/href="\/session\//g).length, 1);
    assert.doesNotMatch(response.body, /not-html-/);
    assert.match(response.body, /gone\.html/);
    assert.match(response.body, /file missing/);
  });
});

test("the list is capped", async () => {
  const seed = async (dir) => {
    const sessions = {};
    for (let index = 0; index < SESSION_INDEX_LIMIT + 7; index++) {
      const key = index.toString(16).padStart(16, "0");
      sessions[key] = {
        key,
        file: path.join(dir, `page-${index}.html`),
        status: "open",
        delivery_seq: 0,
        updated_at: new Date(Date.UTC(2026, 0, 1) + index * 60_000).toISOString(),
      };
    }
    await writeFile(path.join(dir, "state.json"), JSON.stringify({ sessions }));
  };
  await withServer({ seed }, async ({ port }) => {
    const response = await get("127.0.0.1", port);
    assert.equal(response.body.match(/href="\/session\//g).length, SESSION_INDEX_LIMIT);
    assert.match(response.body, new RegExp(`${SESSION_INDEX_LIMIT} most recent of ${SESSION_INDEX_LIMIT + 7}`));
    // The newest is kept, the oldest is what the cap drops.
    assert.match(response.body, new RegExp(`page-${SESSION_INDEX_LIMIT + 6}\\.html`));
    assert.doesNotMatch(response.body, /page-0\.html/);
  });
});

test("a request relayed by a proxy on this machine does not get the list", async () => {
  await withServer({}, async ({ dir, port }) => {
    const { newer } = await twoPages(dir, port);
    const relayed = await get("127.0.0.1", port, { headers: { "x-forwarded-for": "203.0.113.9" } });
    assert.equal(relayed.status, 200);
    assert.match(relayed.body, /Folio is running/);
    assert.doesNotMatch(relayed.body, new RegExp(newer));
    assert.doesNotMatch(relayed.body, /older\.html|Older plan/);
  });
});

test("GET / keeps the list back for every single relay header and gives it to a browser on this machine", async () => {
  await withServer({}, async ({ dir, port }) => {
    const { newer } = await twoPages(dir, port);
    const listed = [];
    for (const header of SINGLE_RELAY_HEADERS) {
      // A forwarded host the allowlist admits, so the index gate is what answers, not the 403.
      const value = /host$/i.test(header) ? `127.0.0.1:${port}` : "203.0.113.9";
      const relayed = await get("127.0.0.1", port, { headers: { [header]: value } });
      assert.equal(relayed.status, 200, header);
      if (!/Folio is running/.test(relayed.body) || relayed.body.includes(newer)) listed.push(header);
    }
    assert.deepEqual(listed, [], "these headers alone still got the page list");

    const browser = await get("127.0.0.1", port, {
      headers: { ...BROWSER_HEADERS, referer: `http://127.0.0.1:${port}/session/${newer}` },
    });
    assert.equal(browser.status, 200);
    assert.match(browser.body, new RegExp(`href="/session/${newer}"`));
  });
});

test("FOLIO_AXI_INDEX=off keeps the landing page for everyone", async () => {
  await withServer({ env: { FOLIO_AXI_INDEX: "off" } }, async ({ dir, port }) => {
    const { newer } = await twoPages(dir, port);
    const response = await get("127.0.0.1", port);
    assert.match(response.body, /Folio is running/);
    assert.doesNotMatch(response.body, new RegExp(newer));
  });
});

// Folio: a waiting poll that respawns the server hands it that poll's environment, so
// FOLIO_AXI_INDEX set only in some sessions' environments was lost with the restart. `index` in
// <state dir>/config.json is read by every server whoever started it.
const configFile = (body) => (dir) => writeFile(path.join(dir, "config.json"), body);

test("index in config.json sets who gets the list when the environment has no FOLIO_AXI_INDEX", async () => {
  for (const body of [JSON.stringify({ index: "off" }), JSON.stringify({ index: 0 })]) {
    await withServer({ seed: configFile(body) }, async ({ dir, port }) => {
      const { newer } = await twoPages(dir, port);
      const response = await get("127.0.0.1", port);
      assert.match(response.body, /Folio is running/, body);
      assert.doesNotMatch(response.body, new RegExp(newer), body);
    });
  }

  // The environment wins over the file.
  await withServer(
    { seed: configFile(JSON.stringify({ index: "off" })), env: { FOLIO_AXI_INDEX: "lan" } },
    async (ctx) => {
      const { newer } = await twoPages(ctx.dir, ctx.port);
      assert.match((await get("127.0.0.1", ctx.port)).body, new RegExp(`href="/session/${newer}"`));
    },
  );

  // A value that is not a mode, or a file that is not JSON, is the default: local, and no crash.
  for (const body of ['{"index":"everyone"}', '{"index":["lan"]}', '{"index":true}', "{ not json", "[]"]) {
    await withServer({ seed: configFile(body) }, async ({ dir, port }) => {
      const { newer } = await twoPages(dir, port);
      assert.match((await get("127.0.0.1", port)).body, new RegExp(`href="/session/${newer}"`), body);
      const relayed = await get("127.0.0.1", port, { headers: { "x-forwarded-for": "203.0.113.9" } });
      assert.doesNotMatch(relayed.body, new RegExp(newer), body);
    });
  }
});

test("index: lan in config.json widens the list like the variable, and an environment typo keeps it local", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "folio-index-config-"));
  try {
    await configFile(JSON.stringify({ index: "lan" }))(dir);
    assert.equal(resolveSessionIndexMode(withConfiguredServerSettings({}, dir)), "lan");
    // A typo in the environment is still the environment's answer. It never falls through to a
    // file that would widen who can list the pages.
    assert.equal(resolveSessionIndexMode(withConfiguredServerSettings({ FOLIO_AXI_INDEX: "lna" }, dir)), "local");
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 10 });
  }

  const lan = otherLocalIpv4();
  if (!lan) {
    t.skip("host has no non-loopback IPv4 address");
    return;
  }
  const seed = configFile(JSON.stringify({ index: "lan" }));
  await withServer({ hosts: ["127.0.0.1", lan], seed }, async (ctx) => {
    const { newer } = await twoPages(ctx.dir, ctx.port);
    assert.match((await get(lan, ctx.port)).body, new RegExp(`href="/session/${newer}"`));
  });
  await withServer({ hosts: ["127.0.0.1", lan], seed, env: { FOLIO_AXI_INDEX: "lna" } }, async (ctx) => {
    const { newer } = await twoPages(ctx.dir, ctx.port);
    assert.doesNotMatch((await get(lan, ctx.port)).body, new RegExp(newer));
  });
});

test("a LAN request does not get the list unless FOLIO_AXI_INDEX=lan", async (t) => {
  const lan = otherLocalIpv4();
  if (!lan) {
    t.skip("host has no non-loopback IPv4 address");
    return;
  }
  await withServer({ hosts: ["127.0.0.1", lan] }, async ({ dir, port }) => {
    const { newer } = await twoPages(dir, port);
    const direct = await get(lan, port);
    assert.equal(direct.status, 200);
    assert.match(direct.body, /Folio is running/, "today's landing page");
    assert.doesNotMatch(direct.body, new RegExp(newer));
    assert.doesNotMatch(direct.body, /Older plan|older\.html/);

    // Naming loopback in Host does not make a LAN connection local: both names are always on the
    // Host allowlist, so the socket's own address has to decide.
    for (const host of [`127.0.0.1:${port}`, `localhost:${port}`]) {
      const spoofed = await get(lan, port, { host });
      assert.equal(spoofed.status, 200);
      assert.doesNotMatch(spoofed.body, new RegExp(newer), host);
    }

    // The same machine, by loopback, still gets it.
    assert.match((await get("127.0.0.1", port)).body, new RegExp(newer));
  });

  await withServer({ hosts: ["127.0.0.1", lan], env: { FOLIO_AXI_INDEX: "lan" } }, async ({ dir, port }) => {
    const { newer } = await twoPages(dir, port);
    const listed = await get(lan, port);
    assert.equal(listed.status, 200);
    assert.match(listed.body, new RegExp(`href="/session/${newer}"`));
  });
});

test("the Host allowlist and the Origin guard are unchanged by the index", async () => {
  for (const env of [{}, { FOLIO_AXI_INDEX: "lan" }]) {
    await withServer({ env }, async ({ dir, port }) => {
      const { newer } = await twoPages(dir, port);
      const wrongHost = await get("127.0.0.1", port, {
        host: `attacker.example:${port}`,
        headers: { accept: "text/html" },
      });
      assert.equal(wrongHost.status, 403);
      assert.match(wrongHost.body, /Wrong address/);
      assert.doesNotMatch(wrongHost.body, new RegExp(newer));

      const crossOrigin = await fetch(`http://127.0.0.1:${port}/api/end`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: "http://attacker.example" },
        body: JSON.stringify({ file: path.join(dir, "x.html") }),
      });
      assert.equal(crossOrigin.status, 403);
    });
  }
});

test("a page whose title cannot be read is listed by its file name", async () => {
  await withServer({}, async ({ dir, port }) => {
    const file = path.join(dir, "no-title.html");
    await writeFile(file, "<!doctype html><p>no head</p>");
    const { key } = await openPage(port, file);
    assert.equal(key, sessionKey(await canonicalFile(file)));
    const response = await get("127.0.0.1", port);
    assert.match(response.body, new RegExp(`href="/session/${key}"[^>]*>\\s*<span class="title">no-title\\.html<`));
  });
});

// The same restart problem for the names a LAN reviewer uses: a server respawned by a session
// without them answered the old link name with 403 and printed a different host.
test("linkHost and allowedHosts in config.json survive a server started without the variables", async () => {
  const seed = configFile(JSON.stringify({ linkHost: "folio.test", allowedHosts: "pc.test pc.test.local" }));
  await withServer({ seed }, async ({ dir, port }) => {
    const file = path.join(dir, "page.html");
    await writeFile(file, "<!doctype html><title>Names</title><p>a</p>");
    assert.equal(new URL((await openPage(port, file)).url).hostname, "folio.test");
    for (const name of ["folio.test", "pc.test", "pc.test.local"]) {
      assert.equal((await get("127.0.0.1", port, { host: `${name}:${port}` })).status, 200, name);
    }
    assert.equal((await get("127.0.0.1", port, { host: `other.test:${port}` })).status, 403);
  });

  // The environment wins, key by key.
  const env = { FOLIO_AXI_LINK_HOST: "env.test", FOLIO_AXI_ALLOWED_HOSTS: "env-only.test" };
  await withServer({ seed, env }, async ({ dir, port }) => {
    const file = path.join(dir, "page.html");
    await writeFile(file, "<!doctype html><title>Names</title><p>a</p>");
    assert.equal(new URL((await openPage(port, file)).url).hostname, "env.test");
    assert.equal((await get("127.0.0.1", port, { host: `pc.test:${port}` })).status, 403);
  });
});
