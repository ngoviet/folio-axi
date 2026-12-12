import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import {
  applyDraftWrite,
  DraftTooLargeError,
  hasServableDrafts,
  MAX_DRAFT_PROMPTS,
  MAX_DRAFT_TABS,
  pruneSentDrafts,
  serializeDrafts,
} from "../src/review-drafts.js";
import { SessionStore } from "../src/session-store.js";

// Unsent review notes used to live only in the tab's sessionStorage: closing the tab (or a phone's
// in-app browser discarding it) lost them, and opening the page on another device showed none of
// them (upstream #323, PR 485). The chrome now mirrors them to the server, one record per tab.

let nextSeq = 0;
function write(session, payload, options) {
  nextSeq += 1;
  return applyDraftWrite(session, { seq: nextSeq, ...payload }, options);
}

// What a booting chrome names when it adopts a record: the tab and the `seq` it was served.
function seen(session, tab, reviewState = true) {
  return { tab, seq: session.drafts[tab].seq, review_state: reviewState };
}

function note(id, text = `note ${id}`) {
  return { prompt: text, selector: "main > p", tag: "p", prompt_id: id };
}

test("a tab's write is stored and served back to the next tab", () => {
  const session = { chat: [] };
  const changed = write(session, { tab: "tabA", queue: [note("p1")] }, { now: "2026-11-09T10:00:00.000Z" });
  assert.equal(changed, true);
  assert.deepEqual(serializeDrafts(session), [
    {
      tab: "tabA",
      seq: session.drafts.tabA.seq,
      queue: [note("p1")],
      review_state: null,
      updated_at: "2026-11-09T10:00:00.000Z",
    },
  ]);
  assert.equal(hasServableDrafts(session), true);
});

test("a write older than the tab's stored one is refused, so a late save never undoes a flush", () => {
  const session = {};
  const cardText = { card: { selector: "h1", text: "Half a thought" }, fields: [] };
  // S1 (queue only) is still in flight when the page is hidden and S2 (queue plus card text) is
  // flushed; S2 lands first.
  applyDraftWrite(session, { tab: "tabA", seq: 2, queue: [note("p1")], review_state: cardText });
  assert.equal(applyDraftWrite(session, { tab: "tabA", seq: 1, queue: [note("p1")] }), false);
  assert.deepEqual(serializeDrafts(session)[0].review_state, { card: cardText.card });
  assert.equal(applyDraftWrite(session, { tab: "tabA", seq: 2, queue: [] }), false, "a replay is not newer");
});

test("an emptied queue is no longer served, and an older write cannot bring it back", () => {
  const session = {};
  applyDraftWrite(session, { tab: "tabA", seq: 1, queue: [note("p1")] });
  assert.equal(applyDraftWrite(session, { tab: "tabA", seq: 3, queue: [] }), true);
  assert.deepEqual(serializeDrafts(session), []);
  assert.equal(hasServableDrafts(session), false, "an emptied record keeps only its seq");
  assert.equal(applyDraftWrite(session, { tab: "tabA", seq: 2, queue: [note("p1")] }), false);
  assert.deepEqual(serializeDrafts(session), []);
});

test("only an open card with text is kept as review state; question fields and disclosures never are", () => {
  const session = {};
  // The SDK lists every control of every question in `fields`, answered or not, and open <details>
  // are layout. Neither is a note: storing them kept answered pages alive for ever (review F1).
  const fields = [{ key: "question:plan", index: 0, type: "radio", value: "a", checked: false }];
  const reviewState = { card: { selector: "h1", text: "Tighten this" }, fields, details: ["#more"] };
  write(session, { tab: "tabA", queue: [], review_state: reviewState });
  assert.deepEqual(serializeDrafts(session)[0].review_state, { card: reviewState.card });
  write(session, { tab: "tabA", queue: [], review_state: { fields, details: ["#x"] } });
  assert.deepEqual(serializeDrafts(session), []);
  assert.equal(session.drafts.tabA.review_state, null, "nothing of the fields is stored");
  write(session, { tab: "tabA", queue: [], review_state: { card: { selector: "h1", text: "  " }, fields } });
  assert.deepEqual(serializeDrafts(session), []);
});

