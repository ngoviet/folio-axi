import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { run } from "./helpers/browser-driver.js";

// What only a real browser can show: that a live reload adds no tab history, and that an ended
// page can be read - the ended card really is out of the way, the artifact really is reachable
// again, and nothing on it can queue feedback into a session that is over.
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
<html><head><meta charset="utf-8"><title>Ended fixture</title></head>
<body><h1>Rollback report ${revision}</h1>
<form data-lavish-question="plan"><label><input type="radio" name="plan" value="B"> Choose plan B</label></form>
<button type="button" onclick="window.lavish.queuePrompt('Use plan B', { element: this })">Queue plan B</button>
${Array.from({ length: 60 }, (_, index) => `<p>Paragraph ${index + 1} of the report.</p>`).join("\n")}
</body></html>`;
}

async function withReviewPage(name, body) {
  const temp = await mkdtemp(path.join(tmpdir(), `folio-${name}-`));
  const port = await freePort();
  const folioEnv = {
    FOLIO_AXI_PORT: String(port),
    FOLIO_AXI_STATE_DIR: path.join(temp, "state"),
    FOLIO_AXI_NO_OPEN: "1",
    FOLIO_AXI_HOST: "127.0.0.1",
    FOLIO_AXI_LINK_HOST: "127.0.0.1",
  };
  const chromeEnv = {
    CHROME_DEVTOOLS_AXI_SESSION: `folio-${name}-${process.pid}`,
    CHROME_DEVTOOLS_AXI_USER_DATA_DIR: path.join(temp, "chrome"),
  };
  const driver = (args, timeout) => run("chrome-devtools-axi", args, chromeEnv, timeout);
  const folio = (args, timeout = 30_000) => run(process.execPath, ["bin/folio-axi.js", ...args], folioEnv, timeout);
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
  const wait = (ms) => driver(["wait", String(ms)], ms + 45_000);
  try {
    const artifact = path.join(temp, "review.html");
    await writeFile(artifact, artifactHtml(0));
    const url = folio([artifact, "--no-open"]).match(/url:\s*"([^"]+)"/)?.[1];
    assert.ok(url, "the CLI printed the review URL");
    await body({ artifact, url, driver, folio, evaluate, wait });
  } finally {
    run(process.execPath, ["bin/folio-axi.js", "stop", "--port", String(port)], folioEnv, 15_000);
    driver(["stop"]);
    await rm(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
  }
}

// Upstream #426: each reload assigned `frame.src`, so Back had to be pressed once per reload and
// Chromium refused `window.close()` once `history.length` passed 1.
test("live reloads add no entry to the review tab's history", { skip: !runBrowserE2e, timeout: 240_000 }, async () => {
  await withReviewPage("history", async ({ artifact, url, driver, evaluate, wait }) => {
    driver(["open", url]);
    wait(4000);
    const before = evaluate("() => history.length");
    for (let revision = 1; revision <= 3; revision += 1) {
      await writeFile(artifact, artifactHtml(revision));
      wait(2500);
      assert.match(driver(["snapshot"]), new RegExp(`Rollback report ${revision}`), `reload ${revision} rendered`);
    }
    assert.equal(evaluate("() => history.length"), before, "three live reloads left the tab's history alone");
  });
});

const READ = `() => {
  const rect = (el) => { const r = el.getBoundingClientRect(); return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, width: r.width, height: r.height }; };
  const overlay = document.getElementById("endedOverlay");
  const toggle = document.getElementById("endedToggle");
  const frame = document.getElementById("artifact");
  const frameRect = rect(frame);
  const at = document.elementFromPoint(frameRect.left + frameRect.width / 2, frameRect.top + frameRect.height / 2);
  const head = document.getElementById("panelHead");
  const headRect = rect(head);
  const atDock = document.elementFromPoint(headRect.left + headRect.width / 2, headRect.top + headRect.height / 2);
  return JSON.stringify({
    viewport: [innerWidth, innerHeight],
    lang: document.documentElement.lang,
    overlayShown: getComputedStyle(overlay).display !== "none",
    overlay: rect(overlay),
    reading: overlay.classList.contains("is-reading"),
    cardShown: getComputedStyle(overlay.querySelector(".ended-card")).display !== "none",
    toggle: toggle ? { ...rect(toggle), text: toggle.textContent, expanded: toggle.getAttribute("aria-expanded") } : null,
    overFrame: at === frame ? "artifact" : overlay.contains(at) ? "overlay" : at ? at.id || at.className : "",
    overDock: head.contains(atDock) ? "dock" : overlay.contains(atDock) ? "overlay" : "",
    dock: headRect,
    frameInert: frame.inert,
    scrollInert: document.getElementById("panelScroll").inert,
    composerInert: document.getElementById("chatComposer").inert,
    sendDisabled: document.getElementById("send").disabled && document.getElementById("sendAndEnd").disabled,
    annotate: document.getElementById("annotation").getAttribute("aria-pressed"),
    reply: document.getElementById("endedReplyBody").textContent,
    note: (() => {
      const note = document.getElementById("endedNote");
      const shown = !note.hidden && getComputedStyle(note).display !== "none" && note.getClientRects().length > 0;
      return { shown, text: note.textContent, role: note.getAttribute("role"), ...rect(note) };
    })(),
    focus: document.activeElement ? document.activeElement.id : "",
    describedBy: toggle ? toggle.getAttribute("aria-describedby") : null,
    queued: sessionStorage.getItem("folio-axi:queued:" + location.pathname.split("/").pop()),
    sheetOpen: document.body.classList.contains("sheet-open"),
  });
}`;

test(
  "an ended page can be read in the browser, and nothing on it queues feedback",
  { skip: !runBrowserE2e, timeout: 300_000 },
  async () => {
    await withReviewPage("ended", async ({ artifact, url, driver, folio, evaluate, wait }) => {
      folio(["poll", artifact, "--agent-reply", "All **done**. Nothing left to change.", "--timeout-ms", "200"]);
      driver(["open", url]);
      wait(4000);
      driver(["emulate", "--viewport", "1440x1000x1"]);
      wait(500);
      assert.match(driver(["snapshot"]), /Rollback report 0/, "a live review exposes the artifact");

      folio(["end", artifact]);
      wait(1500);
      let page = evaluate(READ);
      assert.equal(page.lang, "vi");
      assert.equal(page.overlayShown, true);
      assert.equal(page.reading, false);
      assert.equal(page.cardShown, true);
      assert.equal(page.toggle.text, "Xem lại trang", "the toggle is served in the page's language");
      assert.equal(page.toggle.expanded, "true");
      assert.ok(page.toggle.top >= page.overlay.top && page.toggle.bottom <= page.overlay.bottom, JSON.stringify(page));
      assert.equal(page.overFrame, "overlay", "the ended card covers the review by default");
      assert.equal(page.frameInert, true);
      assert.equal(page.annotate, "false", "the Annotate switch shows off");
      assert.match(page.reply, /All done\. Nothing left to change\./);
      assert.doesNotMatch(driver(["snapshot"]), /Rollback report 0/, "the covered artifact is out of reach");

      evaluate('() => { document.getElementById("endedToggle").click(); return "ok"; }');
      wait(300);
      page = evaluate(READ);
      assert.equal(page.reading, true);
      assert.equal(page.cardShown, false);
      assert.equal(page.toggle.text, "Phiên đã kết thúc · Xem chi tiết");
      assert.equal(page.toggle.expanded, "false");
      assert.equal(page.overFrame, "artifact", "the artifact is no longer covered");
      assert.ok(
        page.overlay.width < 420 && page.overlay.height < 80,
        `the overlay is only its toggle: ${JSON.stringify(page.overlay)}`,
      );
      assert.ok(page.overlay.left >= 0 && page.overlay.bottom <= page.viewport[1], JSON.stringify(page.overlay));
      assert.equal(page.frameInert, false);
      assert.equal(page.scrollInert, false);
      assert.equal(page.composerInert, true);
      assert.equal(page.sendDisabled, true);
      const tree = driver(["snapshot"]);
      assert.match(tree, /Rollback report 0/, "the artifact can be read again");

      // The page's own answer control still works as a control, and queues nothing.
      const radio = tree.split("\n").find((line) => /radio/.test(line) && /Choose plan B/.test(line));
      assert.ok(radio, `the artifact's radio is in the snapshot:\n${tree}`);
      driver(["click", `@${radio.trim().split(/\s+/)[0].replace(/^uid=/, "")}`]);
      wait(500);
      page = evaluate(READ);
      assert.equal(page.queued, null, "a control on an ended page queues nothing");
      assert.equal(evaluate('() => document.getElementById("queuedLog").children.length'), 0);
      assert.equal(page.reading, true, "an answer control that queues nothing leaves reading alone");

      // A control that does try to queue a prompt is told why nothing happened: the ended card
      // comes back with the reason on its status line, at desktop and at phone width.
      const queueFromPage = (label) => {
        const button = driver(["snapshot"])
          .split("\n")
          .find((line) => /button/.test(line) && /Queue plan B/.test(line));
        assert.ok(button, `${label}: the artifact's button is in the snapshot`);
        driver(["click", `@${button.trim().split(/\s+/)[0].replace(/^uid=/, "")}`]);
        wait(500);
        const after = evaluate(READ);
        assert.equal(after.queued, null, `${label}: still nothing is queued`);
        assert.equal(after.reading, false, `${label}: the ended card came back`);
        assert.equal(after.cardShown, true, label);
        assert.equal(after.note.shown, true, `${label}: ${JSON.stringify(after.note)}`);
        assert.equal(after.note.text, "Phiên đã kết thúc nên nội dung này không được đưa vào hàng chờ.", label);
        assert.equal(after.note.role, "status", label);
        assert.ok(
          after.note.width > 0 && after.note.left >= 0 && after.note.right <= after.viewport[0],
          `${label}: the line fits the viewport ${JSON.stringify(after.note)}`,
        );
        assert.ok(
          after.note.top >= 0 && after.note.bottom <= after.viewport[1],
          `${label}: ${JSON.stringify(after.note)}`,
        );
        assert.equal(after.focus, "endedToggle", `${label}: focus is on the one control in reach`);
        assert.equal(after.describedBy, "endedNote", `${label}: the focused button is described by the line`);
        assert.equal(after.frameInert, true, label);
        // Back to reading: the line is retired with the card.
        evaluate('() => { document.getElementById("endedToggle").click(); return "ok"; }');
        wait(300);
        const reading = evaluate(READ);
        assert.equal(reading.reading, true, label);
        assert.equal(reading.note.shown, false, label);
        assert.equal(reading.describedBy, null, label);
      };
      queueFromPage("desktop");

      // Phone: the toggle is a touch target above the dock, and a raised sheet takes the screen.
      driver(["emulate", "--viewport", "390x844x1"]);
      wait(800);
      page = evaluate(READ);
      assert.equal(page.viewport[0], 390);
      assert.equal(page.reading, true);
      assert.ok(page.toggle.height >= 44, `a 44px touch target: ${JSON.stringify(page.toggle)}`);
      assert.ok(page.toggle.bottom <= page.dock.top, `the toggle sits above the dock: ${JSON.stringify(page)}`);
      assert.ok(page.toggle.left >= 0 && page.toggle.right <= 390, JSON.stringify(page.toggle));
      assert.equal(page.overDock, "dock", "the dock is free to raise the conversation");
      queueFromPage("phone");
      evaluate('() => { document.getElementById("panelToggle").click(); return "ok"; }');
      wait(600);
      page = evaluate(READ);
      assert.equal(page.sheetOpen, true);
      assert.equal(page.overlayShown, false, "a raised sheet owns the screen");
      assert.equal(page.scrollInert, false, "the conversation can be read");
      assert.equal(page.composerInert, true);
      evaluate('() => { document.getElementById("panelToggle").click(); return "ok"; }');
      wait(600);
      page = evaluate(READ);
      assert.equal(page.overlayShown, true, "lowering the sheet brings the toggle back");

      // And the card is one tap away, with the agent's last reply.
      evaluate('() => { document.getElementById("endedToggle").click(); return "ok"; }');
      wait(300);
      page = evaluate(READ);
      assert.equal(page.reading, false);
      assert.equal(page.cardShown, true);
      assert.equal(page.frameInert, true);
      assert.match(page.reply, /All done/);
      assert.ok(page.toggle.height >= 44);
    });
  },
);
