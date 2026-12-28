import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import WebSocket from "ws";

import { VERSION } from "../src/cli.js";
import { folioHookEntries } from "../src/hooks.js";
import { AGENT_WAIT_HANDOFF_MS, AGENT_WAIT_STOP_GRACE_MS, serve } from "../src/server.js";
import { SessionStore } from "../src/session-store.js";

// Folio A1: a Claude Code session that went idle wakes by itself when the user sends from a page it
// opened. The Stop hook `folio-axi hook wake` (asyncRewake) waits on `/api/agent-wait`, takes only
// fresh feedback, and exits 2 with it on stderr. These tests pin the store and server halves of that.

async function withStore(fn) {
  const dir = await mkdtemp(path.join(tmpdir(), "folio-wake-store-"));
  const artifact = path.join(dir, "page.html");
  await writeFile(artifact, "<!doctype html><title>t</title><p>x</p>");
  const store = new SessionStore(path.join(dir, "state.json"));
  const session = await store.upsertSession(artifact, "http://127.0.0.1:1/session/x", { ownerSessionId: "sess-a" });
  const queue = (text) => store.queuePrompts(session.key, { prompts: [{ prompt: text, tag: "message" }] });
  try {
    await fn({ store, key: session.key, queue });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("a fresh-only take never hands out a batch another taker has not acked yet", async () => {
  await withStore(async ({ store, key, queue }) => {
    await queue("first");
    const first = await store.takeFeedback(key, { ackable: true });
    assert.equal(first.prompts[0].prompt, "first");
    await queue("second");

    assert.deepEqual(await store.takeFeedback(key, { ackable: true, freshOnly: true }), { status: "waiting" });
    const session = await store.findByKey(key);
    assert.equal(session.unacked_delivery.id, first.delivery_id, "the unacked batch is left alone");
    assert.equal(session.prompts[0].prompt, "second", "the fresh prompt is left queued");

    await store.ackDelivery(key, first.delivery_id);
    const second = await store.takeFeedback(key, { ackable: true, freshOnly: true });
    assert.equal(second.status, "feedback");
    assert.equal(second.prompts[0].prompt, "second");
    assert.equal(second.redelivered, undefined);
    assert.ok(second.delivery_id);
  });
});

test("a take may skip a batch another taker was handed moments ago, and redelivers it later", async () => {
  await withStore(async ({ store, key, queue }) => {
    await queue("in flight");
    const first = await store.takeFeedback(key, { ackable: true });
    assert.deepEqual(await store.takeFeedback(key, { ackable: true, inFlightMs: 60_000 }), { status: "waiting" });

    // Without the window, or once it has passed, the batch is handed out again as before.
    const again = await store.takeFeedback(key, { ackable: true });
    assert.equal(again.delivery_id, first.delivery_id);
    assert.equal(again.redelivered, true);
    // Each hand-out restarts the window: the redelivery is in flight now.
    assert.deepEqual(await store.takeFeedback(key, { ackable: true, inFlightMs: 60_000 }), { status: "waiting" });
    await new Promise((resolve) => setTimeout(resolve, 30));
    const late = await store.takeFeedback(key, { ackable: true, inFlightMs: 10 });
    assert.equal(late.delivery_id, first.delivery_id);
  });
});

test("a batch whose poll closed before it was sent is not in flight", async () => {
  await withStore(async ({ store, key, queue }) => {
    await queue("never sent");
    const first = await store.takeFeedback(key, { ackable: true });
    await store.markDeliveryUnsent(key, first.delivery_id);
    const taken = await store.takeFeedback(key, { ackable: true, inFlightMs: 60_000 });
    assert.equal(taken.delivery_id, first.delivery_id);
    assert.equal(taken.redelivered, undefined);
  });
});

test("every hand-out is recorded on the page, and a batch that never reached anyone takes its record back", async () => {
  await withStore(async ({ store, key, queue }) => {
    assert.equal((await store.findByKey(key)).last_handout_at, undefined);
    await queue("delivered");
    const first = await store.takeFeedback(key, { ackable: true });
    const delivered = (await store.findByKey(key)).last_handout_at;
    assert.ok(Number.isFinite(Date.parse(delivered)));
    await store.ackDelivery(key, first.delivery_id);

    await new Promise((resolve) => setTimeout(resolve, 5));
    await queue("never sent");
    const second = await store.takeFeedback(key, { ackable: true });
    assert.ok(Date.parse((await store.findByKey(key)).last_handout_at) > Date.parse(delivered));
    // Its poll closed before the response was written: the session never got it.
    await store.markDeliveryUnsent(key, second.delivery_id);
    assert.equal((await store.findByKey(key)).last_handout_at, delivered);
  });
});

// ---- the server half: /api/agent-wait ----

async function withServer(fn, options = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), "folio-wake-"));
  const pages = {};
  for (const name of ["a", "b"]) {
    pages[name] = path.join(dir, `${name}.html`);
    await writeFile(pages[name], `<!doctype html><title>${name}</title><p>${name}</p>`);
  }
  const stateFile = path.join(dir, "state.json");
  // The Stop grace (AGENT_WAIT_STOP_GRACE_MS) has its own test; elsewhere a wait answers at once.
  const server = await serve({
    port: 0,
    stateFile,
    version: "9.9.9-test",
    log: () => {},
    agentWaitStopGraceMs: 0,
    ...options,
  });
  const base = `http://127.0.0.1:${server.port}`;
  try {
    await fn({ dir, pages, stateFile, base, server });
  } finally {
    await server.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 10 });
  }
}

