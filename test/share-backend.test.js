import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { createShareOutput, createShareUnpublishOutput, createShareUpdateOutput, shareCommand } from "../src/cli.js";
import { hostRejectedShareWrite, publishToHtmlApp, shareBackend, updateHtmlApp } from "../src/html-app.js";
import { withConfiguredShareBackend } from "../src/paths.js";
import { createChromeHtml, serve } from "../src/server.js";

const URL_VAR = "FOLIO_AXI_HTML_APP_API_URL";
const TOKEN_VAR = "FOLIO_AXI_HTML_APP_TOKEN";
const TOKEN = "k".repeat(40);
// Anything that names ht-ml.app or calls the host a third party is false on the owner's own server.
const THIRD_PARTY = /ht-ml\.app|third-party/i;

async function withStateDir(run) {
  const dir = await mkdtemp(path.join(tmpdir(), "folio-share-backend-"));
  const saved = new Map([URL_VAR, TOKEN_VAR, "FOLIO_AXI_STATE_DIR"].map((name) => [name, process.env[name]]));
  for (const name of saved.keys()) delete process.env[name];
  process.env.FOLIO_AXI_STATE_DIR = dir;
  try {
    await run(dir, (config) => writeFile(path.join(dir, "config.json"), JSON.stringify(config)));
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await rm(dir, { recursive: true, force: true });
  }
}

// A backend that keeps the contract in docs/self-hosting-share.md, and remembers what reached it.
async function withOwnShareServer(run, { rejectWith = undefined } = {}) {
  const sites = new Map();
  const authorizations = [];
  const server = http.createServer(async (req, res) => {
    let text = "";
    for await (const chunk of req.setEncoding("utf8")) text += chunk;
    const authorization = String(req.headers.authorization || "");
    authorizations.push(`${req.method} ${authorization}`);
    const answer = (status, body) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (rejectWith) return answer(rejectWith.status, { detail: `${rejectWith.detail} ${authorization}` });
    const { html_content: html, password } = JSON.parse(text);
    if (req.method === "POST" && req.url === "/v1/sites") {
      if (authorization !== `Bearer ${TOKEN}`) return answer(401, { detail: "invalid token" });
      const id = `page${sites.size + 1}`;
      const site = { html, password, updateKey: `uk-${id}` };
      sites.set(id, site);
      const url = `https://share.example.com/${id}`;
      return answer(201, { url, site_id: id, update_key: site.updateKey, status: "published" });
    }
    const id = String(req.url).replace("/v1/sites/", "");
    const site = sites.get(id);
    if (req.method !== "PUT" || !site) return answer(404, { detail: "not found" });
    if (authorization !== `Bearer ${site.updateKey}`) return answer(401, { detail: "invalid update_key" });
    site.html = html;
    if (password) site.password = password;
    return answer(200, { url: `https://share.example.com/${id}`, site_id: id, status: "published" });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(undefined)));
  const { port } = /** @type {import("node:net").AddressInfo} */ (server.address());
  try {
    await run({ apiUrl: `http://127.0.0.1:${port}`, sites, authorizations });
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(() => resolve(undefined)));
  }
}

// Everything this process prints while `run` works, still passed through to the test reporter.
async function capturedOutput(run) {
  let printed = "";
  const streams = [process.stdout, process.stderr];
  const writes = streams.map((stream) => stream.write);
  streams.forEach((stream, index) => {
    stream.write = /** @type {any} */ (
      (chunk, ...rest) => {
        printed += String(chunk);
        return /** @type {any} */ (writes[index]).call(stream, chunk, ...rest);
      }
    );
  });
  try {
    await run();
  } finally {
    streams.forEach((stream, index) => (stream.write = writes[index]));
  }
  return printed;
}

function errorText(error) {
  const { message, suggestions = [] } = /** @type {Error & { suggestions?: string[] }} */ (error);
  return [message, ...suggestions].join("\n");
}

