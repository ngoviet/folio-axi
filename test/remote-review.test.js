import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { connect } from "node:net";
import { networkInterfaces, tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { WebSocket } from "ws";

import { createOpenOutput, createPollOutput } from "../src/cli.js";
import { formatHookFeedback, REVIEW_LINK_RULE } from "../src/hooks.js";
import { withConfiguredServerSettings } from "../src/paths.js";
import { createRemoteLinks, createRemoteReview, resolveRemoteAccess } from "../src/remote-review.js";
import { serve } from "../src/server.js";
import { SessionStore } from "../src/session-store.js";

// Folio: review from the internet. The link is the key: whoever has a page's link reads and reviews
// that page, and reaches nothing else.

const PUBLIC_HOST = "review.example.test:8443";
const PUBLIC_ORIGIN = `https://${PUBLIC_HOST}`;
const ENV = {
  FOLIO_AXI_REMOTE_URL: PUBLIC_ORIGIN,
  FOLIO_AXI_REMOTE_LISTEN: "127.0.0.1:0",
};

/**
 * @param {number} port
 * @param {string} requestPath
 * @param {{ method?: string, headers?: Record<string, string>, body?: any, host?: string, address?: string }} [init]
 */
function send(
  port,
  requestPath,
  { method = "GET", headers = {}, body, host = PUBLIC_HOST, address = "127.0.0.1" } = {},
) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body);
    const request = httpRequest(
      {
        host: address,
        port,
        path: requestPath,
        method,
        agent: false,
        headers: {
          host,
          ...(payload === undefined
            ? {}
            : { "content-type": "application/json", "content-length": Buffer.byteLength(payload) }),
          ...headers,
        },
      },
      (response) => {
        let text = "";
        response.setEncoding("utf8");
        response.on("data", (chunk) => (text += chunk));
        response.on("end", () =>
          resolve({
            status: response.statusCode,
            headers: response.headers,
            text,
            json: () => JSON.parse(text),
          }),
        );
      },
    );
    request.on("error", reject);
    request.end(payload);
  });
}

// The status line a WebSocket upgrade is answered with.
function upgrade(port, requestPath, headers = {}) {
  return new Promise((resolve, reject) => {
    const socket = connect(port, "127.0.0.1", () => {
      const lines = Object.entries({
        host: PUBLIC_HOST,
        connection: "Upgrade",
        upgrade: "websocket",
        "sec-websocket-version": "13",
        "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
        ...headers,
      }).map(([name, value]) => `${name}: ${value}`);
      socket.write(`GET ${requestPath} HTTP/1.1\r\n${lines.join("\r\n")}\r\n\r\n`);
    });
    socket.once("data", (chunk) => resolve({ status: Number(chunk.toString().split(" ")[1]), socket }));
    socket.once("error", reject);
    socket.once("close", () => reject(new Error("closed before an answer")));
  });
}

const cookieFrom = (response) => String(response.headers["set-cookie"]?.[0] || "").split(";")[0];
const linkPath = (link) => new URL(link).pathname;

async function withServer(options, fn) {
  const dir = await mkdtemp(path.join(tmpdir(), "folio-remote-"));
  const state = path.join(dir, "state");
  await mkdir(state);
  const start = () =>
    serve({
      port: 0,
      stateFile: path.join(state, "state.json"),
      version: "9.9.9-test",
      env: options.env ?? ENV,
      detectTailscale: null,
      hosts: ["127.0.0.1"],
      log: () => {},
      idleTimeoutMs: options.idleTimeoutMs ?? null,
      ...options.serve,
    });
  let server = await start();
  const context = {
    dir,
    state,
    local: (requestPath, init = {}) => send(server.port, requestPath, { host: `127.0.0.1:${server.port}`, ...init }),
    async gatePort() {
      const status = (await context.local("/api/remote")).json();
      return Number(String(status.listen).split(":").pop());
    },
    async open(name, html = "<!doctype html><title>Plan A</title><body>hello</body>") {
      const file = path.join(dir, name);
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, html);
      return (await context.local("/api/sessions", { method: "POST", body: { file } })).json();
    },
    async restart() {
      await server.close();
      server = await start();
    },
    get server() {
      return server;
    },
  };
  try {
    await fn(context);
  } finally {
    await server.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 10 });
  }
}

// Opens a page's link the way a browser does and returns what the browser then holds.
async function visit(gate, link) {
  const door = await send(gate, linkPath(link));
  const review = await send(gate, `${linkPath(link)}/review`);
  return { door, review, data: sessionData(review.text), cookie: cookieFrom(review) };
}

// What the review page asks before it loads the frame: only the newest tab of a page is given one.
async function beginLoad(request, key, data, sequence = 1) {
  const response = await request(`/api/${key}/artifact-loads/begin`, {
    method: "POST",
    body: { request_id: `load-${sequence}`, request_sequence: sequence, chrome_load_token: data.chromeLoadToken },
  });
  assert.equal(response.status, 200, response.text);
  const load = response.json();
  return `?artifact_load_token=${load.artifact_load_token}&artifact_revision=${load.artifact_revision}`;
}

const frameOf = (html) => /data-artifact-src="([^"]+)"/.exec(html)[1];
const sessionData = (html) =>
  JSON.parse(/<script id="lavish-session" type="application\/json">(.*?)<\/script>/s.exec(html)[1]);