test("only queued notes count as something waiting; an open card's text alone does not", () => {
  const session = {};
  write(session, { tab: "tabA", queue: [], review_state: { card: { selector: "h1", text: "Half a thought" } } });
  assert.equal(serializeDrafts(session).length, 1, "the card is still served for a later tab");
  assert.equal(hasServableDrafts(session), false);
  write(session, { tab: "tabB", queue: [note("n1")] });
  assert.equal(hasServableDrafts(session), true);
});

test("records without queued notes make room, oldest first, before any write is refused", () => {
  const session = {};
  const card = (text) => ({ card: { selector: "h1", text } });
  for (let i = 0; i < MAX_DRAFT_TABS; i += 1) {
    const minute = String(i).padStart(2, "0");
    write(
      session,
      { tab: `cardTab${i}`, queue: [], review_state: card(`card ${i}`) },
      { now: `2026-11-09T10:${minute}:00.000Z` },
    );
  }
  // A ninth tab with a real note is saved; the oldest card-only record goes.
  write(session, { tab: "noteTab", queue: [note("n1")] }, { now: "2026-11-09T11:00:00.000Z" });
  const tabs = Object.keys(session.drafts);
  assert.equal(tabs.length, MAX_DRAFT_TABS);
  assert.ok(tabs.includes("noteTab"));
  assert.equal(tabs.includes("cardTab0"), false, "the oldest record without notes was evicted");
  // The writer's own record is always kept, even when it holds no notes.
  write(session, { tab: "lateCard", queue: [], review_state: card("late") }, { now: "2026-11-09T09:00:00.000Z" });
  assert.ok(session.drafts.lateCard);
});

test("a write not newer than the stored one is reported stale, with the stored seq", async () => {
  await withStore(async ({ store, key }) => {
    assert.deepEqual(await store.saveDrafts(key, { tab: "tabA", seq: 50, queue: [note("p1")] }), {
      changed: true,
      seq: 50,
    });
    // A reload after the clock went back starts below what the server holds.
    assert.deepEqual(await store.saveDrafts(key, { tab: "tabA", seq: 20, queue: [] }), { changed: false, seq: 50 });
  });
});

test("an answered and sent question page is not kept alive by its form fields (review F1)", async () => {
  await withStore(async ({ store, key, stateFile }) => {
    const fields = [
      { key: "question:plan", index: 0, type: "radio", value: "a", checked: true },
      { key: "question:plan", index: 1, type: "radio", value: "b", checked: false },
    ];
    await store.saveDrafts(key, { tab: "tabA", seq: 1, queue: [note("n1")], review_state: { fields } });
    await store.queuePrompts(key, { prompts: [note("n1")] });
    await store.takeFeedback(key);
    await store.saveDrafts(key, { tab: "tabA", seq: 2, queue: [], review_state: { fields } });
    const state = JSON.parse(await readFile(stateFile, "utf8"));
    assert.equal(hasServableDrafts(state.sessions[key]), false);
    const DAY = 24 * 60 * 60 * 1000;
    state.sessions[key].updated_at = new Date(Date.now() - 30 * DAY).toISOString();
    await store.writeState(state);
    assert.equal((await store.endStaleSessions(14 * DAY)).length, 1, "the stale sweep ends the page");
  });
});

test("a chrome-generated ending sentence is never stored as the reviewer's draft", () => {
  const session = {};
  write(session, {
    tab: "tabA",
    queue: [note("p1"), { ...note("gen", "Review accepted. No comments."), _lavishAcceptance: true }],
  });
  assert.deepEqual(
    serializeDrafts(session)[0].queue.map((prompt) => prompt.prompt_id),
    ["p1"],
  );
});

test("adopting retires the other tabs' records in the same write", () => {
  const session = {};
  write(session, { tab: "tabA", queue: [note("p1")] }, { now: "2026-11-09T10:00:00.000Z" });
  write(
    session,
    { tab: "tabB", queue: [note("p1")], adopted: [seen(session, "tabA")] },
    { now: "2026-11-09T10:01:00.000Z" },
  );
  assert.deepEqual(
    serializeDrafts(session).map((record) => record.tab),
    ["tabB"],
  );
});