test("config.json names the share server for every process, and its token only goes there", async () => {
  await withStateDir(async (dir, writeConfig) => {
    const bare = { FOLIO_AXI_PORT: "4388" };
    assert.equal(withConfiguredShareBackend(bare, dir), bare, "no file");
    assert.equal(withConfiguredShareBackend(bare, ""), bare, "no directory to look in");

    await writeConfig({ shareApiUrl: " https://nas.example.com:9443 ", shareToken: TOKEN });
    assert.deepEqual(withConfiguredShareBackend(bare, dir), {
      FOLIO_AXI_PORT: "4388",
      [URL_VAR]: "https://nas.example.com:9443",
      [TOKEN_VAR]: TOKEN,
    });
    assert.deepEqual(bare, { FOLIO_AXI_PORT: "4388" }, "the caller's environment is not modified");

    // A backend named in the environment is another host: the file's token must not be sent to it.
    const elsewhere = { [URL_VAR]: "https://elsewhere.example" };
    assert.equal(withConfiguredShareBackend(elsewhere, dir), elsewhere);
    // A token alone in the environment still wins over the file's.
    assert.equal(withConfiguredShareBackend({ [TOKEN_VAR]: "mine" }, dir)[TOKEN_VAR], "mine");

    // A token with no address would go to ht-ml.app.
    await writeConfig({ shareToken: TOKEN });
    assert.equal(withConfiguredShareBackend(bare, dir), bare);
  });
});

const UNUSABLE_CONFIGS = [
  ...["", "  ", 5, null, ["https://x.example"]].map((shareApiUrl) =>
    JSON.stringify({ shareApiUrl, shareToken: TOKEN }),
  ),
  `{"shareApiUrl":"https://nas.example.com","shareToken":"${TOKEN}",}`,
  `{"shareApiUrl":"https://nas.example.com","shareTo`,
  "",
  "null",
  `["${TOKEN}"]`,
  `"${TOKEN}"`,
];

function assertRefusedConfig(error) {
  assert.match(errorText(error), /config\.json/);
  assert.match(errorText(error), /shareApiUrl/);
  assert.equal(errorText(error).includes(TOKEN), false);
  assert.doesNotMatch(errorText(error), /nas\.example\.com/);
  assert.ok(hostRejectedShareWrite(error), "nothing was sent, so nothing may be live");
  return true;
}

test("a config.json that cannot name a share server refuses instead of choosing ht-ml.app", async () => {
  await withStateDir(async (dir) => {
    const file = path.join(dir, "config.json");
    for (const text of UNUSABLE_CONFIGS) {
      await writeFile(file, text);
      assert.throws(() => withConfiguredShareBackend({}, dir), assertRefusedConfig, text);
      const named = { [URL_VAR]: "https://elsewhere.example" };
      assert.equal(withConfiguredShareBackend(named, dir), named, "the variable wins and the file is not read");
    }
    await rm(file);
    await mkdir(file);
    assert.throws(() => withConfiguredShareBackend({}, dir), assertRefusedConfig, "a file that cannot be read");
  });
});

test("`folio-axi share` sends nothing while config.json is unusable", async () => {
  await withStateDir(async (dir) => {
    const artifact = path.join(dir, "report.html");
    await writeFile(artifact, "<!doctype html><h1>x</h1>");
    await writeFile(path.join(dir, "config.json"), UNUSABLE_CONFIGS[5]);
    const realFetch = globalThis.fetch;
    const requested = [];
    globalThis.fetch = /** @type {any} */ (
      async (url) => {
        requested.push(String(url));
        throw new Error("no request may be made");
      }
    );
    try {
      const credentials = ["--site", "page1", "--update-key", "uk-page1"];
      for (const args of [[artifact], [artifact, ...credentials], ["--unpublish", ...credentials]]) {
        await assert.rejects(shareCommand(args), assertRefusedConfig);
      }
    } finally {
      globalThis.fetch = realFetch;
    }
    assert.deepEqual(requested, []);
  });
});