test("the settings are refused, with the reason, unless all of them are usable", () => {
  assert.deepEqual(resolveRemoteAccess({}), { state: "off" });
  assert.deepEqual(resolveRemoteAccess({ FOLIO_AXI_REMOTE_LISTEN: "127.0.0.1:1" }), { state: "off" });
  const on = resolveRemoteAccess(ENV);
  assert.ok(on.state === "on");
  assert.equal(on.origin, PUBLIC_ORIGIN);
  assert.deepEqual(on.proxies, ["127.0.0.1", "::1"]);

  const bad = (env) => {
    const access = resolveRemoteAccess({ ...ENV, ...env });
    assert.equal(access.state, "invalid", JSON.stringify(env));
    return access.problem;
  };
  for (const url of [
    "review.example.test",
    "http://review.example.test",
    "https://review.example.test/folio",
    "https://user:secret@review.example.test",
    "https://review.example.test/?a=1",
  ]) {
    assert.match(bad({ FOLIO_AXI_REMOTE_URL: url }), /remoteUrl/);
  }
  for (const listen of ["", "4389", "0.0.0.0:4389", "[::]:4389", "my-pc:4389", "192.168.1.5", "127.0.0.1:99999"]) {
    assert.match(bad({ FOLIO_AXI_REMOTE_LISTEN: listen }), /remoteListen/);
  }
  // Off loopback, anything on the network could reach the listener: the proxy has to be named.
  assert.match(bad({ FOLIO_AXI_REMOTE_LISTEN: "192.168.1.5:4389" }), /remoteProxy/);
  for (const proxy of ["nas", "0.0.0.0", "192.168.1.0/24"]) {
    assert.match(bad({ FOLIO_AXI_REMOTE_LISTEN: "192.168.1.5:4389", FOLIO_AXI_REMOTE_PROXY: proxy }), /remoteProxy/);
  }
  const lan = resolveRemoteAccess({
    ...ENV,
    FOLIO_AXI_REMOTE_LISTEN: "192.168.1.5:4389",
    FOLIO_AXI_REMOTE_PROXY: "192.168.1.9 192.168.1.10",
  });
  assert.deepEqual(lan.state === "on" && lan.proxies, ["192.168.1.9", "192.168.1.10"]);

  const held = resolveRemoteAccess({ ...ENV, FOLIO_AXI_REMOTE_EXCLUDE: " Khach hang , .internal,, " });
  assert.deepEqual(held.state === "on" && held.exclude, ["Khach hang", ".internal"]);
  // A path here would match no folder and leave the page open, so it closes the gate instead.
  for (const exclude of ["reports/private", "C:\\private", "..", "*", "private\nweek"]) {
    assert.match(bad({ FOLIO_AXI_REMOTE_EXCLUDE: exclude }), /remoteExclude/);
  }
});

test("config.json turns remote review on and off without a restart", async () => {
  await withServer({ env: {} }, async ({ state, local, open }) => {
    assert.deepEqual((await local("/api/remote")).json(), { status: "off" });
    assert.equal((await open("plan.html")).remote_url, undefined);

    const config = { remoteUrl: PUBLIC_ORIGIN, remoteListen: "127.0.0.1:0", remoteProxy: "127.0.0.1" };
    await writeFile(path.join(state, "config.json"), JSON.stringify(config));
    assert.equal(withConfiguredServerSettings({}, state).FOLIO_AXI_REMOTE_URL, PUBLIC_ORIGIN);
    const opened = await open("plan.html");
    assert.match(opened.remote_url, /^https:\/\/review\.example\.test:8443\/r\/[0-9a-f]{48}$/);
    assert.equal((await local("/api/remote")).json().status, "on");

    await writeFile(path.join(state, "config.json"), JSON.stringify({ ...config, remoteListen: "0.0.0.0:0" }));
    const broken = (await local("/api/remote")).json();
    assert.equal(broken.status, "problem");
    assert.match(broken.problem, /remoteListen/);
    const reopened = await open("plan.html");
    assert.equal(reopened.remote_url, undefined);
    assert.match(reopened.network_warning, /Review links for the internet do not work/);

    await writeFile(path.join(state, "config.json"), "{}");
    assert.deepEqual((await local("/api/remote")).json(), { status: "off" });
  });
});

test("the link's own address is a preview page that leaves the open review alone", async () => {
  await withServer({}, async ({ open, gatePort, local }) => {
    const page = await open("plan.html", "<!doctype html><title>Plan <A> & B</title><body>secret text</body>");
    const gate = await gatePort();
    const tab = sessionData((await local(`/session/${page.key}`)).text);

    const door = await send(gate, linkPath(page.remote_url), { headers: { "accept-language": "vi" } });
    assert.equal(door.status, 200);
    assert.match(door.text, /<title>Duyệt trang: Plan/);
    assert.match(door.text, /property="og:title"/);
    assert.doesNotMatch(door.text, /secret text/);
    assert.doesNotMatch(door.text, /<A>/);
    assert.equal(door.headers["set-cookie"], undefined);
    assert.match(door.headers["x-robots-tag"], /noindex/);

    // The tab that was open can still load its page: nobody took the review from it.
    const query = await beginLoad(local, page.key, tab);
    assert.equal((await local(`/artifact/${page.key}/index.html${query}`)).status, 200);
  });
});

test("whoever has the link reads the page and sends feedback, marked as coming from the link", async () => {
  await withServer({}, async ({ open, gatePort, local }) => {
    const page = await open("plan.html");
    const gate = await gatePort();
    const { review, data, cookie } = await visit(gate, page.remote_url);
    assert.equal(review.status, 200);
    assert.equal(data.viaLink, true);
    for (const set of review.headers["set-cookie"]) {
      assert.match(set, /^__Secure-folio-link=/);
      assert.match(set, /; Secure; HttpOnly; SameSite=Lax$/);
      assert.ok(set.includes(page.key) || set.includes("Path=/api/whiteboard-libraries"), set);
    }

    // The frame's address needs no cookie: its document has no origin a cookie could belong to, and an
    // in-app browser may not send one for a sandboxed frame.
    const asReviewer = (requestPath, init) =>
      send(gate, requestPath, { ...init, headers: { cookie, origin: PUBLIC_ORIGIN } });
    const query = await beginLoad(asReviewer, page.key, data);
    const framed = await send(gate, frameOf(review.text) + query);
    assert.equal(framed.status, 200);
    assert.match(framed.text, /hello/);
    assert.match(framed.headers["content-security-policy"], /sandbox/);
    assert.equal(framed.headers["referrer-policy"], "no-referrer");
    const sdk = /src="(\/sdk\.js[^"]+)"/.exec(framed.text)[1];
    assert.equal((await send(gate, sdk)).status, 200);

    const sent = await send(gate, `/api/${page.key}/prompts`, {
      method: "POST",
      headers: { cookie, origin: PUBLIC_ORIGIN },
      body: { prompts: [{ uid: "1", prompt: "Looks good", tag: "message", via: "owner" }] },
    });
    assert.equal(sent.status, 200, sent.text);
    // The same browser on this machine cannot claim the mark, and does not get it.
    const own = await local(`/api/${page.key}/prompts`, {
      method: "POST",
      headers: { origin: `http://127.0.0.1:${new URL(page.url).port}` },
      body: { prompts: [{ uid: "2", prompt: "Mine", tag: "message", via: "link" }] },
    });
    assert.equal(own.status, 200, own.text);

    const polled = (await local(`/api/poll?file=${encodeURIComponent(page.file)}&timeoutMs=1000`)).json();
    assert.deepEqual(
      polled.prompts.map((prompt) => [prompt.prompt, prompt.via]),
      [
        ["Looks good", "link"],
        ["Mine", undefined],
      ],
    );
  });
});