test("acknowledged prompts are never stored or served as drafts", () => {
  const session = { chat: [{ role: "user", text: "sent", prompt_id: "p1" }], chat_ack_ids: ["p2"] };
  write(session, { tab: "tabA", queue: [note("p1"), note("p2"), note("p3")] });
  assert.deepEqual(
    serializeDrafts(session)[0].queue.map((prompt) => prompt.prompt_id),
    ["p3"],
  );
  // A record written before the send was acknowledged is filtered on the way out too.
  session.chat.push({ role: "user", text: "sent", prompt_id: "p3" });
  assert.deepEqual(serializeDrafts(session), []);
  assert.equal(hasServableDrafts(session), false);
});

test("entries without a prompt identity, duplicates, and non-objects are dropped", () => {
  const session = {};
  write(session, {
    tab: "tabA",
    queue: [note("p1"), note("p1", "dup"), { prompt: "no id" }, "junk", null, note("bad id!")],
  });
  assert.deepEqual(serializeDrafts(session)[0].queue, [note("p1")]);
});

test("a write needs a well-formed tab id and sequence", () => {
  assert.throws(() => applyDraftWrite({}, { tab: "../etc", seq: 1, queue: [] }), TypeError);
  assert.throws(() => applyDraftWrite({}, { seq: 1, queue: [] }), TypeError);
  assert.throws(() => applyDraftWrite({}, { tab: "tabA", queue: [] }), TypeError);
  assert.throws(() => applyDraftWrite({}, { tab: "tabA", seq: 0, queue: [] }), TypeError);
});

test("records are bounded, and a write over a cap is refused rather than dropping notes", () => {
  const session = {};
  for (let i = 0; i < MAX_DRAFT_TABS; i += 1) {
    const minute = String(i).padStart(2, "0");
    write(session, { tab: `tab${i}`, queue: [note(`p${i}`)] }, { now: `2026-11-09T10:${minute}:00.000Z` });
  }
  const tabs = serializeDrafts(session).map((record) => record.tab);
  assert.equal(tabs.length, MAX_DRAFT_TABS);
  assert.equal(tabs[0], `tab${MAX_DRAFT_TABS - 1}`, "most recent first");

  // Evicting another tab's record would drop its notes without a word. Refusing the write makes
  // the writing chrome say that its newest notes are only in this tab.
  const full = JSON.stringify(session);
  assert.throws(() => write(session, { tab: "tabExtra", queue: [note("x1")] }), DraftTooLargeError);
  assert.equal(JSON.stringify(session), full);
  // A writer that adopted another record frees its slot: the emptied record is evicted first.
  write(session, { tab: "tabExtra", queue: [note("p0"), note("x1")], adopted: [seen(session, "tab0")] });
  assert.deepEqual(
    serializeDrafts(session)
      .map((record) => record.tab)
      .sort(),
    ["tab1", "tab2", "tab3", "tab4", "tab5", "tab6", "tab7", "tabExtra"],
  );

  // Cutting the queue would drop notes without a word too.
  const before = JSON.stringify(session);
  const many = Array.from({ length: MAX_DRAFT_PROMPTS + 1 }, (_, i) => note(`q${i}`));
  assert.throws(() => write(session, { tab: "tab1", queue: many }), DraftTooLargeError);
  assert.equal(JSON.stringify(session), before);
  const most = Array.from({ length: MAX_DRAFT_PROMPTS }, (_, i) => note(`q${i}`));
  write(session, { tab: "tab1", queue: most });
  assert.equal(serializeDrafts(session).find((record) => record.tab === "tab1")?.queue.length, MAX_DRAFT_PROMPTS);
});

test("an oversized record is refused and changes nothing", () => {
  const session = {};
  write(session, { tab: "tabA", queue: [note("p1")] });
  const before = JSON.stringify(session);
  assert.throws(() => write(session, { tab: "tabA", queue: [note("p2", "x".repeat(300 * 1024))] }), DraftTooLargeError);
  assert.equal(JSON.stringify(session), before);
});

test("pruneSentDrafts drops sent notes from every tab's record", () => {
  const session = {};
  write(session, { tab: "tabA", queue: [note("p1"), note("p2")] });
  write(session, { tab: "tabB", queue: [note("p1")] });
  assert.equal(pruneSentDrafts(session, ["p1"]), true);
  assert.deepEqual(
    serializeDrafts(session).map((record) => [record.tab, record.queue.map((prompt) => prompt.prompt_id)]),
    [["tabA", ["p2"]]],
  );
  assert.equal(pruneSentDrafts(session, ["p9"]), false);
  assert.equal(pruneSentDrafts(session, ["p2"]), true);
  assert.deepEqual(serializeDrafts(session), []);
});