test("shareBackend tells the owner's server from ht-ml.app", () => {
  const htmlApp = { selfHosted: false, address: "ht-ml.app", destination: "https://api.ht-ml.app" };
  assert.deepEqual(shareBackend({}), htmlApp);
  assert.deepEqual(shareBackend({ [URL_VAR]: "https://api.ht-ml.app/" }), htmlApp);
  assert.deepEqual(shareBackend({ [URL_VAR]: "https://nas.example.com:9443/" }), {
    selfHosted: true,
    address: "nas.example.com:9443",
    destination: "https://nas.example.com:9443",
  });
  assert.deepEqual(shareBackend({ [URL_VAR]: "nas.example.com" }), {
    selfHosted: true,
    address: "nas.example.com",
    destination: "nas.example.com",
  });
  const destinations = ["https://nas/a", "https://nas/b", "http://nas/a", "https://nas:9443/a"].map(
    (url) => shareBackend({ [URL_VAR]: url }).destination,
  );
  assert.equal(new Set(destinations).size, 4, "the whole address counts, not only the host");
});

test("a mistyped share address fails closed instead of falling back to ht-ml.app", async () => {
  for (const address of ["nas.example.com:9443", "nas", "ftp://nas.example.com", "file:///etc/passwd"]) {
    let called = false;
    const fetchNothing = /** @type {any} */ (
      async () => {
        called = true;
      }
    );
    await assert.rejects(
      publishToHtmlApp("<h1>x</h1>", { env: { [URL_VAR]: address }, fetch: fetchNothing }),
      (/** @type {Error} */ error) => {
        assert.match(error.message, /http/);
        assert.ok(hostRejectedShareWrite(error), "nothing was sent, so nothing may be live");
        return true;
      },
    );
    assert.equal(called, false, address);
  }
});

test("`folio-axi share` publishes, republishes and unpublishes on the owner's server", async () => {
  await withStateDir(async (dir, writeConfig) => {
    const artifact = path.join(dir, "report.html");
    // Over the 6 MB that ht-ml.app accepts.
    const image = `data:image/png;base64,${"A".repeat(7 * 1024 * 1024)}`;
    await writeFile(
      artifact,
      `<!doctype html><style>body{background:#fff}</style><h1>Báo cáo</h1><img src="${image}">`,
    );

    await withOwnShareServer(async ({ apiUrl, sites, authorizations }) => {
      await writeConfig({ shareApiUrl: apiUrl, shareToken: TOKEN });

      const created = /** @type {any} */ (await shareCommand([artifact]));
      const { url, site_id: siteId, update_key: updateKey } = created.share;
      assert.equal(url, `https://share.example.com/${siteId}`);
      assert.doesNotMatch(JSON.stringify(created), THIRD_PARTY);
      const site = sites.get(siteId);
      assert.match(site.html, /Báo cáo/);
      assert.ok(site.html.length > 7 * 1024 * 1024);
      assert.equal(site.password, undefined);

      const credentials = ["--site", siteId, "--update-key", updateKey];
      await writeFile(artifact, "<!doctype html><style>body{background:#fff}</style><h1>Bản hai</h1>");
      const locked = await shareCommand([artifact, ...credentials, "--private"]);
      assert.doesNotMatch(JSON.stringify(locked), THIRD_PARTY);
      assert.match(site.html, /Bản hai/);
      assert.ok(site.password, "--private sets a password on the owner's server");

      const unpublished = await shareCommand(["--unpublish", ...credentials]);
      assert.doesNotMatch(JSON.stringify(unpublished), THIRD_PARTY);
      assert.doesNotMatch(site.html, /Báo cáo|Bản hai/);

      // The token creates pages; changing one is authorized by its update_key alone.
      assert.deepEqual(authorizations, [`POST Bearer ${TOKEN}`, `PUT Bearer ${updateKey}`, `PUT Bearer ${updateKey}`]);
      assert.equal(JSON.stringify([created, locked, unpublished]).includes(TOKEN), false);
    });
  });
});

