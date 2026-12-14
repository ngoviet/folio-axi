import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { run } from "./helpers/browser-driver.js";

// Note threads (docs/reference.md, Note threads) in a real browser: an agent reply aimed at a note
// sits under that note, Reply answers inside the thread with the keyboard alone, the answer reaches
// the agent tied to its note, and the reviewer stays where they were. Opt-in like the other
// browser suites: FOLIO_AXI_BROWSER_E2E=1 node --test test/note-threads.browser.test.js
const runBrowserE2e = process.env.FOLIO_AXI_BROWSER_E2E === "1";

async function freePort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen({ port: 0, host: "127.0.0.1" }, () => resolve(undefined));
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("failed to allocate a TCP port");
  await new Promise((resolve) => server.close(() => resolve(undefined)));
  return address.port;
}

const ARTIFACT = `<!doctype html>
<html><head><meta charset="utf-8"><title>Thread fixture</title></head>
<body><h2 id="phase-1">Phase 1: Discovery</h2><p>List every service.</p>
<footer><a href="https://example.com/wiki">old wiki</a></footer></body></html>`;

const NOTES = [
  { uid: "", prompt: "Rename this phase", selector: "h2#phase-1", tag: "h2", text: "Phase 1: Discovery" },
  { uid: "", prompt: "Drop the wiki link", selector: "footer > a", tag: "a", text: "old wiki" },
  { uid: "", prompt: "Can it fit on one screen?", selector: "", tag: "message", text: "Freeform message" },
];

const MEASURE = `() => {
  const note = document.querySelector('#chatLog .bubble.user.has-thread');
  const panel = document.getElementById("panelScroll");
  const reply = note && note.querySelector('.thread-reply[data-note="n1"]');
  const log = document.getElementById("chatLog");
  const logStyle = getComputedStyle(log);
  return JSON.stringify({
    noteWidth: note ? Math.round(note.getBoundingClientRect().width) : 0,
    logWidth: Math.round(log.clientWidth - parseFloat(logStyle.paddingLeft) - parseFloat(logStyle.paddingRight)),
    agentHtml: note ? note.querySelector(".thread-entry.agent .chat-md")?.innerHTML : null,
    replyName: reply ? reply.getAttribute("aria-label") : null,
    replyHeight: reply ? reply.getBoundingClientRect().height : 0,
    bubbles: document.querySelectorAll("#chatLog > .bubble:not(.agent-working)").length,
    scrollTop: Math.round(panel.scrollTop),
  });
}`;

const OPEN_REPLY = `() => {
  const panel = document.getElementById("panelScroll");
  panel.scrollTop = 0;
  document.querySelector('.thread-reply[data-note="n1"]').click();
  const input = document.activeElement;
  return JSON.stringify({
    focused: input.className + ":" + input.dataset.note,
    fontSize: getComputedStyle(input).fontSize,
    right: input.getBoundingClientRect().right,
    viewport: innerWidth,
    scrollTop: Math.round(panel.scrollTop),
  });
}`;

const AFTER_SEND = `() => {
  const active = document.activeElement;
  const note = document.querySelector('#chatLog .bubble.user.has-thread');
  const entries = [...note.querySelectorAll(".thread-entry")].map((entry) => entry.className + ":" + entry.querySelector(".bubble-text, .chat-md")?.textContent);
  return JSON.stringify({
    active: active.className + ":" + (active.dataset ? active.dataset.note : ""),
    entries,
    queued: document.getElementById("queuedLog").children.length,
    scrollTop: Math.round(document.getElementById("panelScroll").scrollTop),
  });
}`;

