import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { resolveStaleOpenMs, serve } from "../src/server.js";
import { canonicalFile, sessionKey, SessionStore } from "../src/session-store.js";

// Folio: open pages nobody came back to used to stay open, and in state.json, for ever (measured
// 20/11: 182 of 219 pages open, 99 untouched for over a week). The server now ends the ones
// untouched for FOLIO_AXI_STALE_OPEN_DAYS that have nothing waiting and nobody there.

const DAY = 24 * 60 * 60 * 1000;
const RETENTION = 7 * DAY;
const STALE = 14 * DAY;

async function withDir(fn) {
  const dir = await mkdtemp(path.join(tmpdir(), "folio-stale-"));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 10 });
  }
}

const iso = (ms) => new Date(ms).toISOString();

function record(key, extra = {}) {
  return { key, file: `/${key}.html`, status: "open", prompts: [], chat: [], delivery_seq: 0, ...extra };
}

test("endStaleSessions ends only open pages that are old, idle and have nothing waiting", async () => {
  await withDir(async (dir) => {
    const now = Date.now();
    const old = iso(now - 20 * DAY);
    const store = new SessionStore(path.join(dir, "state.json"));
    await store.writeState({
      sessions: {
        stale: record("stale", { updated_at: old, owner_session_id: "s1", owner_closed_at: old }),
        fresh: record("fresh", { updated_at: iso(now - 13 * DAY) }),
        queued: record("queued", { updated_at: old, status: "feedback", prompts: [{ prompt: "x" }] }),
        unacked: record("unacked", { updated_at: old, unacked_delivery: { id: "d1", prompts: [{ prompt: "y" }] } }),
        failed: record("failed", { updated_at: old, artifact_failures: [{ kind: "artifact-unavailable" }] }),
        polled: record("polled", { updated_at: old }),
        userEnded: record("userEnded", { updated_at: old, status: "ended", ended_by: "user" }),
        undated: record("undated"),
      },
    });

    const ended = await store.endStaleSessions(STALE, { now, isBusy: (key) => key === "polled" });
    assert.deepEqual(
      ended.map((session) => session.key),
      ["stale"],
    );

    const state = JSON.parse(await readFile(path.join(dir, "state.json"), "utf8")).sessions;
    assert.equal(state.stale.status, "ended");
    // Agent-ended, so a plain `folio-axi <file>` reopens it; the reason says nobody chose this.
    assert.equal(state.stale.ended_by, "agent");
    assert.equal(state.stale.ended_reason, "stale");
    assert.equal(state.stale.ended_at, iso(now));
    assert.equal(state.stale.updated_at, old, "updated_at still says when the page was last used");
    assert.equal(state.stale.owner_closed_at, old);
    for (const key of ["fresh", "polled", "undated"]) assert.equal(state[key].status, "open", key);
    assert.equal(state.queued.status, "feedback");
    assert.equal(state.unacked.status, "open");
    assert.equal(state.failed.status, "open");
    assert.deepEqual(
      { by: state.userEnded.ended_by, reason: state.userEnded.ended_reason },
      { by: "user", reason: undefined },
      "a page the user ended keeps needing --reopen",
    );
  });
});

test("a page holding the reviewer's unsent notes is not ended as stale", async () => {
  await withDir(async (dir) => {
    const now = Date.now();
    const old = iso(now - 20 * DAY);
    const draft = { prompt: "Shorter title", selector: "h1", tag: "h1", prompt_id: "n1" };
    const store = new SessionStore(path.join(dir, "state.json"));
    await store.writeState({
      sessions: {
        drafted: record("drafted", {
          updated_at: old,
          drafts: { tabA: { queue: [draft], review_state: null, seq: 5, updated_at: old } },
        }),
        // A record emptied by adoption keeps only its seq: nothing is waiting there.
        emptied: record("emptied", {
          updated_at: old,
          drafts: { tabA: { queue: [], review_state: null, seq: 5, updated_at: old } },
        }),
        // A draft the transcript already acknowledges was sent; it is not waiting either.
        sent: record("sent", {
          updated_at: old,
          chat: [{ role: "user", text: "Shorter title", prompt_id: "n1" }],
          drafts: { tabA: { queue: [draft], review_state: null, seq: 5, updated_at: old } },
        }),
      },
    });
    const ended = await store.endStaleSessions(STALE, { now });
    assert.deepEqual(ended.map((session) => session.key).sort(), ["emptied", "sent"]);
    const state = JSON.parse(await readFile(path.join(dir, "state.json"), "utf8")).sessions;
    assert.equal(state.drafted.status, "open", "the unsent note is something waiting");
  });
});

