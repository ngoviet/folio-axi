import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { run } from "./helpers/browser-driver.js";

// What only a real browser can show (upstream #370): the artifact is on screen while the layout
// audit is still waiting for the page to settle, and the audit's result still reaches the inbox.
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

// Six staggered fade-ins end at 7.2 s and each `animationend` restarts the audit, and a ticker
// keeps the DOM changing until 8.1 s, so no audit pass can be published before about 8 s. The
// clipped paragraph is one severe finding for the inbox.
const SETTLES_AT_MS = 8000;
const FIXTURE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Reveal fixture</title>
<style>
  body { margin: 0; padding: 24px; font: 16px/1.5 system-ui, sans-serif; background: #fff; color: #17202a; }
  .step { opacity: 0; animation: fade 1200ms ease-out forwards; }
  @keyframes fade { to { opacity: 1; } }
  .clip { width: 300px; height: 42px; overflow: hidden; margin: 0; line-height: 24px; }
</style></head>
<body>
<h1>Rollout report</h1>
<p class="clip" id="broken-copy"><span>This important release note is deliberately forced into a box that is too short, so its final line is invisible to the user and cannot be reached.</span></p>
<p id="ticker">tick 0</p>
${Array.from({ length: 6 }, (_, index) => `<p class="step" style="animation-delay:${index * 1200}ms">Step ${index + 1}</p>`).join("\n")}
<script>
  let ticks = 0;
  const timer = setInterval(() => {
    ticks += 1;
    document.getElementById("ticker").textContent = "tick " + ticks;
    if (ticks >= 54) clearInterval(timer);
  }, 150);
</script>
</body></html>`;

const READ = `() => {
  const reports = performance.getEntriesByType("resource").filter((entry) => entry.name.includes("/layout-diagnostics"));
  return JSON.stringify({
    now: Math.round(performance.now()),
    gateActive: document.body.classList.contains("layout-gate-active"),
    overlayHidden: document.getElementById("layoutGateOverlay").hidden,
    silentNoticeHidden: document.getElementById("artifactSilentNotice").hidden,
    reports: reports.length,
    firstReportAt: reports.length ? Math.round(reports[0].startTime) : null,
    inboxHidden: document.getElementById("warningsWrap").hidden,
    badge: document.getElementById("warningsCount").textContent,
  });
}`;

test(
  "the artifact is revealed while the layout audit is still settling, and the inbox still fills",
  { skip: !runBrowserE2e, timeout: 240_000 },
  async (t) => {
    const temp = await mkdtemp(path.join(tmpdir(), "folio-reveal-"));
    const port = await freePort();
    const folioEnv = {
      FOLIO_AXI_PORT: String(port),
      FOLIO_AXI_STATE_DIR: path.join(temp, "state"),
      FOLIO_AXI_NO_OPEN: "1",
      FOLIO_AXI_HOST: "127.0.0.1",
      FOLIO_AXI_LINK_HOST: "127.0.0.1",
    };
    const chromeEnv = {
      CHROME_DEVTOOLS_AXI_SESSION: `folio-reveal-${process.pid}`,
      CHROME_DEVTOOLS_AXI_USER_DATA_DIR: path.join(temp, "chrome"),
    };
    const driver = (args, timeout) => run("chrome-devtools-axi", args, chromeEnv, timeout);
    const folio = (args) => run(process.execPath, ["bin/folio-axi.js", ...args], folioEnv, 30_000);
    function read() {
      const output = driver(["eval", READ]);
      const raw = output.match(/result:\s*("(?:[^"\\]|\\.)*")/s)?.[1];
      assert.ok(raw, output);
      let value = JSON.parse(raw);
      while (typeof value === "string") value = JSON.parse(value);
      return value;
    }
    try {
      const artifact = path.join(temp, "review.html");
      await writeFile(artifact, FIXTURE);
      const url = folio([artifact, "--no-open"]).match(/url:\s*"([^"]+)"/)?.[1];
      assert.ok(url, "the CLI printed the review URL");

      // chrome-devtools-axi refuses to emulate before any page is selected.
      driver(["open", "about:blank"]);
      driver(["emulate", "--viewport", "1440x1000x1"]);
      driver(["open", url]);
      const early = read();
      assert.ok(
        early.now < SETTLES_AT_MS,
        `the first sample has to land while the page is still settling: ${JSON.stringify(early)}`,
      );
      assert.equal(early.reports, 0, `no audit pass has been reported yet: ${JSON.stringify(early)}`);
      assert.equal(early.gateActive, false, `the artifact is already revealed: ${JSON.stringify(early)}`);
      assert.equal(early.overlayHidden, true);
      assert.equal(early.silentNoticeHidden, true, "a frame that spoke is never called silent");
      assert.match(driver(["snapshot"]), /Rollout report/, "the artifact can be read behind no mask");

      driver(["wait", "12000"], 60_000);
      const settled = read();
      assert.ok(settled.reports >= 1, `the audit ran after the reveal: ${JSON.stringify(settled)}`);
      assert.ok(settled.firstReportAt > early.now, JSON.stringify({ early, settled }));
      assert.equal(settled.gateActive, false);
      assert.equal(settled.inboxHidden, false, `its finding reached the inbox: ${JSON.stringify(settled)}`);
      assert.equal(Number(settled.badge), 1);
      t.diagnostic(`revealed by ${early.now} ms; first audit report at ${settled.firstReportAt} ms`);
      assert.match(
        folio(["poll", artifact, "--timeout-ms", "600"]),
        /status:\s*waiting/,
        "detection alone never wakes the agent",
      );
    } finally {
      run(process.execPath, ["bin/folio-axi.js", "stop", "--port", String(port)], folioEnv, 15_000);
      driver(["stop"]);
      await rm(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
    }
  },
);