test("the owner's server rejecting a publish is reported in its own name", async () => {
  await withStateDir(async (dir, writeConfig) => {
    const artifact = path.join(dir, "report.html");
    await writeFile(artifact, "<!doctype html><h1>x</h1>");
    await withOwnShareServer(async ({ apiUrl }) => {
      await writeConfig({ shareApiUrl: apiUrl, shareToken: "not-the-token" });
      await assert.rejects(shareCommand([artifact]), (/** @type {Error} */ error) => {
        assert.match(error.message, /share server publish failed: .*token/);
        assert.doesNotMatch(error.message, THIRD_PARTY);
        return true;
      });
    });
    // The server is down: the outcome is unknown and the advice must still be about this server.
    await assert.rejects(shareCommand([artifact]), (error) => {
      const { message, suggestions } = /** @type {Error & { suggestions: string[] }} */ (error);
      assert.ok(suggestions.length > 0);
      assert.doesNotMatch([message, ...suggestions].join("\n"), THIRD_PARTY);
      return true;
    });
  });
});

test("the Publish dialog sends the page to the owner's server and says so", async () => {
  await withStateDir(async (dir, writeConfig) => {
    const artifact = path.join(dir, "report.html");
    await writeFile(artifact, "<!doctype html><h1>Từ trình duyệt</h1>");
    await withOwnShareServer(async ({ apiUrl, sites }) => {
      const folio = await serve({ port: 0, stateFile: path.join(dir, "state.json"), version: "9.9.9-test" });
      try {
        const base = `http://127.0.0.1:${folio.port}`;
        const post = (route, body) =>
          fetch(`${base}${route}`, {
            method: "POST",
            headers: { "content-type": "application/json", origin: base },
            body: JSON.stringify(body),
          });
        const session = await (await post("/api/sessions", { file: artifact })).json();
        const dialog = async () => {
          const html = await (await fetch(`${base}/session/${session.key}`)).text();
          return html.slice(html.indexOf('id="shareDialog"'), html.indexOf('id="layoutGateOverlay"'));
        };
        assert.match(await dialog(), /ht-ml\.app is a separate, third-party hosting service/);

        // Read per request: setting the server up needs no Folio restart.
        await writeConfig({ shareApiUrl: apiUrl, shareToken: TOKEN });
        const own = await dialog();
        assert.match(own, /your share server/);
        assert.ok(own.includes(new URL(apiUrl).host));
        assert.doesNotMatch(own.replace("Nothing is sent to ht-ml.app.", ""), THIRD_PARTY);
        assert.equal(own.includes(TOKEN), false);

        const shared = await post(`/api/${session.key}/share`, {
          generate_password: true,
          destination: apiUrl,
        });
        const body = await shared.json();
        assert.equal(shared.status, 200, JSON.stringify(body));
        assert.equal(JSON.stringify(body).includes(TOKEN), false);
        assert.deepEqual([...sites.keys()], [body.site_id]);
        assert.match(sites.get(body.site_id).html, /Từ trình duyệt/);
        assert.equal(sites.get(body.site_id).password, body.password);
      } finally {
        await folio.close();
      }
    });
  });
});

// Opens review pages on a real server and publishes the way the loaded page does.
async function withReviewServer(dir, run) {
  const artifact = path.join(dir, "report.html");
  await writeFile(artifact, "<!doctype html><h1>x</h1>");
  const folio = await serve({ port: 0, stateFile: path.join(dir, "state.json"), version: "9.9.9-test" });
  try {
    const base = `http://127.0.0.1:${folio.port}`;
    const post = (route, body) =>
      fetch(`${base}${route}`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: base },
        body: JSON.stringify(body),
      });
    const { key } = await (await post("/api/sessions", { file: artifact })).json();
    const loadPage = async () => {
      const response = await fetch(`${base}/session/${key}`);
      assert.equal(response.status, 200);
      const html = await response.text();
      const data = JSON.parse(/<script[^>]*id="lavish-session"[^>]*>([\s\S]*?)<\/script>/.exec(html)?.[1] || "{}");
      return {
        dialog: html.slice(html.indexOf('id="shareDialog"'), html.indexOf('id="layoutGateOverlay"')),
        shareSelfHosted: data.shareSelfHosted,
        destination: data.shareDestination,
      };
    };
    const publish = async (body) => {
      const response = await post(`/api/${key}/share`, body);
      return { status: response.status, body: await response.json() };
    };
    await run({ loadPage, publish });
  } finally {
    await folio.close();
  }
}