test("an auto-ended page keeps its full retention window, counted from when it was auto-ended", async () => {
  await withDir(async (dir) => {
    const endedAt = Date.now();
    const store = new SessionStore(path.join(dir, "state.json"));
    await store.writeState({ sessions: { stale: record("stale", { updated_at: iso(endedAt - 40 * DAY) }) } });
    await store.endStaleSessions(STALE, { now: endedAt });

    // The same startup's prune, and every prune inside the window, leaves it alone although its
    // last update is far older than the retention.
    assert.deepEqual(await store.pruneEndedSessions(RETENTION, endedAt), []);
    assert.deepEqual(await store.pruneEndedSessions(RETENTION, endedAt + RETENTION - 1000), []);
    assert.deepEqual(await store.pruneEndedSessions(RETENTION, endedAt + RETENTION + 1000), ["stale"]);
  });
});

test("an explicit end over an auto-ended page is no longer stale", async () => {
  await withDir(async (dir) => {
    const store = new SessionStore(path.join(dir, "state.json"));
    await store.writeState({ sessions: { stale: record("stale", { updated_at: iso(Date.now() - 40 * DAY) }) } });
    await store.endStaleSessions(STALE);
    const session = await store.endSession("stale", "user");
    assert.equal(session.ended_by, "user");
    assert.equal(session.ended_reason, undefined);
    assert.equal(session.ended_at, undefined);
  });
});

test("FOLIO_AXI_STALE_OPEN_DAYS defaults to 14 days and only 0 or off disables it", () => {
  assert.equal(resolveStaleOpenMs({}), 14 * DAY);
  assert.equal(resolveStaleOpenMs({ FOLIO_AXI_STALE_OPEN_DAYS: "" }), 14 * DAY);
  assert.equal(resolveStaleOpenMs({ FOLIO_AXI_STALE_OPEN_DAYS: " 30 " }), 30 * DAY);
  assert.equal(resolveStaleOpenMs({ FOLIO_AXI_STALE_OPEN_DAYS: "0.5" }), DAY / 2);
  assert.equal(resolveStaleOpenMs({ FOLIO_AXI_STALE_OPEN_DAYS: "0" }), null);
  assert.equal(resolveStaleOpenMs({ FOLIO_AXI_STALE_OPEN_DAYS: "OFF" }), null);
  for (const typo of ["-3", "soon", "0.0", "NaN"]) {
    assert.equal(resolveStaleOpenMs({ FOLIO_AXI_STALE_OPEN_DAYS: typo }), 14 * DAY, typo);
  }
});

async function seedPages(dir, names, updatedAt) {
  const sessions = {};
  const pages = {};
  for (const name of names) {
    const file = path.join(dir, `${name}.html`);
    await writeFile(file, `<!doctype html><title>${name}</title><p>${name}</p>`);
    const canonical = await canonicalFile(file);
    const key = sessionKey(canonical);
    pages[name] = { file: canonical, key };
    sessions[key] = {
      key,
      file: canonical,
      url: `http://127.0.0.1/session/${key}`,
      status: "open",
      prompts: [],
      chat: [{ role: "agent", text: `kept ${name}`, at: updatedAt }],
      delivery_seq: 0,
      updated_at: updatedAt,
    };
  }
  await writeFile(path.join(dir, "state.json"), JSON.stringify({ sessions }));
  return pages;
}

function startServer(dir, options = {}) {
  return serve({
    port: 0,
    stateFile: path.join(dir, "state.json"),
    version: "9.9.9-test",
    env: {},
    detectTailscale: null,
    hosts: ["127.0.0.1"],
    log: () => {},
    idleTimeoutMs: null,
    ...options,
  });
}

async function waitFor(check, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return null;
}

test(
  "the server ends a forgotten page after clients had time to reattach, and a plain open brings it back",
  { timeout: 20_000 },
  async () => {
    await withDir(async (dir) => {
      const pages = await seedPages(dir, ["forgotten", "polled"], iso(Date.now() - 20 * DAY));
      const store = new SessionStore(path.join(dir, "state.json"));
      // Long enough for the poll below to attach first, even with other suites loading the machine.
      const server = await startServer(dir, { staleSweepDelayMs: 2000 });
      const base = `http://127.0.0.1:${server.port}`;
      const controller = new AbortController();
      try {
        // A poll that reconnects after the restart, before the pass runs, keeps its page.
        const waiting = fetch(`${base}/api/poll?${new URLSearchParams({ file: pages.polled.file })}`, {
          signal: controller.signal,
        }).catch(() => null);
        await waitFor(async () => {
          const health = await fetch(`${base}/health`).then((response) => response.json());
          return health.listeners.length === 1;
        });
        assert.equal((await store.findByKey(pages.forgotten.key)).status, "open", "not ended at startup itself");

        const ended = await waitFor(async () => {
          const session = await store.findByKey(pages.forgotten.key);
          return session.status === "ended" ? session : null;
        });
        assert.ok(ended, "the forgotten page was not ended");
        assert.deepEqual({ by: ended.ended_by, reason: ended.ended_reason }, { by: "agent", reason: "stale" });
        assert.equal((await store.findByKey(pages.polled.key)).status, "open", "a page with a live poll was ended");
        // Ending the last idle page must not take the server down with it.
        assert.equal((await fetch(`${base}/health`)).status, 200);

        const reopened = await fetch(`${base}/api/sessions`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ file: pages.forgotten.file }),
        }).then((response) => response.json());
        assert.equal(reopened.status, "opened", "a plain open, no --reopen");
        const back = await store.findByKey(pages.forgotten.key);
        assert.equal(back.status, "open");
        assert.equal(back.chat[0].text, "kept forgotten", "the conversation came back with it");
        assert.equal(back.ended_reason, undefined);
        void waiting;
      } finally {
        controller.abort();
        await server.close();
      }
    });
  },
);

