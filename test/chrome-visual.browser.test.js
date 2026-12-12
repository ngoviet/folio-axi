import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { run } from "./helpers/browser-driver.js";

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

const ARTIFACT = `<!doctype html><html><head><meta charset="utf-8"><title>Visual fixture</title></head>
<body><h1>Review fixture</h1><p>Page content remains readable.</p></body></html>`;

test(
  "phone dock status and ended reading mode render clearly",
  { skip: !runBrowserE2e, timeout: 300_000 },
  async () => {
    const temp = await mkdtemp(path.join(tmpdir(), "folio-chrome-visual-"));
    const port = await freePort();
    const folioEnv = {
      FOLIO_AXI_PORT: String(port),
      FOLIO_AXI_STATE_DIR: path.join(temp, "state"),
      FOLIO_AXI_NO_OPEN: "1",
      FOLIO_AXI_HOST: "127.0.0.1",
      FOLIO_AXI_LINK_HOST: "127.0.0.1",
    };
    const chromeEnv = {
      CHROME_DEVTOOLS_AXI_SESSION: `folio-chrome-visual-${process.pid}`,
      CHROME_DEVTOOLS_AXI_USER_DATA_DIR: path.join(temp, "chrome"),
    };

    function evaluate(expression) {
      const output = run("chrome-devtools-axi", ["eval", expression], chromeEnv);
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
    const wait = (ms) => run("chrome-devtools-axi", ["wait", String(ms)], chromeEnv, ms + 45_000);
    const open = (url) => {
      run("chrome-devtools-axi", ["open", url], chromeEnv);
      wait(4000);
    };

    try {
      const file = path.join(temp, "page.html");
      await writeFile(file, ARTIFACT);
      const opened = run(process.execPath, ["bin/folio-axi.js", file, "--no-open"], folioEnv, 30_000);
      const url = opened.match(/url:\s*"([^"]+)"/)?.[1];
      assert.ok(url, opened);
      open(url);

      run("chrome-devtools-axi", ["emulate", "--viewport", "390x844x1,mobile,touch"], chromeEnv);
      const dock = evaluate(`() => {
        const summary = document.getElementById("panelSummary");
        const head = document.querySelector(".panel-head");
        const toggle = document.getElementById("sidebarToggle");
        summary.classList.add("is-warn");
        const warning = getComputedStyle(summary).color;
        const warningDot = getComputedStyle(summary, "::before").backgroundColor;
        summary.classList.remove("is-warn");
        summary.classList.add("is-alert");
        head.classList.add("has-alert");
        toggle.classList.add("is-alert");
        const style = (el, pseudo) => getComputedStyle(el, pseudo);
        return JSON.stringify({
          alert: style(summary).color,
          warning,
          warningDot,
          dot: style(summary, "::before").content,
          dotColor: style(summary, "::before").backgroundColor,
          header: style(head).boxShadow,
          toggleDot: style(toggle, "::after").backgroundColor,
          width: innerWidth,
        });
      }`);
      assert.equal(dock.width, 390);
      assert.equal(dock.warning, "rgb(244, 201, 93)");
      assert.equal(dock.warningDot, "rgb(244, 201, 93)");
      assert.equal(dock.alert, "rgb(240, 100, 100)");
      assert.notEqual(dock.dot, "none");
      assert.equal(dock.dotColor, "rgb(240, 100, 100)");
      assert.match(dock.header, /rgb\(240, 100, 100\)/);
      assert.equal(dock.toggleDot, "rgb(240, 100, 100)");

      evaluate('() => { document.getElementById("sendAndEnd").click(); return "ok"; }');
      wait(1500);
      const reading = evaluate(`() => {
        const overlay = document.getElementById("endedOverlay");
        const button = document.getElementById("endedToggle");
        button.click();
        button.focus();
        const overlayStyle = getComputedStyle(overlay);
        const buttonStyle = getComputedStyle(button);
        const rect = button.getBoundingClientRect();
        return JSON.stringify({
          reading: overlay.classList.contains("is-reading"),
          card: getComputedStyle(overlay.querySelector(".ended-card")).display,
          backdrop: overlayStyle.backgroundColor,
          button: button.textContent,
          outline: buttonStyle.outlineStyle,
          outlineWidth: buttonStyle.outlineWidth,
          targetHeight: rect.height,
          bottom: rect.bottom,
        });
      }`);
      assert.equal(reading.reading, true);
      assert.equal(reading.card, "none");
      assert.equal(reading.backdrop, "rgba(0, 0, 0, 0)");
      assert.equal(reading.button, "Session ended · Show details");
      assert.equal(reading.outline, "solid");
      assert.equal(reading.outlineWidth, "2px");
      assert.ok(reading.targetHeight >= 44, `phone target is at least 44px: ${JSON.stringify(reading)}`);

      evaluate('() => { document.getElementById("sidebarToggle").click(); return "ok"; }');
      const sheetState = evaluate(`() => JSON.stringify({
        sheetOpen: document.body.classList.contains("sheet-open"),
        readingDisplay: getComputedStyle(document.getElementById("endedOverlay")).display,
      })`);
      assert.equal(sheetState.sheetOpen, true);
      assert.equal(sheetState.readingDisplay, "none");
    } finally {
      try {
        run(process.execPath, ["bin/folio-axi.js", "stop", "--port", String(port)], folioEnv, 15_000);
      } catch {
        // Startup may fail before the isolated server exists.
      }
      try {
        run("chrome-devtools-axi", ["stop"], chromeEnv, 30_000);
      } catch {
        // The browser may never have started.
      }
      await rm(temp, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
    }
  },
);