// The link stays usable for everyone who has it, so one visitor cannot close the page for the rest.
test("a review link sends feedback but never ends the review", async () => {
  await withServer({}, async ({ open, gatePort, local }) => {
    const page = await open("plan.html");
    const gate = await gatePort();
    const { review, cookie } = await visit(gate, page.remote_url);
    const headers = { cookie, origin: PUBLIC_ORIGIN };
    const hiddenIn = (html, id) => new RegExp(`<button[^>]* id="${id}"[^>]* hidden[ >]`).test(html);
    const own = (await local(`/session/${page.key}`)).text;
    for (const id of ["sendAndEnd", "end"]) {
      assert.equal(hiddenIn(review.text, id), true, `${id} by link`);
      assert.equal(hiddenIn(own, id), false, `${id} on this machine`);
    }

    const refused = await send(gate, `/api/${page.key}/end`, { method: "POST", headers, body: {} });
    assert.equal(refused.status, 403);
    assert.match(refused.json().error, /machine that runs Folio/);

    // A tab opened before this rule still has the button: its words arrive, the page stays open.
    for (const flag of ["endSession", "end_session"]) {
      const sent = await send(gate, `/api/${page.key}/prompts`, {
        method: "POST",
        headers,
        body: { prompts: [{ uid: "1", prompt: `Sent with ${flag}`, tag: "message" }], [flag]: true },
      });
      assert.equal(sent.status, 200, sent.text);
      const polled = (await local(`/api/poll?file=${encodeURIComponent(page.file)}&timeoutMs=1000`)).json();
      assert.deepEqual(
        polled.prompts.map((prompt) => prompt.prompt),
        [`Sent with ${flag}`],
      );
      assert.notEqual(polled.session_ended, true);
    }
    assert.equal((await visit(gate, page.remote_url)).data.initialEnded, false);

    // On this machine the reviewer still ends it.
    assert.equal((await local(`/api/${page.key}/end`, { method: "POST", body: {} })).status, 200);
    assert.equal((await visit(gate, page.remote_url)).data.initialEnded, true);
  });
});

test("opening a link brings back a page its agent ended, not one the reviewer ended on this machine", async () => {
  await withServer({}, async ({ open, gatePort, local }) => {
    const page = await open("plan.html");
    const gate = await gatePort();
    const post = async (cookie) =>
      send(gate, `/api/${page.key}/prompts`, {
        method: "POST",
        headers: { cookie, origin: PUBLIC_ORIGIN },
        body: { prompts: [{ uid: "1", prompt: "One more thing", tag: "message" }] },
      });
    const endedHere = async () => sessionData((await local(`/session/${page.key}`)).text).initialEnded;

    await local("/api/end", { method: "POST", body: { file: page.file } });
    // A chat app reading the link for its preview is not a visit.
    assert.equal((await send(gate, linkPath(page.remote_url))).status, 200);
    assert.equal(await endedHere(), true);

    const back = await visit(gate, page.remote_url);
    assert.equal(back.data.initialEnded, false);
    assert.equal(await endedHere(), false);
    assert.equal((await post(back.cookie)).status, 200);
    const polled = (await local(`/api/poll?file=${encodeURIComponent(page.file)}&timeoutMs=1000`)).json();
    assert.deepEqual(
      polled.prompts.map((prompt) => prompt.prompt),
      ["One more thing"],
    );

    await local(`/api/${page.key}/end`, { method: "POST", body: {} });
    const closed = await visit(gate, page.remote_url);
    assert.equal(closed.data.initialEnded, true);
    assert.equal((await post(closed.cookie)).status, 409);
  });
});

test("a page ended for being idle comes back with its conversation, its owner and nothing marked ended", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "folio-remote-store-"));
  try {
    const file = path.join(dir, "plan.html");
    await writeFile(file, "<!doctype html><title>Plan</title>");
    const store = new SessionStore(path.join(dir, "state.json"));
    const { key } = await store.upsertSession(file, "http://127.0.0.1/x", { ownerSessionId: "owner-1" });
    await store.queuePrompts(key, { prompts: [{ uid: "1", prompt: "Kept", tag: "message" }] });
    await store.takeFeedback(key);
    assert.equal(await store.reopenAgentEnded(key), null, "an open page is left alone");
    assert.equal((await store.endStaleSessions(1, { now: Date.now() + 60_000 })).length, 1);

    const back = await store.reopenAgentEnded(key);
    assert.equal(back.status, "open");
    for (const mark of ["ended_by", "ended_reason", "ended_at"]) assert.equal(mark in back, false, mark);
    assert.equal(back.owner_session_id, "owner-1");
    assert.equal(back.chat[0].text, "Kept");
    // The round it was ended in is over, as after any reopening.
    assert.equal(back.closed_delivery_seq, back.delivery_seq);
    // It counts as used now, so the next sweep does not end it again.
    assert.equal((await store.endStaleSessions(60_000)).length, 0);

    await store.endSession(key, "user");
    assert.equal(await store.reopenAgentEnded(key), null);
    assert.equal(await store.reopenAgentEnded("0".repeat(16)), null);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 10 });
  }
});