async function open(base, file, ownerSessionId) {
  return fetch(`${base}/api/sessions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ file, owner_session_id: ownerSessionId }),
  }).then((res) => res.json());
}

async function sendPrompt(base, key, text) {
  const res = await fetch(`${base}/api/${key}/prompts`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: base },
    body: JSON.stringify({ prompts: [{ prompt: text, tag: "message" }] }),
  });
  assert.equal(res.status, 200);
}

// A fatal artifact failure as the chrome records it; the route itself needs a live artifact load.
async function recordFailure(stateFile, key) {
  const store = new SessionStore(stateFile);
  await store.runExclusive(async () => {
    const state = await store.readState();
    state.sessions[key].artifact_failures = [{ kind: "artifact-asset-unavailable", detail: "logo.png did not load" }];
    await store.writeState(state);
  });
}

/** Starts a wait and reports whether it has answered yet. */
function wait(base, params) {
  const query = new URLSearchParams({ timeoutMs: "5000", ...params });
  const state = { settled: false, status: 0, body: /** @type {any} */ (null) };
  // A wait still open when its test ends is cut by the server closing, which is not a failure.
  const done = fetch(`${base}/api/agent-wait?${query}`)
    .then(async (res) => {
      state.status = res.status;
      state.body = await res.json();
      state.settled = true;
      return state.body;
    })
    .catch(() => null);
  return Object.assign(state, { done });
}

const tick = (ms = 60) => new Promise((resolve) => setTimeout(resolve, ms));

test("agent-wait answers when an owned page gets a prompt, without taking it", async () => {
  await withServer(async ({ base, pages, stateFile }) => {
    const a = await open(base, pages.a, "sess-a");
    await open(base, pages.b, "sess-b");
    const waiting = wait(base, { session_id: "sess-a" });
    await tick();
    assert.equal(waiting.settled, false, "nothing to wake for yet");

    const b = (await new SessionStore(stateFile).listSessions()).find((session) => session.file !== a.file);
    await sendPrompt(base, b.key, "for the other session");
    await tick();
    assert.equal(waiting.settled, false, "another session's page does not wake this one");

    await sendPrompt(base, a.key, "make the header blue");
    const answer = await waiting.done;
    assert.equal(answer.status, "feedback");
    assert.deepEqual(
      answer.pages.map((page) => [page.key, page.prompts]),
      [[a.key, 1]],
    );
    assert.equal(answer.pages[0].file, a.file);
    const stored = await new SessionStore(stateFile).findByKey(a.key);
    assert.equal(stored.prompts[0].prompt, "make the header blue", "the wait only reports; the hook takes");
  });
});

test("agent-wait answers at once for feedback already waiting, and leaves a polled page to its poll", async () => {
  await withServer(async ({ base, pages }) => {
    const a = await open(base, pages.a, "sess-a");
    await sendPrompt(base, a.key, "sent while the agent was busy");
    assert.equal((await wait(base, { session_id: "sess-a" }).done).status, "feedback");

    // The agent's own poll takes the queued prompt, then keeps the page.
    const controller = new AbortController();
    const first = await fetch(`${base}/api/poll?${new URLSearchParams({ file: pages.a, session_id: "sess-a" })}`, {
      signal: controller.signal,
    }).then((res) => res.text());
    assert.match(first, /sent while the agent was busy/);
    const polling = fetch(`${base}/api/poll?${new URLSearchParams({ file: pages.a, session_id: "sess-a" })}`, {
      signal: controller.signal,
    })
      .then((res) => res.text())
      .catch(() => "");
    try {
      for (let i = 0; i < 100; i++) {
        const health = await fetch(`${base}/health`).then((res) => res.json());
        if (health.listeners.length === 1) break;
        await tick(20);
      }
      const waiting = wait(base, { session_id: "sess-a" });
      await sendPrompt(base, a.key, "for the poll");
      assert.match(await polling, /for the poll/);
      // The poll had the page and woke the session with it: the hook does not wake it again.
      assert.deepEqual(await waiting.done, { status: "busy" });
    } finally {
      controller.abort();
    }
  });
});

test("a newer wait of the same session replaces the older one, and an older one is refused", async () => {
  await withServer(async ({ base, pages }) => {
    await open(base, pages.a, "sess-a");
    const older = wait(base, { session_id: "sess-a", started_at: "1000" });
    await tick();
    const newer = wait(base, { session_id: "sess-a", started_at: "2000" });
    assert.deepEqual(await older.done, { status: "superseded" });
    const stale = await wait(base, { session_id: "sess-a", started_at: "1500" }).done;
    assert.deepEqual(stale, { status: "superseded" });
    await tick();
    assert.equal(newer.settled, false, "the newest wait keeps waiting");
  });
});

test("the prompt hook's release ends the session's wait and keeps an older one out", async () => {
  await withServer(async ({ base, pages }) => {
    await open(base, pages.a, "sess-a");
    const waiting = wait(base, { session_id: "sess-a", started_at: "1000" });
    await tick();
    const release = (body) =>
      fetch(`${base}/api/agent-wait/release`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }).then((res) => res.json());
    assert.deepEqual(await release({ session_id: "sess-a", before: 1500 }), { status: "released" });
    assert.deepEqual(await waiting.done, { status: "released" });
    assert.deepEqual(await wait(base, { session_id: "sess-a", started_at: "1200" }).done, { status: "superseded" });
    const later = wait(base, { session_id: "sess-a", started_at: "2000" });
    await tick();
    assert.equal(later.settled, false, "a wait started after the release is let in");
    assert.deepEqual(await release({ session_id: "sess-b", before: 3000 }), { status: "none" });
  });
});

test("a far-future started_at or release time cannot lock a session's wake hook out", async () => {
  await withServer(async ({ base, pages }) => {
    await open(base, pages.a, "sess-a");
    const future = Date.now() + 365 * 24 * 60 * 60 * 1000;
    const bogus = wait(base, { session_id: "sess-a", started_at: String(future), timeoutMs: "100" });
    await bogus.done;
    await tick(5);
    const next = wait(base, { session_id: "sess-a", started_at: String(Date.now()) });
    await tick();
    assert.equal(next.settled, false, "a wait started now is let in after one from the future");

    const released = await fetch(`${base}/api/agent-wait/release`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ session_id: "sess-a", before: future }),
    }).then((res) => res.json());
    assert.deepEqual(released, { status: "released" });
    await next.done;
    await tick(5);
    const after = wait(base, { session_id: "sess-a", started_at: String(Date.now()) });
    await tick();
    assert.equal(after.settled, false, "a release from the future does not keep later waits out");
  });
});

test("agent-wait ends when the agent session ends or has no open page left", async () => {
  await withServer(async ({ base, pages }) => {
    const a = await open(base, pages.a, "sess-a");
    const waiting = wait(base, { session_id: "sess-a" });
    await tick();
    const closed = await fetch(`${base}/api/agent-session`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ session_id: "sess-a", state: "closed" }),
    });
    assert.equal(closed.status, 200);
    assert.deepEqual(await waiting.done, { status: "closed" });

    assert.deepEqual(await wait(base, { session_id: "sess-none" }).done, { status: "idle" });

    // A resumed session keeps its id, and its next wait (a later Stop) is let in.
    await tick(5);
    const before = wait(base, { session_id: "sess-a" });
    await tick();
    await fetch(`${base}/api/${a.key}/end`, { method: "POST", headers: { origin: base } });
    assert.deepEqual(await before.done, { status: "idle" });
  });
});

test("a page whose batch is unacked wakes nobody until the ack, then its fresh feedback does", async () => {
  await withServer(async ({ base, pages }) => {
    const a = await open(base, pages.a, "sess-a");
    await sendPrompt(base, a.key, "first");
    const query = new URLSearchParams({ file: pages.a, timeoutMs: "0", ack: "1", session_id: "sess-a" });
    const taken = await fetch(`${base}/api/poll?${query}`).then((res) => res.json());
    await sendPrompt(base, a.key, "second");
    const waiting = wait(base, { session_id: "sess-a" });
    await tick();
    assert.equal(waiting.settled, false, "the first batch is still with its taker");
    await fetch(`${base}/api/${a.key}/ack`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ delivery_id: taken.delivery_id }),
    });
    const answer = await waiting.done;
    assert.equal(answer.status, "feedback");
    assert.equal(answer.pages[0].prompts, 1);
  });
});

test("a batch its taker never acked is stranded, not a reason to stop listening: it wakes at most twice", async () => {
  const agentWaitStrandedMs = 150;
  await withServer(
    async ({ base, pages }) => {
      const a = await open(base, pages.a, "sess-a");
      await sendPrompt(base, a.key, "taken and never acked");
      // A poll (or a hook) takes the batch and dies before its ack. The server counts from that
      // hand-out, so the clock starts before it: a slow machine can only make the measured time longer.
      let handedOver = Date.now();
      const pollQuery = new URLSearchParams({ file: pages.a, timeoutMs: "0", ack: "1", session_id: "sess-a" });
      const taken = await fetch(`${base}/api/poll?${pollQuery}`).then((res) => res.json());
      await sendPrompt(base, a.key, "queued behind it");

      const strandedTake = () =>
        fetch(
          `${base}/api/poll?${new URLSearchParams({ file: pages.a, timeoutMs: "0", ack: "1", session_id: "sess-a", stranded: "1" })}`,
        ).then((res) => res.json());
      for (const round of [1, 2]) {
        const answer = await wait(base, { session_id: "sess-a", started_at: String(Date.now()) }).done;
        assert.equal(answer.status, "feedback", `round ${round}`);
        assert.equal(answer.pages[0].stranded, true);
        assert.ok(Date.now() - handedOver >= agentWaitStrandedMs, "only once the taker has had time to ack");
        handedOver = Date.now();
        const again = await strandedTake();
        assert.equal(again.delivery_id, taken.delivery_id);
        assert.equal(again.redelivered, true);
        assert.equal(again.prompts[0].prompt, "taken and never acked");
        await tick(5);
      }
      // Two wakes for the same batch are the most it gets: no wake loop over a batch nobody acks.
      const third = wait(base, { session_id: "sess-a", started_at: String(Date.now()) });
      await tick(450);
      assert.equal(third.settled, false, "a batch handed to the wake hook twice wakes nobody again");
      assert.equal((await strandedTake()).status, "waiting", "and the stranded take refuses it too");

      // Once it is acked, what queued behind it wakes the session as usual.
      await fetch(`${base}/api/${a.key}/ack`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ delivery_id: taken.delivery_id }),
      });
      const fresh = await third.done;
      assert.equal(fresh.status, "feedback");
      assert.equal(fresh.pages[0].stranded, undefined);
    },
    { agentWaitStrandedMs },
  );
});

test("a wait goes quiet once its session got feedback another way, and the next turn's wait covers the page", async () => {
  await withServer(async ({ base, pages, stateFile }) => {
    const a = await open(base, pages.a, "sess-a");
    const b = await open(base, pages.b, "sess-a");
    // The agent left its background poll running and ended the turn: Stop started the wake hook.
    const polling = fetch(`${base}/api/poll?${new URLSearchParams({ file: pages.a, session_id: "sess-a", ack: "1" })}`)
      .then((res) => res.text())
      .catch(() => "");
    for (let i = 0; i < 100; i++) {
      if ((await health(base)).listeners.length === 1) break;
      await tick(20);
    }
    const waiting = wait(base, { session_id: "sess-a", started_at: String(Date.now()) });
    await tick();
    // The poll hands over the first answer: the session wakes and is busy, and no UserPromptSubmit
    // runs to release the wait.
    await sendPrompt(base, a.key, "answer 1");
    const delivered = JSON.parse(await polling);
    assert.equal(delivered.prompts[0].prompt, "answer 1");
    await fetch(`${base}/api/${a.key}/ack`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ delivery_id: delivered.delivery_id }),
    });
    // More arrives mid-turn, on this page and on another of the session's pages, with no poll.
    await sendPrompt(base, a.key, "answer 2");
    await sendPrompt(base, b.key, "on the other page");
    const answer = await Promise.race([waiting.done, tick(2000).then(() => ({ status: "still waiting" }))]);
    assert.equal(answer.status, "busy", "the wait never hands feedback to a session that is running a turn");
    const store = new SessionStore(stateFile);
    assert.equal((await store.findByKey(a.key)).prompts[0].prompt, "answer 2", "left queued, as 0.4.0 left it");
    assert.equal((await store.findByKey(b.key)).prompts[0].prompt, "on the other page");

    // The turn ends: its Stop hook's wait (started after the delivery) covers both pages again.
    await tick(5);
    const next = await wait(base, { session_id: "sess-a", started_at: String(Date.now()) }).done;
    assert.equal(next.status, "feedback");
    assert.deepEqual(next.pages.map((page) => page.key).sort(), [a.key, b.key].sort());
  });
});

test("a batch handed out just before a wait started counts as this turn's, within the Stop grace", async () => {
  await withServer(
    async ({ base, pages }) => {
      const a = await open(base, pages.a, "sess-a");
      await sendPrompt(base, a.key, "taken by the Stop hook started with the wait");
      const query = new URLSearchParams({ file: pages.a, timeoutMs: "0", ack: "1", session_id: "sess-a" });
      const stop = await fetch(`${base}/api/poll?${query}`).then((res) => res.json());
      await fetch(`${base}/api/${a.key}/ack`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ delivery_id: stop.delivery_id }),
      });
      // The wake hook started with that Stop hook, a moment after its take: the session is busy.
      await sendPrompt(base, a.key, "sent while it handles that");
      const soon = await wait(base, { session_id: "sess-a", started_at: String(Date.now()) }).done;
      assert.equal(soon.status, "busy");
      // A wait started well after it is a later turn's, and covers the page.
      await tick(450);
      const later = await wait(base, { session_id: "sess-a", started_at: String(Date.now()) }).done;
      assert.equal(later.status, "feedback");
    },
    { agentWaitStopGraceMs: 400 },
  );
});

test("a busy release (a Stop block) ends the wait started beside that Stop, even one that registers after it", async () => {
  await withServer(
    async ({ base, pages, stateFile }) => {
      const a = await open(base, pages.a, "sess-a");
      const release = (body) =>
        fetch(`${base}/api/agent-wait/release`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        }).then((res) => res.json());
      // Claude Code starts the wake hook and Stop together; this one registered first.
      const first = wait(base, { session_id: "sess-a", started_at: String(Date.now()) });
      await tick();
      assert.deepEqual(await release({ session_id: "sess-a", busy: true }), { status: "released" });
      assert.deepEqual(await first.done, { status: "busy" });

      // This one registered a moment after the Stop hook blocked: the turn still runs, so it is
      // refused, and a follow-up sent meanwhile stays queued as in 0.4.0.
      await tick(50);
      const late = wait(base, { session_id: "sess-a", started_at: String(Date.now()) });
      await sendPrompt(base, a.key, "sent while the agent starts its poll");
      const answer = await Promise.race([late.done, tick(1500).then(() => ({ status: "still waiting" }))]);
      assert.deepEqual(answer, { status: "superseded" });
      const stored = await new SessionStore(stateFile).findByKey(a.key);
      assert.equal(stored.prompts[0].prompt, "sent while the agent starts its poll");
      assert.equal(stored.unacked_delivery, undefined);

      // The wait the next Stop starts, once the turn is over, covers the page again.
      await tick(450);
      const next = await wait(base, { session_id: "sess-a", started_at: String(Date.now()) }).done;
      assert.equal(next.status, "feedback");
      assert.deepEqual(
        next.pages.map((page) => page.key),
        [a.key],
      );
    },
    { agentWaitStopGraceMs: 400 },
  );
});

// Measured on a real session: the agent answered the Stop hook's reminder in 1.8 s, and the hook
// that the next Stop started was refused, so nothing waited until a later turn ended.
const statusSoFar = (waiting) =>
  Promise.race([waiting.done.then((body) => body.status), tick(500).then(() => "waiting")]);

// These two run with the Stop grace users get, not the zero `withServer` sets elsewhere.
const realGrace = { agentWaitStopGraceMs: AGENT_WAIT_STOP_GRACE_MS };

test("a Stop block refuses the hook started beside it, not the one the next Stop starts seconds later", async () => {
  await withServer(async ({ base, pages }) => {
    await open(base, pages.a, "sess-a");
    await fetch(`${base}/api/agent-wait/release`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ session_id: "sess-a", busy: true }),
    });
    await tick(100);
    const sibling = wait(base, { session_id: "sess-a", started_at: String(Date.now()) });
    assert.equal(await statusSoFar(sibling), "superseded");

    await tick(1200);
    const next = wait(base, { session_id: "sess-a", started_at: String(Date.now()) });
    assert.equal(await statusSoFar(next), "waiting");
  }, realGrace);
});

test("a batch handed out seconds before a wait started belongs to an earlier turn", async () => {
  await withServer(async ({ base, pages }) => {
    const a = await open(base, pages.a, "sess-a");
    await sendPrompt(base, a.key, "taken by a Stop hook");
    const query = new URLSearchParams({ file: pages.a, timeoutMs: "0", ack: "1", session_id: "sess-a" });
    const stop = await fetch(`${base}/api/poll?${query}`).then((res) => res.json());
    await fetch(`${base}/api/${a.key}/ack`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ delivery_id: stop.delivery_id }),
    });
    await tick(1800);
    const next = wait(base, { session_id: "sess-a", started_at: String(Date.now()) });
    assert.equal(await statusSoFar(next), "waiting");
  }, realGrace);
});

test("feedback already waiting when a wait starts is left to the synchronous Stop hook for a moment", async () => {
  await withServer(
    async ({ base, pages }) => {
      const a = await open(base, pages.a, "sess-a");
      await sendPrompt(base, a.key, "sent while the agent worked");
      // Stop and the wake hook start together at the end of the turn: Stop hands this over.
      const waiting = wait(base, { session_id: "sess-a", started_at: String(Date.now()) });
      await tick(150);
      assert.equal(waiting.settled, false, "the wait does not report it during the grace");
      const stopQuery = new URLSearchParams({
        file: pages.a,
        timeoutMs: "0",
        ack: "1",
        session_id: "sess-a",
        in_flight_ms: "10000",
      });
      const stop = await fetch(`${base}/api/poll?${stopQuery}`).then((res) => res.json());
      assert.equal(stop.prompts[0].prompt, "sent while the agent worked");
      // The Stop hook has it and the session runs on: the wait ends without reporting anything.
      assert.deepEqual(await waiting.done, { status: "busy" });
      await tick(450);

      // Nobody took it (the Stop hook is off): the wait reports it once the grace is over.
      await fetch(`${base}/api/${a.key}/ack`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ delivery_id: stop.delivery_id }),
      });
      await sendPrompt(base, a.key, "nobody else takes this");
      const started = Date.now();
      const answer = await wait(base, { session_id: "sess-a", started_at: String(started) }).done;
      assert.equal(answer.status, "feedback");
      assert.ok(Date.now() - started >= 380, `answered after ${Date.now() - started} ms`);
    },
    { agentWaitStopGraceMs: 400 },
  );
});

test("prompts_only leaves a page with only artifact failures to the active session", async () => {
  await withServer(async ({ base, pages, stateFile }) => {
    const a = await open(base, pages.a, "sess-a");
    await recordFailure(stateFile, a.key);
    const plain = await wait(base, { session_id: "sess-a" }).done;
    assert.equal(plain.status, "feedback");
    assert.deepEqual([plain.pages[0].prompts, plain.pages[0].failures], [0, 1]);
    const waiting = wait(base, { session_id: "sess-a", prompts_only: "1" });
    await tick();
    assert.equal(waiting.settled, false);
    await sendPrompt(base, a.key, "now a person wrote");
    assert.equal((await waiting.done).status, "feedback");
  });
});

test("agent-wait refuses a foreign origin, a missing session and another installation", async () => {
  await withServer(async ({ base }) => {
    const foreign = await fetch(`${base}/api/agent-wait?session_id=sess-a&timeoutMs=0`, {
      headers: { origin: "http://evil.example" },
    });
    assert.equal(foreign.status, 403);
    const missing = await fetch(`${base}/api/agent-wait?timeoutMs=0`);
    assert.equal(missing.status, 400);
    const other = await fetch(`${base}/api/agent-wait?session_id=sess-a&timeoutMs=0&state_id=not-this-one`);
    assert.equal(other.status, 409);
  });
});

test("a waiting agent-wait keeps an idle server up, and dropping it lets the server stop", async () => {
  await withServer(
    async ({ base, pages, server }) => {
      await open(base, pages.a, "sess-a");
      const controller = new AbortController();
      const waiting = fetch(`${base}/api/agent-wait?session_id=sess-a`, { signal: controller.signal }).catch(
        () => null,
      );
      await tick(400);
      const stillUp = await fetch(`${base}/health`).then(
        (res) => res.ok,
        () => false,
      );
      assert.equal(stillUp, true, "the server stayed up while the hook waited");
      controller.abort();
      await waiting;
      const stopped = await Promise.race([server.done.then(() => true), tick(3000).then(() => false)]);
      assert.equal(stopped, true, "the idle timer ran once the wait was gone");
    },
    { idleTimeoutMs: 200 },
  );
});

test("hook takes over HTTP: fresh=1 skips an unacked batch, in_flight_ms skips a young one", async () => {
  await withServer(async ({ base, pages }) => {
    const a = await open(base, pages.a, "sess-a");
    await sendPrompt(base, a.key, "taken");
    const take = (extra) =>
      fetch(
        `${base}/api/poll?${new URLSearchParams({ file: pages.a, timeoutMs: "0", ack: "1", session_id: "sess-a", ...extra })}`,
      ).then((res) => res.json());
    const first = await take({});
    assert.equal(first.status, "feedback");
    await sendPrompt(base, a.key, "fresh");
    assert.equal((await take({ fresh: "1" })).status, "waiting");
    assert.equal((await take({ in_flight_ms: "60000" })).status, "waiting");
    const again = await take({});
    assert.equal(again.delivery_id, first.delivery_id, "a plain take still redelivers");
  });
});

// ---- what the review page is told: a waiting wake hook is a listener ----

/** Collects the agent-presence events a review tab of `key` receives. */
async function presenceOf(base, key) {
  const socket = new WebSocket(`${base.replace(/^http/, "ws")}/events/${key}`, { origin: base });
  /** @type {any[]} */
  const seen = [];
  socket.on("message", (raw) => {
    const message = JSON.parse(String(raw));
    if (message.type === "agent-presence") seen.push(message.data);
  });
  await once(socket, "open");
  return {
    seen,
    latest: () => seen.at(-1),
    /** Resolves with the latest event once its state is `state`. */
    async until(state, ms = 3000) {
      const deadline = Date.now() + ms;
      while (seen.at(-1)?.state !== state) {
        if (Date.now() > deadline) throw new Error(`presence is ${JSON.stringify(seen.at(-1))}, not ${state}`);
        await tick(10);
      }
      return seen.at(-1);
    },
    close: () => socket.close(),
  };
}

const health = (base) => fetch(`${base}/health`).then((res) => res.json());
const releaseWait = (base, sessionId) =>
  fetch(`${base}/api/agent-wait/release`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ session_id: sessionId }),
  }).then((res) => res.json());

test("a waiting wake hook is a listener on its session's pages, only while it waits", async () => {
  await withServer(async ({ base, pages }) => {
    const a = await open(base, pages.a, "sess-a");
    const b = await open(base, pages.b, "sess-b");
    const pa = await presenceOf(base, a.key);
    const pb = await presenceOf(base, b.key);
    try {
      await pa.until("waiting");
      await pb.until("waiting");

      const first = wait(base, { session_id: "sess-a" });
      assert.deepEqual(await pa.until("listening"), { state: "listening", mode: "agent-listener" });
      assert.deepEqual((await health(base)).wake_listeners, [{ key: a.key }]);
      // A tab that connects while the hook waits is told at once.
      const late = await presenceOf(base, a.key);
      assert.equal((await late.until("listening")).state, "listening");
      late.close();
      await tick(100);
      assert.equal(pb.latest().state, "waiting", "another session's page has no listener");

      // UserPromptSubmit releases it: the page is honest again at once.
      assert.equal((await releaseWait(base, "sess-a")).status, "released");
      assert.equal((await first.done).status, "released");
      await pa.until("waiting");
      assert.deepEqual((await health(base)).wake_listeners, []);

      // SessionEnd ends it.
      await tick(5);
      const second = wait(base, { session_id: "sess-a" });
      await pa.until("listening");
      await fetch(`${base}/api/agent-session`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ session_id: "sess-a", state: "closed" }),
      });
      assert.equal((await second.done).status, "closed");
      await pa.until("waiting");

      // The hook process dying drops its connection, and the listener with it.
      await tick(5);
      const controller = new AbortController();
      const dying = fetch(
        `${base}/api/agent-wait?${new URLSearchParams({ session_id: "sess-a", timeoutMs: "5000" })}`,
        {
          signal: controller.signal,
        },
      ).catch(() => null);
      await pa.until("listening");
      controller.abort();
      await dying;
      await pa.until("waiting");
      assert.deepEqual((await health(base)).wake_listeners, []);

      // The next turn's hook replacing this one keeps the page listening throughout.
      const older = wait(base, { session_id: "sess-a" });
      await pa.until("listening");
      const mark = pa.seen.length;
      await tick(5);
      const newer = wait(base, { session_id: "sess-a" });
      assert.equal((await older.done).status, "superseded");
      await tick(150);
      assert.ok(
        pa.seen.slice(mark).every((event) => event.state === "listening"),
        JSON.stringify(pa.seen.slice(mark)),
      );
      await releaseWait(base, "sess-a");
      await newer.done;
      await pa.until("waiting");
    } finally {
      pa.close();
      pb.close();
    }
  });
});

test("a wake hook taking feedback or waiting again never shows the page as unattended in between", async () => {
  await withServer(async ({ base, pages }) => {
    const a = await open(base, pages.a, "sess-a");
    const pa = await presenceOf(base, a.key);
    try {
      await pa.until("waiting");
      // A wait slice that times out is followed at once by the hook's next wait.
      // A slice must outlast the server's first read of the state, or it ends before the page counts
      // as listened to; a slow CI disk can take far longer than the 50 ms this test once allowed.
      const slice = wait(base, { session_id: "sess-a", timeoutMs: "1000" });
      await pa.until("listening");
      const mark = pa.seen.length;
      assert.equal((await slice.done).status, "timeout");
      const next = wait(base, { session_id: "sess-a" });
      await tick(150);
      assert.ok(
        pa.seen.slice(mark).every((event) => event.state === "listening"),
        JSON.stringify(pa.seen),
      );

      // Feedback: the wait answers, the hook takes it, and the page goes from listening to working.
      const handOff = pa.seen.length;
      await sendPrompt(base, a.key, "make it blue");
      assert.equal((await next.done).status, "feedback");
      const taken = await fetch(
        `${base}/api/poll?${new URLSearchParams({ file: pages.a, session_id: "sess-a", ack: "1", fresh: "1", timeoutMs: "0" })}`,
      ).then((res) => res.json());
      assert.equal(taken.status, "feedback");
      await fetch(`${base}/api/${a.key}/ack`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ delivery_id: taken.delivery_id }),
      });
      await pa.until("working");
      assert.ok(
        pa.seen.slice(handOff).every((event) => event.state !== "waiting"),
        JSON.stringify(pa.seen.slice(handOff)),
      );

      // The hook took the feedback and exited: the hand-off is over, so once the woken agent
      // answers, the page says nobody waits, without sitting out the hand-off time.
      await fetch(`${base}/api/${a.key}/agent-reply`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text: "done" }),
      });
      await pa.until("waiting", AGENT_WAIT_HANDOFF_MS / 4);

      // A hook that answered and then never came back is not a listener for long.
      const gone = wait(base, { session_id: "sess-a", timeoutMs: "1000" });
      await pa.until("listening");
      await gone.done;
      const startedWaiting = Date.now();
      await pa.until("waiting", AGENT_WAIT_HANDOFF_MS + 2000);
      assert.ok(Date.now() - startedWaiting <= AGENT_WAIT_HANDOFF_MS + 500);
    } finally {
      pa.close();
    }
  });
});

test("a page another session opens or takes over is no longer shown as listened to by the old owner's hook", async () => {
  await withServer(async ({ base, pages }) => {
    const a = await open(base, pages.a, "sess-a");
    const pa = await presenceOf(base, a.key);
    try {
      await pa.until("waiting");
      const first = wait(base, { session_id: "sess-a" });
      await pa.until("listening");
      // Another Claude Code session opens the same file: the page is that session's now.
      await open(base, pages.a, "sess-b");
      await pa.until("waiting");
      assert.deepEqual((await health(base)).wake_listeners, []);
      assert.equal((await first.done).status, "idle", "sess-a owns no page any more");

      // sess-b's own hook covers it; a takeover by sess-c moves it on again.
      const second = wait(base, { session_id: "sess-b" });
      await pa.until("listening");
      const takeover = await fetch(
        `${base}/api/poll?${new URLSearchParams({ file: pages.a, session_id: "sess-c", takeover: "1", timeoutMs: "0" })}`,
        { method: "POST" },
      ).then((res) => res.json());
      assert.equal(takeover.status, "waiting");
      await pa.until("waiting");
      assert.deepEqual((await health(base)).wake_listeners, []);
      assert.equal((await second.done).status, "idle");
    } finally {
      pa.close();
    }
  });
});

test("a page the wake hook would not wake for is not shown as listened to", async () => {
  await withServer(async ({ base, pages }) => {
    const a = await open(base, pages.a, "sess-a");
    const b = await open(base, pages.b, "sess-a");
    // A batch of page a is out with a taker that has not acked it: the hook leaves that page alone.
    await sendPrompt(base, a.key, "taken, not acked");
    const taken = await fetch(
      `${base}/api/poll?${new URLSearchParams({ file: pages.a, session_id: "sess-a", ack: "1", timeoutMs: "0" })}`,
    ).then((res) => res.json());
    await fetch(`${base}/api/${a.key}/agent-reply`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "working on it" }),
    });
    const pa = await presenceOf(base, a.key);
    const pb = await presenceOf(base, b.key);
    try {
      await pa.until("waiting");
      const waiting = wait(base, { session_id: "sess-a" });
      await pb.until("listening");
      await tick(100);
      assert.equal(pa.latest().state, "waiting");
      assert.deepEqual((await health(base)).wake_listeners, [{ key: b.key }]);

      // Once acked, the hook covers it again.
      await fetch(`${base}/api/${a.key}/ack`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ delivery_id: taken.delivery_id }),
      });
      await pa.until("listening");
      await releaseWait(base, "sess-a");
      await waiting.done;
    } finally {
      pa.close();
      pb.close();
    }
  });
});

// ---- the hook process: `folio-axi hook wake` against a real server ----

const CLI = fileURLToPath(new URL("../bin/folio-axi.js", import.meta.url));

async function withLiveServer(fn, serverOptions = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), "folio-wake-live-"));
  const stateDir = path.join(dir, "state");
  const configDir = path.join(dir, "claude");
  await mkdir(stateDir);
  await mkdir(configDir);
  const page = path.join(dir, "page.html");
  await writeFile(page, "<!doctype html><title>wake</title><p>wake</p>");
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
    agentWaitStopGraceMs: 0,
    ...serverOptions,
  });
  const base = `http://127.0.0.1:${server.port}`;
  const env = (extra = {}) => ({
    ...process.env,
    CLAUDE_CONFIG_DIR: configDir,
    FOLIO_AXI_STATE_DIR: stateDir,
    FOLIO_AXI_PORT: String(server.port),
    FOLIO_AXI_HOST: "127.0.0.1",
    FOLIO_AXI_NO_OPEN: "1",
    FOLIO_AXI_WAKE_HOOK: "",
    // The hook looks at the Claude Code run it belongs to, not at whichever one runs these tests.
    CLAUDE_CODE_SESSION_ATTENDED: "1",
    CLAUDE_PID: "",
    FOLIO_SESSION_ID: "",
    CLAUDE_SESSION_ID: "",
    CLAUDE_CODE_SESSION_ID: "",
    ...extra,
  });
  const children = [];
  const hook = (event, input, { extraEnv = {}, closeStderr = false } = {}) => {
    const child = spawn(process.execPath, [CLI, "hook", event], {
      cwd: dir,
      env: env(extraEnv),
      stdio: ["pipe", "pipe", "pipe"],
    });
    children.push(child);
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    if (closeStderr) child.stderr.destroy();
    else child.stderr.on("data", (chunk) => (stderr += chunk));
    child.stdin.end(JSON.stringify({ hook_event_name: "Stop", cwd: dir, ...input }));
    const exited = new Promise((resolve) => {
      child.on("close", (code) => resolve({ code, stdout, stderr }));
    });
    return { child, exited };
  };
  const waits = async (count) => {
    for (let i = 0; i < 200; i++) {
      const health = await fetch(`${base}/health`).then((res) => res.json());
      if (health.agent_waits === count) return;
      await tick(25);
    }
    assert.fail(`agent_waits never reached ${count}`);
  };
  try {
    await fn({ dir, page, stateFile, base, hook, waits });
  } finally {
    for (const child of children) if (child.exitCode === null) child.kill();
    await server.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 10 });
  }
}

