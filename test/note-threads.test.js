import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";

process.env.FOLIO_AXI_HOST = "127.0.0.1";
process.env.FOLIO_AXI_LINK_HOST = "127.0.0.1";

import { VERSION } from "../src/cli.js";
import { formatHookFeedback } from "../src/hooks.js";
import { serve } from "../src/server.js";
import { canonicalFile, sessionKey, SessionStore } from "../src/session-store.js";

// Note threads (docs/reference.md): every note the reviewer sends gets a short id, the agent can
// answer one note with `--to <note>`, and the reviewer's answer inside a thread reaches the agent
// as a tag "reply" prompt naming the note it belongs to.

const CLI = fileURLToPath(new URL("../bin/folio-axi.js", import.meta.url));
const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));

async function withStore(run) {
  const dir = await mkdtemp(path.join(tmpdir(), "folio-threads-store-"));
  try {
    const artifact = path.join(dir, "artifact.html");
    await writeFile(artifact, "<h1>Hello</h1>");
    const store = new SessionStore(path.join(dir, "state.json"));
    const session = await store.upsertSession(artifact, "http://localhost:4387/session/test");
    await run({ store, key: session.key, artifact });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function withServer(fn) {
  const dir = await mkdtemp(path.join(tmpdir(), "folio-threads-"));
  const artifact = path.join(dir, "artifact.html");
  await writeFile(artifact, "<!doctype html><html><body><h2 id='a'>Rename me</h2></body></html>");
  const stateFile = path.join(dir, "state.json");
  // The CLI's own version, so a CLI run under test adopts this server instead of replacing it.
  const server = await serve({ port: 0, host: "127.0.0.1", stateFile, version: VERSION });
  const base = `http://127.0.0.1:${server.port}`;
  try {
    await fn({ dir, artifact, stateFile, base, port: server.port, store: new SessionStore(stateFile) });
  } finally {
    await server.close();
    // Windows can hold the watched folder for a moment after the watcher closes.
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

function heading(prompt) {
  return { uid: "", prompt, selector: "h2#a", tag: "h2", text: "Rename me" };
}

function message(prompt) {
  return { uid: "", prompt, selector: "", tag: "message", text: "Freeform message" };
}

function threadAnswer(prompt, replyTo) {
  return { uid: "", prompt, selector: "", tag: "reply", text: "", reply_to: replyTo };
}

async function open(base, artifact, ownerSessionId) {
  const res = await fetch(`${base}/api/sessions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ file: artifact, ...(ownerSessionId ? { owner_session_id: ownerSessionId } : {}) }),
  });
  assert.equal(res.status, 200);
  return res.json();
}

async function send(base, key, prompts, extra = {}) {
  const res = await fetch(`${base}/api/${key}/prompts`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: base },
    body: JSON.stringify({ prompts, ...extra }),
  });
  return res;
}

function poll(base, artifact, params = {}, init = {}) {
  const query = new URLSearchParams({ file: artifact, timeoutMs: "0", ...params });
  return fetch(`${base}/api/poll?${query}`, init);
}

function agentReply(base, key, body) {
  return fetch(`${base}/api/${key}/agent-reply`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

async function liveEvents(base, key) {
  const socket = new WebSocket(`${base.replace(/^http/, "ws")}/events/${key}`, { origin: base });
  const seen = [];
  socket.on("message", (data) => seen.push(JSON.parse(String(data))));
  await once(socket, "open");
  return {
    seen,
    async waitFor(predicate, label) {
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline) {
        const found = seen.find(predicate);
        if (found) return found;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      throw new Error(`timed out waiting for ${label}`);
    },
    close() {
      socket.close();
    },
  };
}

function runCli(args, env) {
  const child = spawn(process.execPath, [CLI, ...args], { cwd: REPO_ROOT, env, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => (stdout += chunk));
  child.stderr.on("data", (chunk) => (stderr += chunk));
  return new Promise((resolve) => child.on("close", (status) => resolve({ status, stdout, stderr })));
}

function cliEnv(dir, port) {
  /** @type {Record<string, string | undefined>} */
  const env = {
    ...process.env,
    // The server under test keeps state.json in `dir`, so the CLI treats it as its own server.
    FOLIO_AXI_STATE_DIR: dir,
    FOLIO_AXI_PORT: String(port),
    FOLIO_AXI_HOST: "127.0.0.1",
    FOLIO_AXI_LINK_HOST: "127.0.0.1",
    FOLIO_AXI_NO_OPEN: "1",
  };
  delete env.FOLIO_SESSION_ID;
  return env;
}

test("every note that enters the transcript gets the next note id, kept across a reopen", async () => {
  await withStore(async ({ store, key, artifact }) => {
    await store.queuePrompts(key, { prompts: [heading("Rename it"), message("Also the footer")] });
    // A note id the client made up is never kept: the server numbers notes.
    await store.queuePrompts(key, { prompts: [{ ...message("Third"), note: "n500" }] });
    const queued = await store.findByKey(key);
    assert.deepEqual(
      queued.chat.map((entry) => entry.note_id),
      ["n1", "n2", "n3"],
    );
    const taken = await store.takeFeedback(key);
    assert.deepEqual(
      taken.prompts.map((prompt) => [prompt.note, prompt.prompt]),
      [
        ["n1", "Rename it"],
        ["n2", "Also the footer"],
        ["n3", "Third"],
      ],
    );

    await store.endSession(key, "agent");
    await store.upsertSession(artifact, "http://localhost:4387/session/test");
    await store.queuePrompts(key, { prompts: [message("After the reopen")] });
    assert.equal((await store.findByKey(key)).chat.at(-1).note_id, "n4");
  });
});

test("a thread answer names its note's thread, quotes the note, and points at the note's element", async () => {
  await withStore(async ({ store, key }) => {
    await store.queuePrompts(key, { prompts: [heading("Rename the heading")] });
    await store.queuePrompts(key, {
      prompts: [{ ...threadAnswer("Shorter, please", "n1"), text: "made up", selector: "body", target: { x: 1 } }],
    });
    // Answering a thread answer stays in the same thread: threads are one level deep.
    await store.queuePrompts(key, { prompts: [threadAnswer("And keep the icon", "2")] });
    // A note that is not on the page leaves a plain reply, not a thread.
    await store.queuePrompts(key, { prompts: [threadAnswer("Lost", "n99")] });

    const { prompts, chat } = await store.findByKey(key);
    assert.deepEqual(prompts.slice(1), [
      {
        note: "n2",
        reply_to: "n1",
        uid: "",
        prompt: "Shorter, please",
        selector: "h2#a",
        tag: "reply",
        text: "Rename the heading",
      },
      {
        note: "n3",
        reply_to: "n1",
        uid: "",
        prompt: "And keep the icon",
        selector: "h2#a",
        tag: "reply",
        text: "Rename the heading",
      },
      { note: "n4", uid: "", prompt: "Lost", selector: "", tag: "reply", text: "" },
    ]);
    assert.deepEqual(
      chat.map((entry) => [entry.note_id, entry.kind, entry.reply_to]),
      [
        ["n1", "annotation", undefined],
        ["n2", "reply", "n1"],
        ["n3", "reply", "n1"],
        ["n4", "reply", undefined],
      ],
    );
    assert.deepEqual(chat[1].anchor, {
      kind: "reply",
      label: "reply",
      excerpt: "Rename the heading",
      selector: "h2#a",
    });
  });
});

test("a restored batch keeps its note ids and mints none", async () => {
  await withStore(async ({ store, key }) => {
    await store.queuePrompts(key, { prompts: [heading("First")] });
    await store.queuePrompts(key, { prompts: [threadAnswer("More", "n1")] });
    const taken = await store.takeFeedback(key);
    await store.queuePrompts(
      key,
      { prompts: taken.prompts, dom_snapshot: taken.dom_snapshot, delivery_seq: taken.delivery_seq },
      { restore: true },
    );
    const again = await store.takeFeedback(key);
    assert.deepEqual(again.prompts, taken.prompts);
    // Poll prints fields in stored order: the note id and its thread still lead after a restore.
    assert.deepEqual(again.prompts.map(Object.keys), taken.prompts.map(Object.keys));
    assert.deepEqual(Object.keys(again.prompts[1]).slice(0, 2), ["note", "reply_to"]);
    await store.queuePrompts(key, { prompts: [message("Next")] });
    assert.equal((await store.findByKey(key)).chat.at(-1).note_id, "n3");
  });
});

// An older Folio (0.4.0) rewrites a session field by field and drops the counter it does not know.
// The ids already handed out are still in the transcript and the pending prompts, and they decide.
test("a page whose note counter was lost never hands out an id it already used", async () => {
  await withStore(async ({ store, key }) => {
    /** @param {(session: any) => void} [change] */
    const dropCounter = async (change = () => {}) => {
      const state = JSON.parse(await readFile(store.file, "utf8"));
      delete state.sessions[key].note_seq;
      change(state.sessions[key]);
      await writeFile(store.file, JSON.stringify(state));
    };
    await store.queuePrompts(key, { prompts: [heading("Rename"), message("Footer")] });
    await dropCounter();
    await store.queuePrompts(key, { prompts: [message("After the old CLI")] });
    assert.equal((await store.findByKey(key)).chat.at(-1).note_id, "n3");

    // The transcript lost its oldest entries too: the notes still waiting for the agent count.
    await dropCounter((session) => {
      session.chat = [];
    });
    await store.queuePrompts(key, { prompts: [message("After the trim")] });
    assert.equal((await store.findByKey(key)).chat.at(-1).note_id, "n4");
  });
});

test("a targeted agent reply joins that note's thread and marks only that thread done", async () => {
  await withStore(async ({ store, key }) => {
    await store.queuePrompts(key, { prompts: [heading("Rename"), message("Footer")] });
    await store.takeFeedback(key);

    const session = await store.addAgentReply(key, "Renamed it.", { replyTo: "n1" });
    assert.deepEqual(
      { role: session.chat.at(-1).role, text: session.chat.at(-1).text, reply_to: session.chat.at(-1).reply_to },
      { role: "agent", text: "Renamed it.", reply_to: "n1" },
    );
    assert.deepEqual(
      session.chat.filter((entry) => entry.role === "user").map((entry) => Boolean(entry.done_at)),
      [true, false],
    );

    const before = await store.findByKey(key);
    const refused = await store.addAgentReply(key, "Nowhere.", { replyTo: "n9" });
    assert.equal(refused.note_not_found, true);
    const after = await store.findByKey(key);
    assert.deepEqual(after.chat, before.chat, "a reply to a missing note writes nothing");
    assert.equal(after.chat_revision, before.chat_revision);
  });
});

test("poll prompts carry note ids and an agent reply can answer one note's thread", async () => {
  await withServer(async ({ base, artifact, store }) => {
    const { key } = await open(base, artifact);
    assert.equal((await send(base, key, [heading("Rename"), message("Footer")])).status, 200);
    const feedback = await poll(base, artifact).then((res) => res.json());
    assert.deepEqual(
      feedback.prompts.map((prompt) => prompt.note),
      ["n1", "n2"],
    );

    const live = await liveEvents(base, key);
    try {
      const sent = await agentReply(base, key, { text: "Renamed **it**.", reply_to: "1" });
      assert.equal(sent.status, 200);
      assert.deepEqual(await sent.json(), { status: "sent", reply_to: "n1", unanswered: ["n2"] });
      const event = await live.waitFor((message) => message.type === "agent-reply", "agent-reply event");
      assert.equal(event.data.reply_to, "n1");
      assert.match(event.data.html, /<strong>it<\/strong>/);
    } finally {
      live.close();
    }

    const chat = (await store.findByKey(key)).chat;
    assert.deepEqual(
      chat.map((entry) => [entry.role, entry.note_id, entry.reply_to, Boolean(entry.done_at)]),
      [
        ["user", "n1", undefined, true],
        ["user", "n2", undefined, false],
        ["agent", undefined, "n1", false],
      ],
    );

    // The reviewer answers inside that thread; the agent gets it as a reply naming the note.
    assert.equal((await send(base, key, [threadAnswer("Shorter, please", "n1")])).status, 200);
    const answer = await poll(base, artifact).then((res) => res.json());
    assert.deepEqual(answer.prompts, [
      {
        note: "n3",
        reply_to: "n1",
        uid: "",
        prompt: "Shorter, please",
        selector: "h2#a",
        tag: "reply",
        text: "Rename",
      },
    ]);
  });
});

test("a reply aimed at a missing or malformed note is refused and writes nothing", async () => {
  await withServer(async ({ base, artifact, store }) => {
    const { key } = await open(base, artifact);
    await send(base, key, [message("Hello")]);
    const before = await store.findByKey(key);

    const missing = await agentReply(base, key, { text: "x", reply_to: "n9" });
    assert.equal(missing.status, 404);
    assert.equal((await missing.json()).code, "NOTE_NOT_FOUND");

    const malformed = await agentReply(base, key, { text: "x", reply_to: "the first one" });
    assert.equal(malformed.status, 400);
    assert.equal((await malformed.json()).code, "VALIDATION_ERROR");

    const viaPoll = await poll(
      base,
      artifact,
      {},
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ agent_reply: "x", reply_to: "n9" }),
      },
    );
    assert.equal(viaPoll.status, 404);
    assert.equal((await viaPoll.json()).code, "NOTE_NOT_FOUND");

    const takeoverOnly = await poll(
      base,
      artifact,
      { takeover: "1" },
      { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ reply_to: "n1" }) },
    );
    assert.equal(takeoverOnly.status, 400);

    const after = await store.findByKey(key);
    assert.deepEqual(after.chat, before.chat);
    // The refused poll left no listener behind, so the next poll takes the feedback.
    const next = await poll(base, artifact).then((res) => res.json());
    assert.equal(next.status, "feedback");
  });
});

test("a poll's targeted reply lands in the thread and NOT_OWNER still refuses a foreign session", async () => {
  await withServer(async ({ base, artifact, store }) => {
    const { key } = await open(base, artifact, "sess-a");
    await send(base, key, [heading("Rename")]);
    await poll(base, artifact, { session_id: "sess-a" }).then((res) => res.json());

    const foreign = await poll(
      base,
      artifact,
      { session_id: "sess-b" },
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ agent_reply: "Mine now", reply_to: "n1" }),
      },
    );
    assert.equal(foreign.status, 409);
    assert.equal((await foreign.json()).code, "NOT_OWNER");
    assert.equal((await store.findByKey(key)).chat.length, 1, "a refused poll posts no reply");

    const owner = await poll(
      base,
      artifact,
      { session_id: "sess-a" },
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ agent_reply: "Renamed.", reply_to: "n1" }),
      },
    );
    assert.equal(owner.status, 200);
    const chat = (await store.findByKey(key)).chat;
    assert.deepEqual(
      { text: chat.at(-1).text, reply_to: chat.at(-1).reply_to, done: Boolean(chat[0].done_at) },
      { text: "Renamed.", reply_to: "n1", done: true },
    );
  });
});

test("a targeted reply keeps Working until every delivered note has an answer", async () => {
  await withServer(async ({ base, artifact }) => {
    const { key } = await open(base, artifact);
    await send(base, key, [heading("Rename"), message("Footer")]);
    const live = await liveEvents(base, key);
    try {
      await poll(base, artifact).then((res) => res.json());
      await live.waitFor(
        (message) => message.type === "agent-presence" && message.data.state === "working",
        "working presence",
      );
      const presences = () => live.seen.filter((message) => message.type === "agent-presence").length;

      const first = await agentReply(base, key, { text: "Renamed.", reply_to: "n1" });
      assert.deepEqual(await first.json(), { status: "sent", reply_to: "n1", unanswered: ["n2"] });
      const afterFirst = presences();
      await new Promise((resolve) => setTimeout(resolve, 100));
      assert.equal(presences(), afterFirst, "one note is still unanswered, so presence stays Working");

      const second = await agentReply(base, key, { text: "Left the footer: it is generated.", reply_to: "n2" });
      assert.deepEqual(await second.json(), { status: "sent", reply_to: "n2", unanswered: [] });
      await live.waitFor(
        (message) => message.type === "agent-presence" && message.data.state === "waiting",
        "waiting presence",
      );
    } finally {
      live.close();
    }
  });
});

test("targeted replies follow the ended-session rules of any reply", async () => {
  await withServer(async ({ base, artifact, store }) => {
    const { key } = await open(base, artifact);
    // A review tab stays connected, as it does when the reviewer presses Send & End: with nothing
    // connected the server stops once its last page ends.
    const tab = await liveEvents(base, key);
    try {
      await send(base, key, [heading("Rename")], { endSession: true });
      const final = await poll(base, artifact).then((res) => res.json());
      assert.equal(final.prompts[0].note, "n1");

      const userEnded = await agentReply(base, key, { text: "Renamed.", reply_to: "n1" });
      assert.equal(userEnded.status, 200);
      assert.deepEqual(await userEnded.json(), {
        status: "sent",
        reply_to: "n1",
        unanswered: [],
        session_ended: true,
        ended_by: "user",
      });
      assert.equal((await store.findByKey(key)).status, "ended");
      const lateAnswer = await send(base, key, [threadAnswer("One more", "n1")]);
      assert.equal(lateAnswer.status, 409, "an ended page takes no thread answer");

      await store.upsertSession(artifact, "http://127.0.0.1/session/x");
      await send(base, key, [message("Second round")]);
      await store.endSession(key, "agent");
      const agentEnded = await agentReply(base, key, { text: "Too late.", reply_to: "n2" });
      assert.equal(agentEnded.status, 409);
      assert.equal((await agentEnded.json()).status, "ended");
    } finally {
      tab.close();
    }
  });
});

test("reply --to answers one note, names what is still unanswered, and validates the note", async () => {
  await withServer(async ({ dir, base, port, artifact }) => {
    const env = cliEnv(dir, port);
    const opened = await runCli([artifact, "--no-open"], env);
    assert.equal(opened.status, 0, opened.stdout + opened.stderr);
    const key = sessionKey(await canonicalFile(artifact));
    await send(base, key, [heading("Rename"), message("Footer")]);

    const polled = await runCli(["poll", artifact, "--timeout-ms", "1000"], env);
    assert.equal(polled.status, 0, polled.stdout + polled.stderr);
    assert.match(polled.stdout, /prompts\[2\]\{note,[^}]*\}:\n {2}n1,"",Rename,[^\n]*\n {2}n2,"",Footer,/);
    assert.match(polled.stdout, /--to <note>/, "next_step tells the agent how to answer one note");

    const targeted = await runCli(["reply", artifact, "--agent-reply", "Renamed.", "--to", "n1"], env);
    assert.equal(targeted.status, 0, targeted.stdout + targeted.stderr);
    assert.match(targeted.stdout, /status: sent/);
    assert.match(targeted.stdout, /to: n1/);
    assert.match(targeted.stdout, /n2/, "the output names the note still waiting for an answer");

    const unknown = await runCli(["reply", artifact, "--agent-reply", "x", "--to", "n9"], env);
    assert.equal(unknown.status, 1, unknown.stdout);
    assert.match(unknown.stdout, /NOT_FOUND/);
    assert.match(unknown.stdout, /n9/);

    const malformed = await runCli(["reply", artifact, "--agent-reply", "x", "--to", "first"], env);
    assert.equal(malformed.status, 2, malformed.stdout);
    assert.match(malformed.stdout, /VALIDATION_ERROR/);

    const pollWithoutReply = await runCli(["poll", artifact, "--to", "n1", "--timeout-ms", "10"], env);
    assert.equal(pollWithoutReply.status, 2, pollWithoutReply.stdout);
    assert.match(pollWithoutReply.stdout, /--to/);

    const pollReply = await runCli(
      ["poll", artifact, "--agent-reply", "Footer left as is.", "--to", "2", "--timeout-ms", "10"],
      env,
    );
    assert.equal(pollReply.status, 0, pollReply.stdout + pollReply.stderr);
    const help = await runCli(["reply", "--help"], env);
    assert.match(help.stdout, /--to <note>/);
  });
});

test("hook feedback keeps each prompt's note and says how to answer one", () => {
  const { text, complete } = formatHookFeedback("/tmp/page.html", {
    status: "feedback",
    prompts: [{ note: "n4", uid: "", prompt: "Rename", selector: "", tag: "message", text: "" }],
    dom_snapshot: "",
  });
  assert.equal(complete, true);
  assert.match(text, /"note":"n4"/);
  assert.match(text, /--to <note>/);
});

test("only an agent thread reply is rendered as html; a reviewer's thread answer stays text", async () => {
  await withServer(async ({ base, artifact }) => {
    const { key } = await open(base, artifact);
    await send(base, key, [message("<b>not bold</b>")]);
    await poll(base, artifact).then((res) => res.json());
    await agentReply(base, key, { text: "**bold**", reply_to: "n1" });
    await send(base, key, [threadAnswer("<i>still text</i>", "n1")]);
    const page = await fetch(`${base}/session/${key}`).then((res) => res.text());
    const data = JSON.parse(page.match(/<script id="lavish-session" type="application\/json">([\s\S]*?)<\/script>/)[1]);
    const [note, reply, answer] = data.initialChat;
    assert.equal("html" in note, false);
    assert.equal(reply.reply_to, "n1");
    assert.match(reply.html, /<strong>bold<\/strong>/);
    assert.equal(answer.reply_to, "n1");
    assert.equal(answer.text, "<i>still text</i>");
    assert.equal("html" in answer, false);
  });
});