test("a page whose dialog names another destination is refused before anything is sent", async () => {
  await withStateDir(async (dir, writeConfig) => {
    await withOwnShareServer(async (first) => {
      await withOwnShareServer(async (second) => {
        await withReviewServer(dir, async ({ loadPage, publish }) => {
          const assertStale = ({ status, body }) => {
            assert.equal(status, 502);
            assert.equal(body.outcome, "rejected");
            assert.match(body.error, /Reload this page/);
            assert.equal("password" in body, false);
          };
          const onHtmlApp = await loadPage();
          await writeConfig({ shareApiUrl: first.apiUrl, shareToken: TOKEN });
          const onFirst = await loadPage();
          assertStale(await publish({ destination: onHtmlApp.destination, generate_password: true }));
          assertStale(await publish({}));

          await writeConfig({ shareApiUrl: second.apiUrl, shareToken: TOKEN });
          assertStale(await publish({ destination: onFirst.destination }));
          await writeConfig({ shareApiUrl: `${first.apiUrl}/other`, shareToken: TOKEN });
          assertStale(await publish({ destination: onFirst.destination }));
          await writeConfig({});
          assertStale(await publish({ destination: onFirst.destination }));
          assert.deepEqual([first.authorizations, second.authorizations], [[], []]);

          await writeConfig({ shareApiUrl: first.apiUrl, shareToken: TOKEN });
          assert.equal((await publish({ destination: onFirst.destination })).status, 200);
          assert.equal(first.sites.size, 1);
        });
      });
    });
  });
});

test("a review page opens while config.json is unusable, and its dialog promises no destination", async () => {
  await withStateDir(async (dir, writeConfig) => {
    await writeFile(path.join(dir, "config.json"), UNUSABLE_CONFIGS[5]);
    await withReviewServer(dir, async ({ loadPage, publish }) => {
      const page = await loadPage();
      assert.match(page.dialog, /refuses to publish/);
      assert.doesNotMatch(page.dialog, /third-party|to ht-ml\.app with|sends this artifact|uploads this artifact/);
      assert.equal(page.shareSelfHosted, true, "runtime messages must not name ht-ml.app");
      for (const body of [{ destination: page.destination, generate_password: true }, {}]) {
        const refused = await publish(body);
        assert.equal(refused.status, 502);
        assert.equal(refused.body.outcome, "rejected");
        assert.match(refused.body.error, /config\.json/);
        assert.equal(JSON.stringify(refused.body).includes(TOKEN), false);
        assert.equal("password" in refused.body, false);
      }
      // Fixing the file must not send a page whose dialog said nothing would be sent.
      await writeConfig({});
      const stale = await publish({ destination: page.destination });
      assert.equal(stale.body.outcome, "rejected");
      assert.match(stale.body.error, /Reload this page/);
    });
  });
});

test("an address from config.json cannot inject markup into the dialog", () => {
  const html = createChromeHtml(
    { key: "k", file: "/tmp/review.html", status: "active" },
    { shareBackend: { selfHosted: true, address: "<img src=x onerror=alert(1)>", destination: "" } },
  );
  assert.doesNotMatch(html, /<img src=x/);
});

test("output for the owner's server keeps the caveats that are still true", () => {
  const site = { url: "https://share.example.com/x", site_id: "x", update_key: "uk", status: "published" };
  const base = { source: "/tmp/r.html", site, warnings: [], selfHosted: true };

  const created = createShareOutput({ ...base, selfPaintWarning: "unpainted" });
  assert.doesNotMatch(JSON.stringify(created), THIRD_PARTY);
  assert.match(created.next_step, /PUBLIC page that anyone with the link can view/);
  assert.match(created.next_step, /your share server/);
  assert.match(created.next_step, /update_key is a secret shown only once/);

  const locked = createShareUpdateOutput({ ...base, passwordProtected: true, selfPaintWarning: "unpainted" });
  assert.doesNotMatch(JSON.stringify(locked), THIRD_PARTY);
  // Folio cannot see what sits in front of someone's server, so the public -> private caveat stays.
  assert.match(locked.next_step, /cache/i);

  const unpublished = createShareUnpublishOutput({ site, selfHosted: true });
  assert.doesNotMatch(JSON.stringify(unpublished), THIRD_PARTY);
  assert.match(unpublished.next_step, /previous content is gone/);
  assert.match(unpublished.next_step, /cache/i);
  assert.match(unpublished.next_step, /--private/);
});