test("a request needs the page's own live link, and only reaches what a review needs", async () => {
  await withServer({}, async ({ open, gatePort, server }) => {
    const mine = await open("mine.html");
    const other = await open("other.html", "<!doctype html><title>Other</title><body>private</body>");
    const gate = await gatePort();
    const { cookie, review } = await visit(gate, mine.remote_url);
    const token = linkPath(mine.remote_url).slice("/r/".length);

    // No list, no other page, no guessed or altered link.
    const closed = ["/", `/session/${mine.key}`, `/session/${other.key}`, "/r/", `/r/${mine.key}${"0".repeat(32)}`];
    closed.push(`/r/${other.key}${token.slice(16)}`, `/r/${token}/review/x`, `/r/${token.toUpperCase()}`);
    for (const requestPath of closed) {
      const refused = await send(gate, requestPath, { headers: { cookie } });
      assert.equal(refused.status, 404, requestPath);
      assert.doesNotMatch(refused.text, /other\.html|private/i);
    }
    assert.equal((await send(gate, `/api/${other.key}/export`, { headers: { cookie } })).status, 401);
    for (const key of [mine.key, other.key]) {
      assert.equal((await send(gate, `/artifact/${key}/index.html`, { headers: { cookie } })).status, 404);
    }
    assert.equal((await send(gate, `/api/${mine.key}/export`)).status, 401);
    // One page's read-only address does not open another page's files.
    const assetToken = frameOf(review.text).split("/")[2];
    assert.notEqual(assetToken, token);
    assert.equal((await send(gate, `/a/${assetToken}/artifact/${other.key}/index.html`)).status, 404);
    assert.equal((await send(gate, `/r/${assetToken}`)).status, 404);

    // The CLI's control routes, the poll above all, do not exist here.
    /** @type {[string, string, any?][]} */
    const control = [
      ["POST", "/shutdown", {}],
      ["POST", "/api/sessions", { file: mine.file }],
      ["GET", `/api/poll?file=${encodeURIComponent(mine.file)}&timeoutMs=1`],
      ["POST", `/api/${mine.key}/ack`, { delivery_id: "x" }],
      ["POST", `/api/${mine.key}/agent-reply`, { text: "x" }],
      ["POST", "/api/agent-session", {}],
      ["GET", "/api/agent-wait?session_id=x"],
      ["POST", "/api/end", { file: mine.file }],
      ["GET", "/api/remote"],
      ["POST", "/api/remote/reset", { all: true }],
    ];
    for (const [method, requestPath, body] of control) {
      const refused = await send(gate, requestPath, { method, body, headers: { cookie, origin: PUBLIC_ORIGIN } });
      assert.equal(refused.status, 404, `${method} ${requestPath}`);
    }
    for (const [method, action] of [
      ["POST", "share"],
      ["PUT", "drafts"],
      ["POST", "artifact-failures"],
    ]) {
      const refused = await send(gate, `/api/${mine.key}/${action}`, {
        method,
        body: { tab: "t", seq: 1, queue: [] },
        headers: { cookie, origin: PUBLIC_ORIGIN },
      });
      assert.equal(refused.status, 403, action);
    }

    // Another site cannot send with this browser's cookie, and neither can a request that names none.
    for (const headers of [{ cookie, origin: "https://evil.example" }, { cookie }, { cookie, origin: "null" }]) {
      const refused = await send(gate, `/api/${mine.key}/prompts`, {
        method: "POST",
        headers,
        body: { prompts: [{ prompt: "x", tag: "message" }] },
      });
      assert.equal(refused.status, 403, JSON.stringify(headers));
    }

    // Another name, and request lines a proxy should never forward.
    assert.equal((await send(gate, linkPath(mine.remote_url), { host: "127.0.0.1:4388" })).status, 421);
    for (const requestPath of ["//evil.example/x", `http://127.0.0.1:${server.port}/`, "/a\\b", "/x#y"]) {
      assert.equal((await send(gate, requestPath, { headers: { cookie } })).status, 400, requestPath);
    }

    // Outside, the health answer names nothing about this machine.
    assert.deepEqual((await send(gate, "/health")).json(), { ok: true, app: "folio-axi" });
  });
});

test("live events need the page's link and this site's origin", async () => {
  await withServer({}, async ({ open, gatePort }) => {
    const mine = await open("mine.html");
    const other = await open("other.html");
    const gate = await gatePort();
    const { cookie } = await visit(gate, mine.remote_url);
    const accepted = await upgrade(gate, `/events/${mine.key}`, { cookie, origin: PUBLIC_ORIGIN });
    assert.equal(accepted.status, 101);
    accepted.socket.destroy();
    for (const [requestPath, headers] of [
      [`/events/${mine.key}`, { origin: PUBLIC_ORIGIN }],
      [`/events/${mine.key}`, { cookie, origin: "https://evil.example" }],
      [`/events/${mine.key}`, { cookie }],
      [`/events/${other.key}`, { cookie, origin: PUBLIC_ORIGIN }],
    ]) {
      const refused = await upgrade(gate, requestPath, headers);
      assert.equal(refused.status, 403, `${requestPath} ${JSON.stringify(headers)}`);
      refused.socket.destroy();
    }
  });
});

test("a malformed cookie is only a refusal, on a request and on an upgrade", async () => {
  await withServer({}, async ({ open, gatePort, local }) => {
    const page = await open("plan.html");
    const gate = await gatePort();
    // 48 characters as the server reads the header, 49 bytes as UTF-8.
    const cookie = `__Secure-folio-link=${page.key}${"0".repeat(31)}${String.fromCharCode(233)}`;
    const headers = { cookie, origin: PUBLIC_ORIGIN };
    assert.equal((await send(gate, `/api/${page.key}/export`, { headers })).status, 401);
    const refused = await upgrade(gate, `/events/${page.key}`, headers);
    assert.equal(refused.status, 403);
    refused.socket.resetAndDestroy();
    assert.equal((await local("/api/remote")).json().status, "on");
  });
});

test("a link holder names no file on this machine, and is told of none", async () => {
  await withServer({}, async ({ open, gatePort, local, state, dir }) => {
    const page = await open("plan.html", '<!doctype html><title>P</title><pre class="mermaid">graph TD; A-->B</pre>');
    const gate = await gatePort();
    const { cookie } = await visit(gate, page.remote_url);
    const post = (action, body) =>
      send(gate, `/api/${page.key}/${action}`, { method: "POST", headers: { cookie, origin: PUBLIC_ORIGIN }, body });
    const files = await post("whiteboard/0/feedback-files", {
      scene: { elements: [] },
      pngDataUrl: `data:image/png;base64,${Buffer.from("png").toString("base64")}`,
    });
    assert.deepEqual(files.json(), { scene_path: "0.excalidraw", preview_path: "0.png" });

    const secret = path.join(dir, "secret.txt");
    const target = { type: "excalidraw-scene", diagramIndex: 0, scenePath: secret, previewPath: "" };
    const sent = await post("prompts", {
      prompts: [
        { prompt: "edited", tag: "whiteboard", target },
        {
          prompt: "other shape",
          tag: "whiteboard",
          target: { type: "text-range", scenePath: secret, previewPath: secret },
        },
      ],
    });
    assert.equal(sent.status, 200, sent.text);
    const polled = (await local(`/api/poll?file=${encodeURIComponent(page.file)}&timeoutMs=1000`)).json();
    assert.equal(polled.prompts.length, 2);
    assert.ok(!JSON.stringify(polled).includes("secret.txt"), JSON.stringify(polled.prompts));
    assert.equal(path.basename(polled.prompts[0].target.scenePath), "0.excalidraw");
    assert.ok(polled.prompts[0].target.scenePath.startsWith(state));

    const png = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
      "base64",
    );
    const uploaded = await new Promise((resolve, reject) => {
      const request = httpRequest(
        {
          host: "127.0.0.1",
          port: gate,
          path: `/api/${page.key}/attachments`,
          method: "POST",
          headers: { host: PUBLIC_HOST, cookie, origin: PUBLIC_ORIGIN, "content-length": png.length },
        },
        (response) => {
          let text = "";
          response.on("data", (chunk) => (text += chunk));
          response.on("end", () => resolve({ status: response.statusCode, text }));
        },
      );
      request.on("error", reject);
      request.end(png);
    });
    assert.equal(uploaded.status, 200, uploaded.text);
    const { attachment } = JSON.parse(uploaded.text);
    assert.match(attachment.id, /./);
    assert.equal("path" in attachment, false, uploaded.text);

    // What was sent comes back in the conversation, in the answer and on the next load of the page.
    const more = await post("prompts", {
      prompts: [
        { prompt: "with a picture", tag: "message", attachments: [{ id: attachment.id }] },
        { prompt: "edited again", tag: "whiteboard", target },
      ],
    });
    assert.equal(more.status, 200, more.text);
    const { review } = await visit(gate, page.remote_url);
    assert.ok(review.text.includes("with a picture"));
    const inside = [state, dir].flatMap((folder) => [
      folder,
      folder.replaceAll("\\", "\\\\"),
      folder.replaceAll("\\", "/"),
    ]);
    for (const [name, text] of Object.entries({ sent: sent.text, more: more.text, review: review.text })) {
      for (const folder of inside) assert.ok(!text.includes(folder), `${name} names ${folder}`);
    }
  });
});