// One throwaway Folio server and Chrome session per test, with the three notes delivered and the
// agent's answer under n1 (and under n2 unless `answerSecond` is false).
async function withReview(fn, { answerSecond = true } = {}) {
  const temp = await mkdtemp(path.join(tmpdir(), "folio-threads-"));
  const port = await freePort();
  const folioEnv = {
    FOLIO_AXI_PORT: String(port),
    FOLIO_AXI_STATE_DIR: path.join(temp, "state"),
    FOLIO_AXI_NO_OPEN: "1",
    FOLIO_AXI_HOST: "127.0.0.1",
    FOLIO_AXI_LINK_HOST: "127.0.0.1",
    FOLIO_SESSION_ID: "",
  };
  const chromeEnv = {
    CHROME_DEVTOOLS_AXI_SESSION: `folio-threads-${process.pid}`,
    CHROME_DEVTOOLS_AXI_USER_DATA_DIR: path.join(temp, "chrome"),
  };
  const folio = (...args) => run(process.execPath, ["bin/folio-axi.js", ...args], folioEnv, 30_000);
  const chrome = (...args) => run("chrome-devtools-axi", args, chromeEnv);

  function evaluate(expression) {
    const output = chrome("eval", expression);
    const raw = output.match(/result:\s*("(?:[^"\\]|\\.)*")/s)?.[1];
    assert.ok(raw, output);
    let value = JSON.parse(raw);
    while (typeof value === "string") {
      try {
        value = JSON.parse(value);
      } catch {
        break;
      }
    }
    return value;
  }

  function wait(ms) {
    run("chrome-devtools-axi", ["wait", String(ms)], chromeEnv, ms + 45_000);
  }

  try {
    const artifact = path.join(temp, "review.html");
    await writeFile(artifact, ARTIFACT);
    const url = folio(artifact, "--no-open").match(/url:\s*"([^"]+)"/)?.[1];
    assert.ok(url);
    const base = new URL(url).origin;
    const key = new URL(url).pathname.split("/").pop();
    const queued = await fetch(`${base}/api/${key}/prompts`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: base },
      body: JSON.stringify({ prompts: NOTES }),
    });
    assert.equal(queued.status, 200);
    assert.match(folio("poll", artifact, "--timeout-ms", "2000"), /prompts\[3\]\{note,/);
    folio("reply", artifact, "--agent-reply", "Renamed it to **Inventory**.", "--to", "n1");
    if (answerSecond)
      folio("reply", artifact, "--agent-reply", "Kept the link: the wiki is still current.", "--to", "n2");

    // Open the page before emulating: on Windows the driver has no page to resize until then.
    chrome("open", url);
    chrome("emulate", "--viewport", "1440x900x1");
    wait(3000);
    await fn({ folio, chrome, evaluate, wait, url, artifact });
  } finally {
    run(process.execPath, ["bin/folio-axi.js", "stop", "--port", String(port)], folioEnv, 15_000);
    run("chrome-devtools-axi", ["stop"], chromeEnv);
    await rm(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
  }
}