test("the share token stays out of CLI output, the server's output and state.json", async () => {
  await withStateDir(async (dir, writeConfig) => {
    const artifact = path.join(dir, "report.html");
    await writeFile(artifact, "<!doctype html><h1>x</h1>");
    const stateFile = path.join(dir, "state.json");
    const seen = [];
    const printed = await capturedOutput(async () => {
      const folio = await serve({ port: 0, stateFile, version: "9.9.9-test" });
      try {
        const base = `http://127.0.0.1:${folio.port}`;
        const post = async (route, body) => {
          const response = await fetch(`${base}${route}`, {
            method: "POST",
            headers: { "content-type": "application/json", origin: base },
            body: JSON.stringify(body),
          });
          return { status: response.status, text: await response.text() };
        };
        const { key } = JSON.parse((await post("/api/sessions", { file: artifact })).text);
        let destination = "";
        const publishBothWays = async (expectedStatus) => {
          const fromBrowser = await post(`/api/${key}/share`, { destination });
          assert.equal(fromBrowser.status, expectedStatus, fromBrowser.text);
          seen.push(fromBrowser.text);
          seen.push(await shareCommand([artifact]).then(JSON.stringify, errorText));
        };

        await withOwnShareServer(async ({ apiUrl }) => {
          destination = apiUrl;
          await writeConfig({ shareApiUrl: apiUrl, shareToken: TOKEN });
          await publishBothWays(200);
        });
        // The backend is down.
        await publishBothWays(502);
        // A backend or proxy that repeats the request's headers in its error.
        for (const status of [401, 500]) {
          await withOwnShareServer(
            async ({ apiUrl }) => {
              destination = apiUrl;
              await writeConfig({ shareApiUrl: apiUrl, shareToken: TOKEN });
              await publishBothWays(502);
            },
            { rejectWith: { status, detail: "denied:" } },
          );
        }
      } finally {
        await folio.close();
      }
    });
    assert.equal(seen.length, 8);
    for (const text of seen) assert.equal(text.includes(TOKEN), false, text);
    assert.match(seen[4], /denied:/, "the backend's own reason is still shown");
    assert.equal(printed.includes(TOKEN), false);
    assert.equal((await readFile(stateFile, "utf8")).includes(TOKEN), false);
  });
});

test("a token no header can carry is refused without being shown", async () => {
  // fetch() quotes the whole header in its own error, so the token must never reach it.
  for (const separator of ["\n", "\0", "ế"]) {
    const token = `first-half${separator}second-half`;
    await assert.rejects(
      publishToHtmlApp("<h1>x</h1>", { env: { [URL_VAR]: "http://127.0.0.1:9", [TOKEN_VAR]: token } }),
      (error) => {
        assert.match(errorText(error), /share server publish failed: .*token/);
        assert.doesNotMatch(errorText(error), /first-half|second-half/);
        assert.ok(hostRejectedShareWrite(error), "nothing was sent, so nothing may be live");
        return true;
      },
    );
  }
});

test("a login written into the share address is refused and never shown", async () => {
  for (const address of ["https://owner:hunter2@nas.example.com", "owner:hunter2@nas.example.com"]) {
    const env = { [URL_VAR]: address };
    const backend = shareBackend(env);
    assert.equal(backend.address, "nas.example.com");
    assert.doesNotMatch(JSON.stringify(backend), /hunter2/);
    await assert.rejects(publishToHtmlApp("<h1>x</h1>", { env }), (error) => {
      assert.doesNotMatch(errorText(error), /hunter2/);
      assert.ok(hostRejectedShareWrite(error), "nothing was sent, so nothing may be live");
      return true;
    });
  }
});