test("the conversation a link holder reads leaves out where whiteboard files are", async () => {
  await withServer({}, async ({ open, gatePort, local, state, server }) => {
    const page = await open("plan.html");
    const gate = await gatePort();
    const origin = `http://127.0.0.1:${server.port}`;
    const here = (action, body) => local(`/api/${page.key}/${action}`, { method: "POST", headers: { origin }, body });
    const files = (
      await here("whiteboard/0/feedback-files", {
        scene: { elements: [] },
        pngDataUrl: `data:image/png;base64,${Buffer.from("png").toString("base64")}`,
      })
    ).json();
    assert.ok(files.scene_path.startsWith(state));
    const prompt = `move this box\n\nWhiteboard edits to diagram 1:\n1 moved\n\nEdited scene JSON: ${files.scene_path}\nPNG preview: ${files.preview_path}`;
    const target = { type: "excalidraw-scene", diagramIndex: 0, scenePath: files.scene_path, previewPath: "" };
    const sent = await here("prompts", { prompts: [{ prompt, tag: "whiteboard", target }] });
    assert.equal(sent.status, 200, sent.text);
    const note = sent.json().chat[0].note_id;
    assert.equal((await here("prompts", { prompts: [{ prompt: "and this", reply_to: note }] })).status, 200);

    const { review, data, cookie } = await visit(gate, page.remote_url);
    const socket = new WebSocket(`ws://127.0.0.1:${gate}/events/${page.key}`, {
      headers: { host: PUBLIC_HOST, cookie, origin: PUBLIC_ORIGIN },
    });
    const syncs = [];
    let arrived = () => {};
    socket.on("message", (message) => {
      const event = JSON.parse(String(message));
      if (event.type !== "chat-sync") return;
      syncs.push(event.data);
      arrived();
    });
    const syncCount = async (count) => {
      while (syncs.length < count) await new Promise((resolve) => (arrived = () => resolve(undefined)));
    };
    try {
      await syncCount(1);
      const answered = await send(gate, `/api/${page.key}/prompts`, {
        method: "POST",
        headers: { cookie, origin: PUBLIC_ORIGIN },
        body: { prompts: [{ prompt: "thanks", tag: "message" }] },
      });
      assert.equal(answered.status, 200, answered.text);
      await syncCount(2);
      const outputs = {
        page: data.initialChat,
        first: syncs[0].chat,
        live: syncs[1].chat,
        answer: answered.json().chat,
      };
      for (const [name, chat] of Object.entries(outputs)) {
        assert.match(chat[0].text, /^move this box[^]*1 moved$/, name);
        assert.match(chat[1].anchor.excerpt, /^move this box/, name);
        assert.ok(!JSON.stringify(chat).includes(path.basename(path.dirname(state))), name);
      }
      assert.ok(!review.text.includes(JSON.stringify(state).slice(1, -1)));
    } finally {
      socket.terminate();
    }

    const stored = sessionData((await local(`/session/${page.key}`)).text);
    assert.equal(stored.initialChat[0].text, prompt, "copied into a new agent session on this machine");
    const polled = (await local(`/api/poll?file=${encodeURIComponent(page.file)}&timeoutMs=1000`)).json();
    assert.equal(polled.prompts[0].prompt, prompt);
    assert.equal(polled.prompts[0].target.scenePath, files.scene_path);
  });
});

test("a link holder sees the page's name, not where it lives or what another tab has not sent", async () => {
  await withServer({}, async ({ open, gatePort, local, dir }) => {
    const page = await open("private-folder/plan.html");
    const saved = await local(`/api/${page.key}/drafts`, {
      method: "PUT",
      headers: { origin: `http://127.0.0.1:${new URL(page.url).port}` },
      body: { tab: "tab-1", seq: 1, queue: [{ prompt: "half a thought", tag: "message", prompt_id: "p-1" }] },
    });
    assert.equal(saved.status, 200, saved.text);
    assert.match((await local(`/session/${page.key}`)).text, /half a thought/);

    const { review, data } = await visit(await gatePort(), page.remote_url);
    assert.equal(data.file, "plan.html");
    assert.equal(data.project.path, "");
    assert.deepEqual(data.initialDrafts, []);
    assert.doesNotMatch(review.text, /half a thought/);
    for (const text of [dir, dir.replaceAll("\\", "/"), dir.replaceAll("\\", "\\\\")]) {
      assert.ok(!review.text.includes(text), text);
    }
    assert.match(review.text, /Unsent notes stay in this browser tab until you send them\./);
    assert.match(review.text, /id="shareArtifact" type="button" hidden/);
  });
});