test("an adopting write that could not take the card text keeps it but retires the queue", () => {
  const session = {};
  const card = { card: { selector: "h1", text: "Half a thought" } };
  write(
    session,
    { tab: "tabA", queue: [note("n1"), note("n2")], review_state: card },
    { now: "2026-11-09T10:00:00.000Z" },
  );
  write(session, { tab: "tabB", queue: [note("n1")], review_state: null }, { now: "2026-11-09T10:00:30.000Z" });
  // Tab C takes both queues; it has a card of its own, so it cannot take tab A's.
  write(
    session,
    {
      tab: "tabC",
      queue: [note("n1")],
      adopted: [seen(session, "tabA", false), seen(session, "tabB", false)],
    },
    { now: "2026-11-09T10:01:00.000Z" },
  );
  assert.deepEqual(
    serializeDrafts(session).map((record) => [
      record.tab,
      record.queue.map((prompt) => prompt.prompt_id),
      record.review_state,
    ]),
    [
      ["tabC", ["n1"], null],
      ["tabA", [], card],
    ],
    "n2, removed in tab C, does not come back; tab B had no card text, so its record is gone",
  );
  write(session, { tab: "tabD", queue: [], adopted: [seen(session, "tabA")] });
  assert.deepEqual(
    serializeDrafts(session).map((record) => record.tab),
    ["tabC"],
  );
});

test("two tabs: adoption retires only a record still at the seq the adopting tab saw", () => {
  const session = {};
  write(session, { tab: "tabA", queue: [note("p1")] }, { now: "2026-11-09T10:00:00.000Z" });
  const observed = seen(session, "tabA");
  // Tab A, still open, saves another note after tab B booted but before B's adoption lands.
  write(session, { tab: "tabA", queue: [note("p1"), note("p2")] }, { now: "2026-11-09T10:00:10.000Z" });
  write(session, { tab: "tabB", queue: [note("p1")], adopted: [observed] }, { now: "2026-11-09T10:00:20.000Z" });
  assert.deepEqual(
    serializeDrafts(session).map((record) => [record.tab, record.queue.map((prompt) => prompt.prompt_id)]),
    [
      ["tabB", ["p1"]],
      ["tabA", ["p1", "p2"]],
    ],
    "tab B never received p2, so tab A's newer record is left alone",
  );
});

test("an adopted record keeps its seq, so a delayed older write from that tab is refused", () => {
  const session = {};
  applyDraftWrite(session, { tab: "tabA", seq: 2, queue: [note("p1")] });
  applyDraftWrite(session, {
    tab: "tabB",
    seq: 10,
    queue: [],
    adopted: [{ tab: "tabA", seq: 2, review_state: true }],
  });
  assert.equal(session.drafts.tabA.seq, 2, "the adopted record stays as an empty tombstone");
  // Tab A's older save (seq 1) was still in flight and lands last.
  assert.equal(applyDraftWrite(session, { tab: "tabA", seq: 1, queue: [note("p1"), note("p0")] }), false);
  assert.deepEqual(serializeDrafts(session), []);
});

test("adoption tombstones are bounded by the tab cap and evicted before live records", () => {
  const session = {};
  for (let i = 0; i < MAX_DRAFT_TABS; i += 1) write(session, { tab: `old${i}`, queue: [note(`o${i}`)] });
  write(session, {
    tab: "adopter",
    queue: [],
    adopted: Array.from({ length: MAX_DRAFT_TABS }, (_, i) => seen(session, `old${i}`)),
  });
  write(session, { tab: "live", queue: [note("l1")] });
  assert.equal(Object.keys(session.drafts).length, MAX_DRAFT_TABS);
  assert.ok(session.drafts.live);
});

// Store level: the drafts live in state.json, written under the store lock and the temp-file rename.