test(
  "a note's thread shows the agent's answer, takes the reviewer's answer by keyboard, and keeps them at the note",
  { skip: !runBrowserE2e, timeout: 300_000 },
  () =>
    withReview(async ({ folio, chrome, evaluate, wait, url, artifact }) => {
      const shown = evaluate(MEASURE);
      assert.equal(shown.agentHtml, "<p>Renamed it to <strong>Inventory</strong>.</p>");
      assert.equal(shown.bubbles, 3, `the answers sit inside their notes: ${JSON.stringify(shown)}`);
      assert.ok(
        shown.noteWidth >= shown.logWidth - 1,
        `a note with a thread takes the column: ${JSON.stringify(shown)}`,
      );
      assert.match(String(shown.replyName), /^(Reply to this note|Trả lời ghi chú này)$/);
      assert.ok(shown.replyHeight >= 24, `Reply is a comfortable target: ${JSON.stringify(shown)}`);

      const editor = evaluate(OPEN_REPLY);
      assert.equal(editor.focused, "thread-input:n1", "Reply puts the caret in the thread's box");
      chrome("type", "Call it <Audit> only");
      chrome("press", "Enter");
      wait(2000);

      const sent = evaluate(AFTER_SEND);
      assert.equal(sent.active, "thread-reply:n1", `focus stays at the note: ${JSON.stringify(sent)}`);
      assert.equal(sent.queued, 0);
      assert.deepEqual(
        sent.entries.map((entry) => entry.split(":")[0]),
        ["thread-entry agent", "thread-entry user"],
        JSON.stringify(sent),
      );
      assert.match(sent.entries[1], /Call it <Audit> only$/, "the reviewer's words are shown as typed");
      assert.ok(sent.scrollTop <= editor.scrollTop + 200, `the panel stays at the note: ${JSON.stringify(sent)}`);

      const delivered = folio("poll", artifact, "--timeout-ms", "2000");
      assert.match(delivered, /prompts\[1\]\{note,reply_to,uid,prompt,selector,tag,text\}:/);
      assert.match(delivered, /\n {2}n4,n1,"",Call it <Audit> only,h2#phase-1,reply,Rename this phase\n/);

      // Phone width: the box takes 16px text (no iOS zoom) and stays inside the screen.
      chrome("emulate", "--viewport", "390x844x3,mobile,touch");
      chrome("open", url);
      wait(3000);
      evaluate(`() => { document.getElementById("panelHead").click(); return "ok"; }`);
      wait(800);
      const phone = evaluate(OPEN_REPLY);
      assert.equal(phone.fontSize, "16px");
      assert.ok(phone.right <= phone.viewport, `the box fits the phone: ${JSON.stringify(phone)}`);
    }),
);

const REPLY_STATE = `() => {
  const note = document.querySelector('#chatLog .bubble.user.has-thread');
  const input = note.querySelector(".thread-input");
  const unsent = note.querySelector(".thread-entry.draft");
  return JSON.stringify({
    input: input ? input.value : null,
    unsent: unsent ? unsent.textContent : null,
    hint: document.getElementById("sendHint").hidden ? "" : document.getElementById("sendHint").textContent,
    ended: !document.getElementById("endedOverlay").hidden,
    copyShown: !document.getElementById("endedCopyAnswers").hidden,
  });
}`;

const COPY_ANSWERS = `async () => {
  const copied = [];
  navigator.clipboard.writeText = async (text) => { copied.push(text); };
  document.getElementById("endedCopyAnswers").click();
  await new Promise((resolve) => setTimeout(resolve, 200));
  return JSON.stringify(copied);
}`;

// The review that failed E2 at first: one click on an empty Send & End ended the page over words in
// a Reply box, told the agent "Review accepted. No comments.", and the words were gone from the page.
test(
  "words in a Reply box hold back Send & End once, and stay readable and copyable when the page ends elsewhere",
  { skip: !runBrowserE2e, timeout: 300_000 },
  () =>
    withReview(
      async ({ folio, chrome, evaluate, wait, artifact }) => {
        evaluate(OPEN_REPLY);
        chrome("type", "Keep <Audit> short");
        chrome("press", "Escape");
        evaluate(`() => { document.getElementById("sendAndEnd").click(); return "ok"; }`);
        wait(1500);

        const warned = evaluate(REPLY_STATE);
        assert.equal(warned.ended, false, `the review stays open: ${JSON.stringify(warned)}`);
        assert.match(warned.hint, /(not sent yet|chưa được gửi)/, JSON.stringify(warned));
        assert.equal(warned.input, "Keep <Audit> short", "the box closed with Escape is open again");
        assert.doesNotMatch(folio("poll", artifact, "--timeout-ms", "1500"), /prompts\[|Review accepted/);

        // Someone else ends the page while the words are still in the box.
        folio("end", artifact);
        wait(2000);
        const after = evaluate(REPLY_STATE);
        assert.equal(after.ended, true, JSON.stringify(after));
        assert.equal(after.hint, "", "no Send & End is left to press again");
        assert.equal(after.input, null, "the ended page takes no more answers");
        assert.match(String(after.unsent), /Keep <Audit> short$/, JSON.stringify(after));
        assert.equal(after.copyShown, true);
        const copied = evaluate(COPY_ANSWERS);
        assert.match(copied[0], /1\. \[reply “Rename this phase”\] Keep <Audit> short/);
      },
      { answerSecond: false },
    ),
);

test(
  "Send & End pressed again over words in a Reply box ends without approving the page",
  { skip: !runBrowserE2e, timeout: 300_000 },
  () =>
    withReview(async ({ folio, chrome, evaluate, wait, artifact }) => {
      evaluate(OPEN_REPLY);
      chrome("type", "Keep <Audit> short");
      const click = `() => { document.getElementById("sendAndEnd").click(); return "ok"; }`;
      evaluate(click);
      wait(1000);
      assert.equal(evaluate(REPLY_STATE).ended, false, "the first click only warns");
      evaluate(click);
      wait(2000);

      const after = evaluate(REPLY_STATE);
      assert.equal(after.ended, true, JSON.stringify(after));
      assert.match(String(after.unsent), /Keep <Audit> short$/, JSON.stringify(after));
      const delivered = folio("poll", artifact, "--timeout-ms", "3000");
      assert.match(delivered, /No further comments\./, delivered);
      assert.doesNotMatch(delivered, /Review accepted/, delivered);
    }),
);