test("beside the page, only what it draws with or points at is served", async () => {
  await withServer({}, async ({ dir, open, gatePort }) => {
    const page = await open(
      "reports/plan.html",
      '<!doctype html><title>P</title><link rel="stylesheet" href="look.css"><a href="data/figures.csv?v=1">data</a><a href="other.html">x</a>',
    );
    const reports = path.join(dir, "reports");
    await mkdir(path.join(reports, "data"));
    for (const name of [
      "look.css",
      "bundle.js.map",
      "data/figures.csv",
      "data/salaries.csv",
      "other.html",
      ".env",
      "notes.md",
    ]) {
      await writeFile(path.join(reports, name), "content of " + name);
    }
    const gate = await gatePort();
    const { review } = await visit(gate, page.remote_url);
    const base = frameOf(review.text).replace(/index\.html$/, "");
    const statuses = {};
    for (const name of [
      "look.css",
      "bundle.js.map",
      "data/figures.csv",
      "data/salaries.csv",
      "other.html",
      "plan.html",
      ".env",
      "notes.md",
      "notes.md::$DATA",
      "look.css%5C..%5Cnotes.md",
      "..%2Fstate%2Fstate.json",
      "../state/state.json",
    ]) {
      statuses[name] = (await send(gate, base + name)).status;
    }
    assert.deepEqual(statuses, {
      "look.css": 200,
      "bundle.js.map": 404,
      "data/figures.csv": 200,
      "data/salaries.csv": 404,
      "other.html": 404,
      "plan.html": 404,
      ".env": 404,
      "notes.md": 404,
      "notes.md::$DATA": 404,
      "look.css%5C..%5Cnotes.md": 404,
      "..%2Fstate%2Fstate.json": 404,
      "../state/state.json": 404,
    });
  });
});

test("a link survives a restart, and a reset ends it with everything opened from it", async () => {
  await withServer({}, async (context) => {
    const mine = await context.open("mine.html");
    const other = await context.open("other.html");
    await context.restart();
    const gate = await context.gatePort();
    const { cookie, review } = await visit(gate, mine.remote_url);
    const frame = frameOf(review.text);
    const events = await upgrade(gate, `/events/${mine.key}`, { cookie, origin: PUBLIC_ORIGIN });
    assert.equal(events.status, 101);
    const dropped = new Promise((resolve) => events.socket.once("close", resolve));

    const reset = (await context.local("/api/remote/reset", { method: "POST", body: { file: mine.file } })).json();
    assert.notEqual(reset.link, mine.remote_url);
    await dropped;
    assert.equal((await send(gate, linkPath(mine.remote_url))).status, 404);
    assert.equal((await send(gate, `/api/${mine.key}/export`, { headers: { cookie } })).status, 401);
    assert.equal((await send(gate, frame)).status, 404);
    assert.equal((await send(gate, linkPath(reset.link))).status, 200);
    assert.equal((await send(gate, linkPath(other.remote_url))).status, 200);

    await context.local("/api/remote/reset", { method: "POST", body: { all: true } });
    for (const link of [reset.link, other.remote_url]) {
      assert.equal((await send(gate, linkPath(link))).status, 404);
    }
    const stored = JSON.parse(await readFile(path.join(context.state, "remote-links.json"), "utf8"));
    assert.match(stored.secret, /^[0-9a-f]{64}$/);
    assert.doesNotMatch(await readFile(path.join(context.state, "state.json"), "utf8"), new RegExp(stored.secret));
  });
});

test("a page in an excluded folder has no link, and an older link to it stops working", async () => {
  await withServer({ env: {} }, async ({ state, local, open, gatePort }) => {
    const config = { remoteUrl: PUBLIC_ORIGIN, remoteListen: "127.0.0.1:0", remoteProxy: "127.0.0.1" };
    await writeFile(path.join(state, "config.json"), JSON.stringify(config));
    const held = await open(path.join("Private", "week", "plan.html"));
    const other = await open("private.html");
    let gate = await gatePort();
    const { cookie, review } = await visit(gate, held.remote_url);

    await writeFile(path.join(state, "config.json"), JSON.stringify({ ...config, remoteExclude: "private" }));
    assert.equal((await open(path.join("Private", "week", "plan.html"))).remote_url, undefined);
    assert.equal((await open("private.html")).remote_url, other.remote_url, "a file name is not a folder");
    const asked = (await local(`/api/remote?file=${encodeURIComponent(held.file)}`)).json();
    assert.equal(asked.link, undefined);
    assert.equal(asked.excluded, true);

    gate = await gatePort();
    const token = linkPath(held.remote_url);
    const headers = { cookie, origin: PUBLIC_ORIGIN };
    assert.equal((await send(gate, token)).status, 404);
    assert.equal((await send(gate, `${token}/review`)).status, 404);
    assert.equal((await send(gate, frameOf(review.text))).status, 404);
    assert.equal((await send(gate, `/api/${held.key}/export`, { headers })).status, 401);
    const events = await upgrade(gate, `/events/${held.key}`, headers);
    assert.equal(events.status, 403);
    events.socket.destroy();
    assert.equal((await visit(gate, other.remote_url)).review.status, 200);
    const reset = await local("/api/remote/reset", { method: "POST", body: { file: held.file } });
    assert.equal(reset.json().link, undefined);
  });
});