async function withStore(fn) {
  const dir = await mkdtemp(path.join(tmpdir(), "folio-drafts-"));
  try {
    const artifact = path.join(dir, "page.html");
    await writeFile(artifact, "<!doctype html><title>Drafts</title><h1>hi</h1>");
    const stateFile = path.join(dir, "state.json");
    const store = new SessionStore(stateFile);
    const session = await store.upsertSession(artifact, "http://127.0.0.1/session/x");
    return await fn({ store, key: session.key, artifact, stateFile });
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 10 });
  }
}

async function storedSession(stateFile, key) {
  return JSON.parse(await readFile(stateFile, "utf8")).sessions[key];
}

test("saveDrafts persists a tab's notes, survives a reopen, and refuses an ended page", async () => {
  await withStore(async ({ store, key, artifact, stateFile }) => {
    assert.equal(await store.saveDrafts("0000000000000000", { tab: "tabA", seq: 1, queue: [] }), null);
    assert.deepEqual(await store.saveDrafts(key, { tab: "tabA", seq: 1, queue: [note("p1")] }), {
      changed: true,
      seq: 1,
    });
    assert.deepEqual(await store.saveDrafts(key, { tab: "tabA", seq: 1, queue: [note("p1")] }), {
      changed: false,
      seq: 1,
    });

    // `upsertSession` rebuilds the record and drops every field it does not list.
    await store.upsertSession(artifact, "http://127.0.0.1/session/x");
    assert.deepEqual(
      serializeDrafts(await storedSession(stateFile, key)).map((record) => record.queue.map((p) => p.prompt_id)),
      [["p1"]],
    );

    await store.endSession(key, "agent");
    assert.deepEqual(await store.saveDrafts(key, { tab: "tabA", seq: 2, queue: [] }), {
      ended: true,
      ended_by: "agent",
    });
    assert.equal(hasServableDrafts(await storedSession(stateFile, key)), true, "an ended page keeps its drafts");
  });
});

test("a sent note is pruned from every tab's draft under the accept's lock", async () => {
  await withStore(async ({ store, key, stateFile }) => {
    await store.saveDrafts(key, { tab: "tabA", seq: 1, queue: [note("p1"), note("p2")] });
    await store.saveDrafts(key, { tab: "tabB", seq: 1, queue: [note("p1")] });
    await store.queuePrompts(key, { prompts: [note("p1")] });
    const session = await storedSession(stateFile, key);
    assert.deepEqual(
      serializeDrafts(session).map((record) => [record.tab, record.queue.map((p) => p.prompt_id)]),
      [["tabA", ["p2"]]],
    );
    assert.deepEqual(
      session.prompts.map((prompt) => prompt.prompt),
      ["note p1"],
      "only the sent note reached the agent's queue",
    );
  });
});

test("drafts of an ended page go when its record is pruned", async () => {
  await withStore(async ({ store, key, stateFile }) => {
    await store.saveDrafts(key, { tab: "tabA", seq: 1, queue: [note("p1")] });
    await store.endSession(key, "agent");
    const DAY = 24 * 60 * 60 * 1000;
    assert.deepEqual(await store.pruneEndedSessions(7 * DAY, Date.now() + 8 * DAY), [key]);
    assert.equal(await storedSession(stateFile, key), undefined);
  });
});

// An image pasted into a note that was queued but not sent has no other owner: without this the
// sweeper reaps it after the TTL, and the later send is refused as a whole, image-free notes too.
test("an image on an unsent note stays referenced until the note leaves every draft", async () => {
  await withStore(async ({ store, key }) => {
    const withImage = { ...note("p1"), attachments: [{ id: "abc.png" }] };
    await store.saveDrafts(key, { tab: "tabA", seq: 1, queue: [withImage, note("p2")] });
    assert.deepEqual([...(await store.referencedAttachmentIds())], [`${key}/abc.png`]);

    // A page that ended keeps its drafts, so it keeps their images until the record is pruned.
    await store.endSession(key, "agent");
    assert.deepEqual([...(await store.referencedAttachmentIds())], [`${key}/abc.png`]);
  });
  await withStore(async ({ store, key }) => {
    const withImage = { ...note("p1"), attachments: [{ id: "abc.png" }] };
    await store.saveDrafts(key, { tab: "tabA", seq: 1, queue: [withImage] });
    await store.saveDrafts(key, { tab: "tabA", seq: 2, queue: [] });
    assert.deepEqual([...(await store.referencedAttachmentIds())], []);
  });
});