test(
  "the wake hook waits while idle, exits 2 with the prompt sent from the page, and acks it",
  { timeout: 60_000 },
  async () => {
    await withLiveServer(async ({ page, stateFile, base, hook, waits }) => {
      const { key } = await open(base, page, "sess-w");
      const waking = hook("wake", { session_id: "sess-w" });
      await waits(1);
      await sendPrompt(base, key, "make the header blue");
      const result = await waking.exited;
      assert.equal(result.code, 2, result.stderr);
      assert.match(result.stderr, /make the header blue/);
      assert.match(result.stderr, /folio-axi reply/);
      // A safety net: the woken agent is told to start its background poll again.
      assert.match(result.stderr, /keep `folio-axi poll [^`]+` running as a tracked background task/);
      assert.doesNotMatch(result.stderr, /no poll is needed/);
      const session = await new SessionStore(stateFile).findByKey(key);
      assert.equal(session.unacked_delivery, undefined, "acked once Claude Code had it");
      assert.deepEqual(session.prompts, []);
      assert.ok(
        session.chat.every((entry) => entry.role !== "user" || entry.delivered_at),
        "the note reads Seen",
      );
    });
  },
);

// On Windows, `process.exit` while a `fetch` handle from the take or the ack is still closing can
// abort Node (libuv assertion, exit 3221226505 instead of 2): the session is not woken and the
// batch is already acked.
test("a wake ends by itself instead of cutting the event loop with process.exit", { timeout: 60_000 }, async () => {
  await withLiveServer(async ({ page, base, hook, waits }) => {
    const { key } = await open(base, page, "sess-w");
    const preload = new URL("./helpers/report-process-exit.js", import.meta.url).href;
    const waking = hook("wake", { session_id: "sess-w" }, { extraEnv: { NODE_OPTIONS: `--import ${preload}` } });
    await waits(1);
    await sendPrompt(base, key, "make the header blue");
    const result = await waking.exited;
    assert.equal(result.code, 2, result.stderr);
    assert.match(result.stderr, /make the header blue/);
    assert.doesNotMatch(result.stderr, /\[explicit process\.exit\]/);
  });
});

test(
  "a wake never leaves stdout blank, so feedback naming a missing file is not taken for a missing script",
  { timeout: 60_000 },
  async () => {
    await withLiveServer(async ({ page, base, hook, waits }) => {
      // Claude Code treats exit 2 with a blank stdout and "No such file" or "can't open" in stderr
      // as a hook script that does not exist, and shows the model nothing.
      const { key } = await open(base, page, "sess-w");
      const waking = hook("wake", { session_id: "sess-w" });
      await waits(1);
      const text = "Build says: No such file or directory, and the viewer can't open logo.svg";
      await sendPrompt(base, key, text);
      const result = await waking.exited;
      assert.equal(result.code, 2, result.stderr);
      assert.ok(result.stderr.includes(text), "the user's words reach Claude Code unchanged");
      assert.notEqual(result.stdout.trim(), "", "stdout carries a line, so exit 2 is not read as a missing script");
      assert.doesNotMatch(result.stdout, /no such file|can't open/i);
    });
  },
);

test(
  "feedback waiting at the end of a turn goes out with the Stop hook, not with the wake hook started beside it",
  { timeout: 60_000 },
  async () => {
    await withLiveServer(
      async ({ page, base, hook }) => {
        const { key } = await open(base, page, "sess-w");
        await sendPrompt(base, key, "sent while the agent worked");
        // Claude Code starts both at the turn's end.
        const stop = hook("stop", { session_id: "sess-w" });
        const waking = hook("wake", { session_id: "sess-w" });
        const stopped = await stop.exited;
        assert.equal(stopped.code, 0, stopped.stderr);
        assert.match(JSON.parse(stopped.stdout).reason, /sent while the agent worked/);
        // Whichever started first, the Stop hook's hand-out makes this turn a busy one: the wake hook
        // leaves without waking anything, and the next Stop starts a new one.
        const woke = await Promise.race([
          waking.exited,
          tick(20_000).then(() => {
            waking.child.kill();
            assert.fail("the wake hook kept waiting through a turn the Stop hook continued");
          }),
        ]);
        assert.deepEqual([woke.code, woke.stderr], [0, ""]);
      },
      { agentWaitStopGraceMs: 3000 },
    );
  },
);

test(
  "with the wake hook installed, Stop still asks once for a background poll on an owned page nobody polls",
  { timeout: 60_000 },
  async () => {
    await withLiveServer(async ({ dir, page, base, hook }) => {
      // Stop does not run after an interrupt or an API error, so no wake hook starts then: the
      // background poll stays the wake path, and the reminder that asks for it stays on.
      await writeFile(
        path.join(dir, "claude", "settings.json"),
        JSON.stringify({ hooks: { Stop: [folioHookEntries().Stop] } }),
      );
      await open(base, page, "sess-w");
      const stop = await hook("stop", { session_id: "sess-w" }).exited;
      assert.equal(stop.code, 0, stop.stderr);
      const output = JSON.parse(stop.stdout);
      assert.equal(output.decision, "block");
      assert.match(output.reason, /folio-axi poll/);
      assert.match(output.reason, /tracked background task/);
    });
  },
);

test(
  "a follow-up sent while the Stop hook's poll reminder keeps the turn going wakes nothing and stays queued",
  { timeout: 60_000 },
  async () => {
    await withLiveServer(
      async ({ page, stateFile, base, hook }) => {
        const { key } = await open(base, page, "sess-w");
        // The turn ends with no background poll: Claude Code starts both hooks, and Stop blocks to
        // ask for the poll, so the agent runs on to start it.
        const stop = hook("stop", { session_id: "sess-w" });
        const waking = hook("wake", { session_id: "sess-w" });
        const stopped = await stop.exited;
        assert.equal(stopped.code, 0, stopped.stderr);
        assert.match(JSON.parse(stopped.stdout).reason, /folio-axi poll/);
        // The user sends more while the agent is still starting the poll, after the wake hook's own
        // Stop grace: the wake hook must not hand it to the busy session.
        await tick(2000);
        await sendPrompt(base, key, "sent while the agent starts its poll");
        const woke = await Promise.race([
          waking.exited,
          tick(5000).then(() => {
            waking.child.kill();
            return { code: "still waiting", stderr: "" };
          }),
        ]);
        assert.deepEqual([woke.code, woke.stderr], [0, ""]);
        const session = await new SessionStore(stateFile).findByKey(key);
        assert.equal(session.prompts[0]?.prompt, "sent while the agent starts its poll", "left queued");
        assert.equal(session.unacked_delivery, undefined);

        // The wake hook of the next Stop, once that turn is over, covers the page again.
        const next = hook("wake", { session_id: "sess-w" });
        const result = await Promise.race([
          next.exited,
          tick(20_000).then(() => {
            next.child.kill();
            assert.fail("the next turn's wake hook did not cover the page");
          }),
        ]);
        assert.equal(result.code, 2, result.stderr);
        assert.match(result.stderr, /sent while the agent starts its poll/);
      },
      { agentWaitStopGraceMs: 1500 },
    );
  },
);

test(
  "the wake hook leaves at once when switched off or when the session owns no open page",
  { timeout: 60_000 },
  async () => {
    await withLiveServer(async ({ page, base, hook }) => {
      await open(base, page, "sess-w");
      const off = await hook("wake", { session_id: "sess-w" }, { extraEnv: { FOLIO_AXI_WAKE_HOOK: "0" } }).exited;
      assert.deepEqual([off.code, off.stdout, off.stderr], [0, "", ""]);
      const stranger = await hook("wake", { session_id: "sess-nobody" }).exited;
      assert.deepEqual([stranger.code, stranger.stderr], [0, ""]);
    });
  },
);

test("SessionEnd and a new turn's UserPromptSubmit both end a waiting wake hook", { timeout: 60_000 }, async () => {
  await withLiveServer(async ({ page, base, hook, waits }) => {
    await open(base, page, "sess-w");
    const first = hook("wake", { session_id: "sess-w" });
    await waits(1);
    const submitted = await hook("prompt-submit", { session_id: "sess-w", hook_event_name: "UserPromptSubmit" }).exited;
    assert.equal(submitted.code, 0);
    assert.deepEqual([(await first.exited).code, (await first.exited).stderr], [0, ""]);

    await tick(5);
    const second = hook("wake", { session_id: "sess-w" });
    await waits(1);
    await hook("session-end", { session_id: "sess-w", hook_event_name: "SessionEnd", reason: "other" }).exited;
    assert.deepEqual([(await second.exited).code, (await second.exited).stderr], [0, ""]);
  });
});

test(
  "a batch a poll took and never acked wakes the idle session once stranded, marked redelivered",
  { timeout: 60_000 },
  async () => {
    await withLiveServer(
      async ({ page, stateFile, base, hook }) => {
        const { key } = await open(base, page, "sess-w");
        await sendPrompt(base, key, "the poll died before its ack");
        const query = new URLSearchParams({ file: page, timeoutMs: "0", ack: "1", session_id: "sess-w" });
        const taken = await fetch(`${base}/api/poll?${query}`).then((res) => res.json());
        assert.ok(taken.delivery_id);
        // On a slow machine the batch is stranded before the hook is up, and it then wakes at once.
        const waking = hook("wake", { session_id: "sess-w" });
        // Bounded, so a hook that never wakes fails the test instead of holding the runner open.
        const result = await Promise.race([
          waking.exited,
          tick(20_000).then(() => {
            waking.child.kill();
            assert.fail("the wake hook did not wake for the stranded batch");
          }),
        ]);
        assert.equal(result.code, 2, result.stderr);
        assert.match(result.stderr, /the poll died before its ack/);
        assert.match(result.stderr, /redelivered/);
        const session = await new SessionStore(stateFile).findByKey(key);
        assert.equal(session.unacked_delivery, undefined, "acked by the wake hook this time");
      },
      { agentWaitStrandedMs: 300 },
    );
  },
);

test(
  "a wake hook whose Claude Code is gone leaves the batch unacked for the next taker",
  { timeout: 60_000 },
  async () => {
    await withLiveServer(async ({ page, stateFile, base, hook, waits }) => {
      const { key } = await open(base, page, "sess-w");
      const orphan = hook("wake", { session_id: "sess-w" }, { closeStderr: true });
      await waits(1);
      await sendPrompt(base, key, "nobody reads this pipe");
      const result = await orphan.exited;
      assert.equal(result.code, 0, "no wake without a reader");
      const session = await new SessionStore(stateFile).findByKey(key);
      assert.equal(session.unacked_delivery.prompts[0].prompt, "nobody reads this pipe");
      // The session's next poll gets the batch: it was taken, never lost.
      const query = new URLSearchParams({ file: page, timeoutMs: "0", ack: "1", session_id: "sess-w" });
      const redelivered = await fetch(`${base}/api/poll?${query}`).then((res) => res.json());
      assert.equal(redelivered.prompts[0].prompt, "nobody reads this pipe");
    });
  },
);
