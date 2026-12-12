import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { run } from "./helpers/browser-driver.js";

// What only a real browser can show (upstream #336): a `data-lavish-question` wrapper says its
// answer is queued once the chrome has it, in the reviewer's language, and stops saying so when
// that answer is replaced, removed, sent, or the session ends. The mark lives in the sandboxed
// artifact frame, out of reach of `eval`, so it is read through the accessibility snapshot.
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

function artifactHtml(revision) {
  return `<!doctype html>
<html lang="en" data-lavish-annotate="off"><head><meta charset="utf-8"><title>Question fixture</title>
<style>
  body { margin: 0; padding: 32px; font: 16px/1.5 system-ui, sans-serif; background: #fff; color: #17202a; }
  form { max-width: 560px; padding: 20px; border: 1px solid #cad8df; border-radius: 12px; }
  label { display: block; margin: 6px 0; }
</style></head>
<body><h1>Rollout plan ${revision}</h1>
<form data-lavish-question="plan" onsubmit="event.preventDefault(); const choice = new FormData(event.currentTarget).get('plan'); if (choice) window.lavish.queuePrompt('Use the ' + choice + ' plan', { tag: 'choice', text: 'Plan: ' + choice, element: event.currentTarget });">
  <label><input type="radio" name="plan" value="Starter" checked> Starter</label>
  <label><input type="radio" name="plan" value="Pro"> Pro</label>
  <button type="submit">Queue plan answer</button>
</form>
</body></html>`;
}

const MARK = /^\s*uid=\S+ "Đang chờ gửi"$/;
const QUEUE = `() => JSON.stringify({
  lang: document.documentElement.lang,
  queued: [...document.querySelectorAll("#queuedLog .bubble.queued .bubble-text")].map((node) => node.textContent),
})`;

test(
  "a question shows a queued mark from the moment its answer is queued until it is sent",
  { skip: !runBrowserE2e, timeout: 300_000 },
  async () => {
    const temp = await mkdtemp(path.join(tmpdir(), "folio-queued-mark-"));
    const port = await freePort();
    const folioEnv = {
      FOLIO_AXI_PORT: String(port),
      FOLIO_AXI_STATE_DIR: path.join(temp, "state"),
      FOLIO_AXI_NO_OPEN: "1",
      FOLIO_AXI_HOST: "127.0.0.1",
      FOLIO_AXI_LINK_HOST: "127.0.0.1",
    };
    const chromeEnv = {
      CHROME_DEVTOOLS_AXI_SESSION: `folio-queued-mark-${process.pid}`,
      CHROME_DEVTOOLS_AXI_USER_DATA_DIR: path.join(temp, "chrome"),
    };
    const driver = (args, timeout) => run("chrome-devtools-axi", args, chromeEnv, timeout);
    const folio = (args) => run(process.execPath, ["bin/folio-axi.js", ...args], folioEnv, 30_000);
    const wait = (ms) => driver(["wait", String(ms)], ms + 45_000);
    function evaluate(expression) {
      const output = driver(["eval", expression]);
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
    const marks = () =>
      driver(["snapshot"])
        .split("\n")
        .filter((line) => MARK.test(line)).length;
    // Uids are reissued by every snapshot, so each click reads its target fresh.
    function click(role, name) {
      const tree = driver(["snapshot"]);
      const line = tree.split("\n").find((entry) => entry.includes(`${role} "${name}"`));
      assert.ok(line, `${role} "${name}" is in the snapshot:\n${tree}`);
      driver(["click", `@${line.trim().split(/\s+/)[0].replace(/^uid=/, "")}`]);
    }
    try {
      const artifact = path.join(temp, "review.html");
      await writeFile(artifact, artifactHtml(0));
      const url = folio([artifact, "--no-open"]).match(/url:\s*"([^"]+)"/)?.[1];
      assert.ok(url, "the CLI printed the review URL");

      // chrome-devtools-axi refuses to emulate before any page is selected.
      driver(["open", "about:blank"]);
      driver(["emulate", "--viewport", "1440x1000x1"]);
      driver(["open", url]);
      wait(3000);
      assert.equal(evaluate(QUEUE).lang, "vi");
      assert.equal(marks(), 0, "an unanswered question carries no mark");

      click("button", "Queue plan answer");
      wait(600);
      assert.deepEqual(evaluate(QUEUE).queued, ["Use the Starter plan"]);
      assert.equal(marks(), 1, "the queued answer is marked on its question, in Vietnamese");
      assert.match(
        driver(["snapshot"]),
        /status[^\n]*\n\s*uid=\S+ "Đang chờ gửi"/,
        "the mark is a polite status region",
      );

      // A re-answer replaces the unsent one: one note, one mark.
      click("radio", "Pro");
      click("button", "Queue plan answer");
      wait(600);
      assert.deepEqual(evaluate(QUEUE).queued, ["Use the Pro plan"]);
      assert.equal(marks(), 1);

      // A live reload replaces the artifact document; the chrome still holds the queue.
      await writeFile(artifact, artifactHtml(1));
      wait(2500);
      assert.match(driver(["snapshot"]), /Rollout plan 1/);
      assert.equal(marks(), 1, "the reloaded page is told again that the answer is queued");

      // Removing the note from the queue takes the mark with it.
      evaluate('() => { document.querySelector("#queuedLog .queued-remove").click(); return "ok"; }');
      wait(600);
      assert.deepEqual(evaluate(QUEUE).queued, []);
      assert.equal(marks(), 0);

      // Sent: the answer reaches the agent, without Folio's internal keys, and the mark goes.
      click("button", "Queue plan answer");
      wait(600);
      const [answer] = evaluate(QUEUE).queued;
      assert.match(String(answer), /^Use the (Starter|Pro) plan$/);
      assert.equal(marks(), 1);
      click("button", "Gửi cho agent");
      wait(2500);
      assert.deepEqual(evaluate(QUEUE).queued, [], "the server accepted the note");
      assert.equal(marks(), 0, "a sent answer is no longer shown as queued");
      const delivered = folio(["poll", artifact, "--timeout-ms", "2000"]);
      assert.ok(delivered.includes(answer), delivered);
      assert.doesNotMatch(delivered, /_lavish/);

      // Ended while an answer is still queued: the page can be read, and claims nothing.
      click("button", "Queue plan answer");
      wait(600);
      assert.equal(marks(), 1);
      folio(["end", artifact]);
      wait(1500);
      evaluate('() => { document.getElementById("endedToggle").click(); return "ok"; }');
      wait(600);
      assert.match(driver(["snapshot"]), /Rollout plan 1/, "the ended page is readable");
      assert.equal(marks(), 0, "an ended page shows no answer as queued");
    } finally {
      run(process.execPath, ["bin/folio-axi.js", "stop", "--port", String(port)], folioEnv, 15_000);
      driver(["stop"]);
      await rm(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
    }
  },
);