function answering(status, body) {
  return /** @type {any} */ (async () => new Response(body, { status }));
}

async function failureText(run) {
  try {
    await run();
  } catch (error) {
    return errorText(error);
  }
  return assert.fail("the request must fail");
}

test("a secret the backend repeats is hidden however its JSON encoder escaped it", async () => {
  const secret = 'ab/cd"ef+gh';
  const spellings = [
    'ab/cd"ef+gh',
    String.raw`ab/cd\"ef+gh`,
    String.raw`ab\/cd\"ef+gh`,
    String.raw`ab/cd\u0022ef\u002Bgh`,
    String.raw`ab\\/cd\\\"ef+gh`,
  ];
  for (const url of ["https://nas.example.com", "https://api.ht-ml.app"]) {
    for (const spelling of spellings) {
      const bodies = [
        JSON.stringify({ detail: `denied: Bearer ${spelling}` }),
        `denied: Bearer ${spelling}`,
        `denied: ${"x".repeat(175)} Bearer ${spelling}`,
        `{"headers":{"authorization":"Bearer ${spelling}"}}`,
      ];
      for (const body of bodies) {
        const options = { env: { [URL_VAR]: url, [TOKEN_VAR]: secret }, fetch: answering(500, body) };
        const texts = [
          await failureText(() => publishToHtmlApp("<h1>x</h1>", options)),
          await failureText(() => updateHtmlApp("page1", "<h1>x</h1>", { ...options, updateKey: secret })),
        ];
        for (const text of texts) {
          assert.doesNotMatch(text, /ab\\*\/|cd\\|cd"|ef\+|ef\\|gh/, body);
          if (body.includes("denied:")) assert.match(text, /denied: .*Bearer \[hidden\]/);
        }
      }
    }
  }
});

test("a JSON error without a message shows only its status on the owner's server", async () => {
  for (const body of [
    '{"trace":"internal"}',
    '{"detail":{"trace":"internal"}}',
    '["internal"]',
    '"internal"',
    "null",
  ]) {
    const env = { [URL_VAR]: "https://nas.example.com" };
    const text = await failureText(() => publishToHtmlApp("<h1>x</h1>", { env, fetch: answering(500, body) }));
    assert.equal(text, "share server publish failed: HTTP 500", body);
  }
  const usable = {
    env: { [URL_VAR]: "https://nas.example.com" },
    fetch: answering(500, '{"detail":[],"error":"full"}'),
  };
  assert.equal(await failureText(() => publishToHtmlApp("x", usable)), "share server publish failed: full");
  const htmlApp = { env: {}, fetch: answering(500, '{"trace":"internal"}') };
  assert.equal(
    await failureText(() => publishToHtmlApp("x", htmlApp)),
    'ht-ml.app publish failed: {"trace":"internal"}',
  );
});

test("a refusal without a message is explained for the server and the action it came from", async () => {
  const own = { [URL_VAR]: "https://nas.example.com" };
  const updateKeyReason = "unauthorized (invalid update_key, or the site is password protected)";
  for (const body of ["", "{}"]) {
    const publish = (env, status) => failureText(() => publishToHtmlApp("x", { env, fetch: answering(status, body) }));
    const update = (env) =>
      failureText(() => updateHtmlApp("page1", "x", { env, updateKey: "uk", fetch: answering(401, body) }));

    assert.equal(await publish({}, 422), "ht-ml.app publish failed: the HTML failed ht-ml.app's content safety scan");
    assert.equal(
      await publish(own, 422),
      "share server publish failed: the HTML failed the host's content safety scan",
    );

    assert.match(await publish(own, 401), /^share server publish failed: unauthorized .*shareToken.*rejected.*missing/);
    assert.equal(await publish({}, 401), `ht-ml.app publish failed: ${updateKeyReason}`);
    assert.equal(await update(own), `share server update failed: ${updateKeyReason}`);
    assert.equal(await update({}), `ht-ml.app update failed: ${updateKeyReason}`);
  }
});