test("FOLIO_AXI_STALE_OPEN_DAYS=0 leaves forgotten pages open", { timeout: 20_000 }, async () => {
  await withDir(async (dir) => {
    const pages = await seedPages(dir, ["forgotten"], iso(Date.now() - 400 * DAY));
    const server = await startServer(dir, { env: { FOLIO_AXI_STALE_OPEN_DAYS: "0" }, staleSweepDelayMs: 50 });
    try {
      await new Promise((resolve) => setTimeout(resolve, 400));
      const session = await new SessionStore(path.join(dir, "state.json")).findByKey(pages.forgotten.key);
      assert.equal(session.status, "open");
    } finally {
      await server.close();
    }
  });
});

// Folio: a waiting poll that respawns the server hands it that poll's environment, so a setting
// that lived only in some sessions' environments was lost with the restart. `staleOpenDays` in
// <state dir>/config.json is read by every server whoever started it.
// What became of a 400-day-old page once the sweep had its chance, under one configuration.
async function forgottenPageStatus({ config, env = {}, options = {} }) {
  return withDir(async (dir) => {
    const pages = await seedPages(dir, ["forgotten"], iso(Date.now() - 400 * DAY));
    if (config !== undefined) await writeFile(path.join(dir, "config.json"), config);
    const store = new SessionStore(path.join(dir, "state.json"));
    const server = await startServer(dir, { env, staleSweepDelayMs: 50, ...options });
    try {
      const ended = await waitFor(async () => (await store.findByKey(pages.forgotten.key)).status === "ended", 1200);
      return ended ? "ended" : "open";
    } finally {
      await server.close();
    }
  });
}

test("staleOpenDays in config.json is read when the environment has none", { timeout: 30_000 }, async () => {
  assert.equal(await forgottenPageStatus({ config: JSON.stringify({ staleOpenDays: 0 }) }), "open");
  assert.equal(await forgottenPageStatus({ config: JSON.stringify({ staleOpenDays: "off" }) }), "open");
  // 400 days old against a 500-day limit from the file: not stale yet.
  assert.equal(await forgottenPageStatus({ config: JSON.stringify({ staleOpenDays: 500 }) }), "open");
  assert.equal(await forgottenPageStatus({ config: JSON.stringify({ staleOpenDays: "30" }) }), "ended");
});

test("the environment and an explicit option win over staleOpenDays in config.json", { timeout: 30_000 }, async () => {
  const off = JSON.stringify({ staleOpenDays: 0 });
  assert.equal(await forgottenPageStatus({ config: off, env: { FOLIO_AXI_STALE_OPEN_DAYS: "30" } }), "ended");
  assert.equal(
    await forgottenPageStatus({
      config: JSON.stringify({ staleOpenDays: 30 }),
      env: { FOLIO_AXI_STALE_OPEN_DAYS: "0" },
    }),
    "open",
  );
  // An environment typo is still the environment's answer (the default), not a reason to read the file.
  assert.equal(await forgottenPageStatus({ config: off, env: { FOLIO_AXI_STALE_OPEN_DAYS: "soon" } }), "ended");
  assert.equal(
    await forgottenPageStatus({ config: JSON.stringify({ staleOpenDays: 30 }), options: { staleOpenMs: null } }),
    "open",
  );
});

test(
  "a bad staleOpenDays or a broken config.json falls back to 14 days without failing startup",
  { timeout: 30_000 },
  async () => {
    for (const config of [
      '{"staleOpenDays":"soon"}',
      '{"staleOpenDays":-3}',
      '{"staleOpenDays":[0]}',
      "{ not json",
      "[]",
    ]) {
      assert.equal(await forgottenPageStatus({ config }), "ended", config);
    }
  },
);
