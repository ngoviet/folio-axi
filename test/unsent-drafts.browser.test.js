import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { run } from "./helpers/browser-driver.js";

// What only a real browser can show (upstream #323): a note queued but not sent used to live only
// in the tab's sessionStorage, so closing the tab lost it. A genuinely new tab (its own empty
// sessionStorage) must bring the note back from the server, send it exactly once, and a later tab
// must not bring it back again.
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
<html lang="en" data-lavish-annotate="off"><head><meta charset="utf-8"><title>Drafts fixture</title>
<style>body { margin: 0; padding: 32px; font: 16px/1.5 system-ui, sans-serif; background: #fff; color: #17202a; }</style></head>
<body><h1>Launch plan</h1>
<form data-lavish-question="title" onsubmit="event.preventDefault(); window.lavish.queuePrompt('Make the title shorter', { tag: 'choice', text: 'Title', element: event.currentTarget });">
  <button type="submit">Queue title note</button>
</form>
</body></html>`;

const NOTE = "Make the title shorter";
const QUEUE = `() => JSON.stringify({
  queued: [...document.querySelectorAll("#queuedLog .bubble.queued .bubble-text")].map((node) => node.textContent),
  hint: document.getElementById("sendHint").hidden ? "" : document.getElementById("sendHint").textContent,
  banner: !document.getElementById("draftSaveBanner").hidden,
})`;

test(
  "a queued note survives closing its tab: a new tab restores it, sends it once, and it does not come back",
  { skip: !runBrowserE2e, timeout: 300_000 },
  async () => {
    const temp = await mkdtemp(path.join(tmpdir(), "folio-unsent-drafts-"));
    const port = await freePort();
    const stateDir = path.join(temp, "state");
    const folioEnv = {
      FOLIO_AXI_PORT: String(port),
      FOLIO_AXI_STATE_DIR: stateDir,
      FOLIO_AXI_NO_OPEN: "1",
      FOLIO_AXI_HOST: "127.0.0.1",
      FOLIO_AXI_LINK_HOST: "127.0.0.1",
    };
    const chromeEnv = {
      CHROME_DEVTOOLS_AXI_SESSION: `folio-unsent-drafts-${process.pid}`,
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
    // Page ids from `pages`, in the order the driver lists them.
    const pageIds = () => [...driver(["pages"]).matchAll(/^\s*(\d+),/gm)].map((match) => match[1]);
    function click(role, name) {
      const tree = driver(["snapshot"]);
      const line = tree.split("\n").find((entry) => entry.includes(`${role} "${name}"`));
      assert.ok(line, `${role} "${name}" is in the snapshot:\n${tree}`);
      driver(["click", `@${line.trim().split(/\s+/)[0].replace(/^uid=/, "")}`]);
    }
    // Closes every open tab and opens the review in a brand-new one, whose sessionStorage is empty.
    function reopenInNewTab(url) {
      const before = pageIds();
      assert.ok(before.length > 0, driver(["pages"]));
      driver(["newpage", "about:blank"]);
      for (const id of before) driver(["closepage", id]);
      assert.equal(pageIds().length, 1, `only the new tab is left open:\n${driver(["pages"])}`);
      driver(["open", url]);
      wait(2500);
    }
    const storedDrafts = async () => {
      const state = JSON.parse(await readFile(path.join(stateDir, "state.json"), "utf8"));
      return Object.values(state.sessions)[0]?.drafts || {};
    };
    try {
      const artifact = path.join(temp, "review.html");
      await writeFile(artifact, ARTIFACT);
      const url = folio([artifact, "--no-open"]).match(/url:\s*"([^"]+)"/)?.[1];
      assert.ok(url, "the CLI printed the review URL");

      // chrome-devtools-axi refuses to emulate before any page is selected.
      driver(["open", "about:blank"]);
      driver(["emulate", "--viewport", "1440x1000x1"]);
      driver(["open", url]);
      wait(3000);

      // Tab A queues a note and is closed without sending it.
      click("button", "Queue title note");
      wait(800);
      assert.deepEqual(evaluate(QUEUE).queued, [NOTE]);
      const saved = Object.values(await storedDrafts());
      assert.equal(saved.length, 1, "tab A's queue is on the server before the tab closes");
      assert.deepEqual(
        saved[0].queue.map((prompt) => prompt.prompt),
        [NOTE],
      );

      // Tab B is a new tab: nothing in its sessionStorage, the note comes from the server.
      reopenInNewTab(url);
      const restored = evaluate(QUEUE);
      assert.deepEqual(restored.queued, [NOTE], "the note survived closing its tab");
      assert.equal(restored.hint, "Đã khôi phục 1 ghi chú chưa gửi đã lưu cùng trang review này.");
      assert.equal(restored.banner, false);

      click("button", "Gửi cho agent");
      wait(2500);
      assert.deepEqual(evaluate(QUEUE).queued, [], "the server accepted the note");
      const delivered = folio(["poll", artifact, "--timeout-ms", "2000"]);
      assert.equal(delivered.split(NOTE).length - 1, 1, `delivered exactly once:\n${delivered}`);
      assert.deepEqual(
        Object.values(await storedDrafts()).flatMap((record) => record.queue),
        [],
        "no saved draft holds the sent note",
      );

      // Tab C, opened after the send, does not bring the sent note back.
      reopenInNewTab(url);
      const later = evaluate(QUEUE);
      assert.deepEqual(later.queued, []);
      assert.equal(later.hint, "");
    } finally {
      run(process.execPath, ["bin/folio-axi.js", "stop", "--port", String(port)], folioEnv, 15_000);
      driver(["stop"]);
      await rm(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
    }
  },
);