test("a folder name with spaces is excluded as one name", async () => {
  await withServer({ env: { ...ENV, FOLIO_AXI_REMOTE_EXCLUDE: "Khach hang, private" } }, async ({ open, local }) => {
    assert.equal((await open("Khach hang/plan.html")).remote_url, undefined);
    assert.equal((await open("private/plan.html")).remote_url, undefined);
    assert.match((await open("hang/plan.html")).remote_url, /\/r\//);
    assert.equal((await local("/api/remote")).json().exclude, "Khach hang, private");
  });
});

test("an excluded folder is matched in either Unicode form of its name", async () => {
  const name = "Kh\u00e1ch h\u00e0ng";
  for (const [setting, folder] of [
    [name.normalize("NFC"), name.normalize("NFD")],
    [name.normalize("NFD"), name.normalize("NFC")],
  ]) {
    await withServer({ env: { ...ENV, FOLIO_AXI_REMOTE_EXCLUDE: setting } }, async ({ open }) => {
      assert.equal((await open(`${folder}/plan.html`)).remote_url, undefined);
      assert.match((await open("other/plan.html")).remote_url, /\/r\//);
    });
  }
});

test("a not-found answer through the gate does not name this machine", async () => {
  await withServer({ serve: { linkHost: "my-pc.example.test" } }, async ({ local, gatePort, server }) => {
    const headers = { accept: "text/html" };
    const through = await send(await gatePort(), "/sdk.js", { headers });
    assert.equal(through.status, 404);
    const answer = JSON.stringify(through.headers) + through.text;
    for (const told of ["my-pc", "127.0.0.1", String(server.port)]) assert.ok(!answer.includes(told), told);
    const here = await local("/sdk.js", { headers });
    assert.equal(here.status, 404);
    assert.ok(here.text.includes(`http://my-pc.example.test:${server.port}/`));
  });
});

test("remoteExclude written as something other than text closes the gate", async () => {
  await withServer({ env: {} }, async ({ state, local, open }) => {
    const config = { remoteUrl: PUBLIC_ORIGIN, remoteListen: "127.0.0.1:0", remoteExclude: ["private"] };
    await writeFile(path.join(state, "config.json"), JSON.stringify(config));
    assert.equal((await open("private/plan.html")).remote_url, undefined);
    assert.match((await local("/api/remote")).json().problem, /remoteExclude/);
  });
});

test("a file in an excluded folder answers a link like a missing file", async () => {
  await withServer({ env: { ...ENV, FOLIO_AXI_REMOTE_EXCLUDE: "private" } }, async ({ dir, open, gatePort, local }) => {
    const page = await open(
      "reports/plan.html",
      '<!doctype html><title>P</title><link rel="stylesheet" href="Private/look.css"><a href="Private/figures.csv">d</a>',
    );
    const reports = path.join(dir, "reports");
    await mkdir(path.join(reports, "Private", "week"), { recursive: true });
    await mkdir(path.join(reports, "img"));
    const held = ["Private/look.css", "Private/figures.csv", "Private/week/shot.png", "Private/clip.mp4"];
    for (const name of [...held, "img/unused.png", "private.png"]) await writeFile(path.join(reports, name), name);
    // A junction needs no privilege on Windows; elsewhere the type is ignored.
    await symlink(path.join(reports, "Private"), path.join(reports, "alias"), "junction");

    const gate = await gatePort();
    const { review } = await visit(gate, page.remote_url);
    const base = frameOf(review.text).replace(/index\.html$/, "");
    const answer = async (name) => {
      const { status, headers, text } = await send(gate, base + name);
      return { status, type: headers["content-type"], text };
    };
    const missing = await answer("img/missing.png");
    assert.equal(missing.status, 404);
    assert.ok(!missing.text.includes(path.basename(dir)), missing.text);
    for (const name of [...held, "alias/week/shot.png", "Private/missing.png"]) {
      assert.deepEqual(await answer(name), missing, name);
    }
    for (const name of ["img/unused.png", "private.png"]) assert.equal((await answer(name)).status, 200, name);
    for (const name of held) {
      assert.equal((await local(`/artifact/${page.key}/${name}`)).text, name, "this machine still reads it");
    }
  });
});

test("an export through a link leaves out files in an excluded folder", async () => {
  await withServer({ env: { ...ENV, FOLIO_AXI_REMOTE_EXCLUDE: "private" } }, async ({ dir, open, gatePort, local }) => {
    const page = await open(
      "plan.html",
      '<!doctype html><title>P</title><link rel="stylesheet" href="private/held.css"><link rel="stylesheet" href="alias/held.css"><link rel="stylesheet" href="look.css"><body>hello</body>',
    );
    await mkdir(path.join(dir, "private"));
    await writeFile(path.join(dir, "private", "held.css"), ".held{color:red}");
    await writeFile(path.join(dir, "look.css"), ".look{color:blue}");
    await symlink(path.join(dir, "private"), path.join(dir, "alias"), "junction");
    const gate = await gatePort();
    const { cookie } = await visit(gate, page.remote_url);

    const through = await send(gate, `/api/${page.key}/export`, { headers: { cookie } });
    assert.equal(through.status, 200);
    assert.match(through.text, /\.look\{color:blue\}/);
    assert.doesNotMatch(through.text, /\.held/);
    assert.ok(!through.text.includes(path.basename(dir)));
    const here = await local(`/api/${page.key}/export`);
    assert.equal(here.text.split(".held{color:red}").length - 1, 2);
    const count = (response) => Number(response.headers["x-lavish-export-warning-count"]);
    assert.equal(count(through), count(here) + 2);
  });
});

test("links are handed out only to this machine's own programs", async () => {
  await withServer({}, async ({ open, local, server }) => {
    const page = await open("plan.html");
    const query = `/api/remote?file=${encodeURIComponent(page.file)}`;
    assert.equal((await local(query)).json().link, page.remote_url);
    assert.equal((await local("/api/remote?file=missing.html")).status, 404);
    for (const headers of [
      { referer: `http://127.0.0.1:${server.port}/session/${page.key}` },
      { "x-forwarded-for": "203.0.113.9" },
    ]) {
      assert.equal((await local(query, { headers })).status, 403, JSON.stringify(headers));
    }
  });
});

test("this machine controls links by the name its server was asked to listen on", async () => {
  const serveOptions = {
    hosts: ["127.0.0.1", "My-PC.example.test"],
    allowedHosts: ["proxy.example.test"],
    lookupHost: async (host) => [{ address: host === "My-PC.example.test" ? "127.0.0.1" : host, family: 4 }],
  };
  await withServer({ serve: serveOptions }, async ({ open, local, server }) => {
    const page = await open("plan.html");
    const host = `my-pc.example.test:${server.port}`;
    const query = `/api/remote?file=${encodeURIComponent(page.file)}`;
    const body = { file: page.file };
    assert.equal((await local(query, { host })).json().link, page.remote_url);
    assert.equal((await local("/api/sessions", { method: "POST", host, body })).json().remote_url, page.remote_url);
    const reset = await local("/api/remote/reset", { method: "POST", host, body });
    assert.equal(reset.status, 200, reset.text);

    assert.equal((await local(query, { host: `proxy.example.test:${server.port}` })).status, 403);
    for (const headers of [{ "x-forwarded-for": "203.0.113.9" }, { origin: `http://${host}` }]) {
      assert.equal((await local(query, { host, headers })).status, 403, JSON.stringify(headers));
    }
  });
});

const linkLocal = Object.entries(networkInterfaces())
  .flatMap(([name, entries]) => (entries || []).map((entry) => ({ name, ...entry })))
  .find((entry) => entry.family === "IPv6" && /^fe[89ab]/i.test(entry.address));

test(
  "this machine controls links when its name resolves to a link-local address",
  { skip: linkLocal ? false : "no link-local IPv6 address on this machine" },
  async () => {
    const zone = process.platform === "win32" ? linkLocal.scopeid : linkLocal.name;
    const address = `${linkLocal.address}%${zone}`;
    const serveOptions = {
      hosts: ["127.0.0.1", "my-pc.example.test"],
      lookupHost: async (host) => [
        host === "my-pc.example.test" ? { address, family: 6 } : { address: host, family: 4 },
      ],
    };
    await withServer({ serve: serveOptions }, async ({ open, local, server }) => {
      const page = await open("plan.html");
      const host = `my-pc.example.test:${server.port}`;
      const asked = await local(`/api/remote?file=${encodeURIComponent(page.file)}`, { host, address });
      assert.equal(asked.status, 200, asked.text);
      assert.equal(asked.json().link, page.remote_url);
    });
  },
);

test("a reset ends an event connection that is still being checked", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "folio-remote-links-"));
  const key = "0123456789abcdef";
  const links = createRemoteLinks(path.join(dir, "remote-links.json"));
  let checking;
  const reached = new Promise((resolve) => (checking = resolve));
  let release;
  const page = new Promise((resolve) => (release = () => resolve({ file: path.join(dir, "plan.html"), title: "P" })));
  const review = createRemoteReview({
    resolveAccess: () => resolveRemoteAccess({ ...ENV, FOLIO_AXI_REMOTE_EXCLUDE: "private" }),
    links,
    app: () => {},
    handleUpgrade: (_req, socket) => socket.end("HTTP/1.1 101 Switching Protocols\r\n\r\n"),
    findPage: () => {
      checking();
      return page;
    },
    onVisit: async () => {},
    localPort: () => 1,
  });
  try {
    await review.sync();
    const port = Number(String(review.status().listen).split(":").pop());
    const connect = () =>
      upgrade(port, `/events/${key}`, {
        cookie: `__Secure-folio-link=${links.linkToken(key)}`,
        origin: PUBLIC_ORIGIN,
      });
    const answer = connect().then(
      ({ status, socket }) => {
        socket.destroy();
        return status;
      },
      () => "cut off",
    );
    await reached;
    await review.reset(key);
    release();
    assert.equal(await answer, "cut off");
    const fresh = await connect();
    assert.equal(fresh.status, 101);
    fresh.socket.destroy();
  } finally {
    await review.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("a machine that is not the proxy is cut off, and the status says who it was", async () => {
  await withServer({ env: { ...ENV, FOLIO_AXI_REMOTE_PROXY: "192.0.2.10" } }, async ({ gatePort, local }) => {
    const gate = await gatePort();
    await assert.rejects(send(gate, "/health"));
    const status = (await local("/api/remote")).json();
    assert.equal(status.last_refused.reason, "not the configured proxy");
    assert.equal(status.last_refused.address, "127.0.0.1");
  });
});

test("a server that serves links does not stop for being idle", async () => {
  await withServer({ idleTimeoutMs: 60 }, async ({ open, gatePort }) => {
    const page = await open("plan.html");
    const gate = await gatePort();
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.equal((await send(gate, linkPath(page.remote_url))).status, 200);
  });
});

test("a taken port is reported and does not stop the server", async () => {
  await withServer({}, async ({ gatePort }) => {
    const taken = await gatePort();
    await withServer({ env: { ...ENV, FOLIO_AXI_REMOTE_LISTEN: `127.0.0.1:${taken}` } }, async ({ local, open }) => {
      const status = (await local("/api/remote")).json();
      assert.equal(status.status, "problem");
      assert.match(status.problem, /EADDRINUSE/);
      assert.equal((await open("plan.html")).remote_url, undefined);
    });
  });
});

test("an unreadable secret file gives new links instead of guessable ones", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "folio-remote-links-"));
  try {
    const file = path.join(dir, "remote-links.json");
    await writeFile(file, '{"secret":""}');
    const links = createRemoteLinks(file);
    const key = "0123456789abcdef";
    assert.equal(links.linkToken(key), "");
    assert.equal(links.keyForLink(""), "");
    assert.equal(links.keyForLink(key), "");
    await links.prepare();
    assert.equal(links.keyForLink(links.linkToken(key)), key);
    assert.equal(links.keyForLink(links.assetToken(key)), "");
    assert.equal(createRemoteLinks(file).linkToken(key), links.linkToken(key));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("resets that overlap all count", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "folio-remote-links-"));
  try {
    const file = path.join(dir, "remote-links.json");
    const links = createRemoteLinks(file);
    const [a, b, untouched] = ["a", "b", "c"].map((digit) => digit.repeat(16));
    const assertEnded = (tokens, round) => {
      for (const current of [links, createRemoteLinks(file)]) {
        for (const token of tokens) assert.equal(current.keyForLink(token), "", round);
      }
    };
    await Promise.all([links.prepare(), links.reset(a)]);
    assert.equal(createRemoteLinks(file).linkToken(a), links.linkToken(a));
    for (let round = 0; round < 10; round += 1) {
      let old = [links.linkToken(a), links.linkToken(b)];
      await Promise.all([links.reset(a), links.reset(b)]);
      assertEnded(old, `pages, round ${round}`);

      old = [a, b, untouched].map(links.linkToken);
      const both = [() => links.reset(a), () => links.resetAll()];
      if (round % 2) both.reverse();
      await Promise.all(both.map((start) => start()));
      assertEnded(old, `page and all, round ${round}`);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("the agent is told where the link is and how to treat what came through it", () => {
  const link = `${PUBLIC_ORIGIN}/r/${"a".repeat(48)}`;
  const opened = createOpenOutput({
    file: "/x/plan.html",
    url: "http://127.0.0.1:4388/session/k",
    status: "opened",
    remoteUrl: link,
  });
  assert.equal(opened.session.remote_url, link);
  assert.ok(opened.next_step.includes(`include the review link ${link}`));
  const plain = createOpenOutput({ file: "/x/plan.html", url: "http://127.0.0.1:4388/session/k", status: "opened" });
  assert.equal("remote_url" in plain.session, false);

  const batch = (via) => ({ status: "feedback", prompts: [{ uid: "1", prompt: "ok", ...(via ? { via } : {}) }] });
  for (const via of ["", "link"]) {
    const polled = createPollOutput({ file: "/x/plan.html", response: batch(via) });
    assert.equal(polled.next_step.includes(REVIEW_LINK_RULE), via === "link");
    const hooked = formatHookFeedback("/x/plan.html", batch(via));
    assert.equal(hooked.text.includes(REVIEW_LINK_RULE), via === "link");
  }
});
