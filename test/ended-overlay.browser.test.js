import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { run } from "./helpers/browser-driver.js";

// What a reviewer can still do after the review ended, measured in a real browser: a page opened
// after the end shows its artifact, and on a short screen the card's button stays in reach however
// long the agent's last reply is.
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

const ARTIFACT = `<!doctype html><html><head><meta charset="utf-8"><title>Ended fixture</title></head>
<body><h1>Ended fixture</h1><p>Body of the page under review.</p></body></html>`;

test(
  "an ended review stays readable and its button stays in reach on a short screen",
  { skip: !runBrowserE2e, timeout: 300_000 },
  async () => {
    const temp = await mkdtemp(path.join(tmpdir(), "folio-ended-overlay-"));
    const port = await freePort();
    const folioEnv = {
      FOLIO_AXI_PORT: String(port),
      FOLIO_AXI_STATE_DIR: path.join(temp, "state"),
      FOLIO_AXI_NO_OPEN: "1",
      FOLIO_AXI_HOST: "127.0.0.1",
      FOLIO_AXI_LINK_HOST: "127.0.0.1",
    };
    const chromeEnv = {
      CHROME_DEVTOOLS_AXI_SESSION: `folio-ended-overlay-${process.pid}`,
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
      wait(8000);
    };

    try {
      const file = path.join(temp, "page.html");
      await writeFile(file, ARTIFACT);
      const opened = run(process.execPath, ["bin/folio-axi.js", file], folioEnv, 30_000);
      const url = opened.match(/http:\/\/[^\s"]+\/session\/[0-9a-f]+/)?.[0];
      assert.ok(url, opened);

      open(url);
      evaluate('() => { document.getElementById("sendAndEnd").click(); return "ok"; }');
      wait(3000);
      const reply = Array.from({ length: 14 }, (_, i) => `Paragraph ${i + 1}: the agent answered this.`).join("\n\n");
      run(process.execPath, ["bin/folio-axi.js", "reply", file, "--agent-reply", reply], folioEnv, 30_000);

      for (const viewport of ["780x390x1", "360x560x1,mobile,touch"]) {
        run("chrome-devtools-axi", ["emulate", "--viewport", viewport], chromeEnv);
        open(url);
        const seen = evaluate(`() => {
          const overlay = document.getElementById("endedOverlay");
          const button = document.getElementById("endedToggle");
          overlay.scrollTop = 0;
          const cardTop = overlay.querySelector(".ended-card").getBoundingClientRect().top;
          const overlayTop = overlay.getBoundingClientRect().top;
          button.scrollIntoView({ block: "nearest" });
          const r = button.getBoundingClientRect();
          return JSON.stringify({
            src: document.getElementById("artifact").getAttribute("src") || "",
            reachable: document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2) === button,
            cardTopShown: cardTop >= overlayTop - 1,
          });
        }`);
        assert.match(seen.src, /\/artifact\//, `${viewport}: a page opened after the end shows its artifact`);
        assert.equal(seen.reachable, true, `${viewport}: the button under the card can be reached`);
        assert.equal(seen.cardTopShown, true, `${viewport}: the top of the card is not cut off`);
      }
    } finally {
      run(process.execPath, ["bin/folio-axi.js", "stop", "--port", String(port)], folioEnv, 15_000);
      try {
        run("chrome-devtools-axi", ["stop"], chromeEnv, 30_000);
      } catch {
        // The browser may never have started.
      }
      await rm(temp, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
    }
  },
);
