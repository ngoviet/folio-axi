import assert from "node:assert/strict";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import {
  bindHost,
  clientHost,
  extraAllowedHosts,
  hostForUrl,
  LOOPBACK_HOST,
  linkHost,
  resolveConcreteListenHosts,
  withConfiguredHost,
  withConfiguredServerSettings,
} from "../src/paths.js";

test("bindHost defaults to loopback and honors FOLIO_AXI_HOST", () => {
  assert.equal(bindHost({}), LOOPBACK_HOST);
  assert.equal(bindHost({ FOLIO_AXI_HOST: "" }), LOOPBACK_HOST);
  assert.equal(bindHost({ FOLIO_AXI_HOST: "  " }), LOOPBACK_HOST);
  assert.equal(bindHost({ FOLIO_AXI_HOST: "100.64.0.1" }), "100.64.0.1");
  assert.equal(bindHost({ FOLIO_AXI_HOST: " 0.0.0.0 " }), "0.0.0.0");
});

test("clientHost dials the concrete primary listener for wildcard binds", () => {
  assert.equal(clientHost({}), LOOPBACK_HOST);
  assert.equal(clientHost({ FOLIO_AXI_HOST: "100.64.0.1" }), "100.64.0.1");
  assert.equal(clientHost({ FOLIO_AXI_HOST: "0.0.0.0" }), LOOPBACK_HOST);
  assert.equal(clientHost({ FOLIO_AXI_HOST: "::" }), LOOPBACK_HOST);
  assert.equal(clientHost({ FOLIO_AXI_HOST: "[::]" }), LOOPBACK_HOST);
  assert.equal(clientHost({ FOLIO_AXI_HOST: "0:0:0:0:0:0:0:0" }), LOOPBACK_HOST);
  assert.equal(clientHost({ FOLIO_AXI_HOST: "[0:0:0:0:0:0:0:0]" }), LOOPBACK_HOST);
  assert.equal(clientHost({ FOLIO_AXI_HOST: "::ffff:0.0.0.0" }), LOOPBACK_HOST);
});

test("extraAllowedHosts parses the whitespace-separated opt-in list", () => {
  assert.deepEqual(extraAllowedHosts({}), []);
  assert.deepEqual(extraAllowedHosts({ FOLIO_AXI_ALLOWED_HOSTS: "" }), []);
  assert.deepEqual(extraAllowedHosts({ FOLIO_AXI_ALLOWED_HOSTS: "  " }), []);
  assert.deepEqual(extraAllowedHosts({ FOLIO_AXI_ALLOWED_HOSTS: "proxy.example" }), ["proxy.example"]);
  assert.deepEqual(extraAllowedHosts({ FOLIO_AXI_ALLOWED_HOSTS: "  a.example   b.example\tc.example  " }), [
    "a.example",
    "b.example",
    "c.example",
  ]);
  assert.deepEqual(extraAllowedHosts({ FOLIO_AXI_ALLOWED_HOSTS: "*" }), ["*"]);
});

test("linkHost prefers FOLIO_AXI_LINK_HOST, then falls back to the dial host", () => {
  assert.equal(linkHost({}), LOOPBACK_HOST);
  assert.equal(linkHost({ FOLIO_AXI_LINK_HOST: "host.example" }), "host.example");
  assert.equal(linkHost({ FOLIO_AXI_LINK_HOST: "  " }), LOOPBACK_HOST);
  // Non-wildcard bind with no explicit link host -> links reuse the bind address.
  assert.equal(linkHost({ FOLIO_AXI_HOST: "100.64.0.1" }), "100.64.0.1");
  // Wildcard bind with an explicit link host -> links use the hostname, not 0.0.0.0.
  assert.equal(linkHost({ FOLIO_AXI_HOST: "0.0.0.0", FOLIO_AXI_LINK_HOST: "host.example" }), "host.example");
  // IPv6 wildcard bind with no explicit link host -> links use the concrete loopback listener.
  assert.equal(linkHost({ FOLIO_AXI_HOST: "::" }), LOOPBACK_HOST);
});

test("hostForUrl brackets IPv6 literals but leaves IPv4 and hostnames alone", () => {
  assert.equal(hostForUrl("127.0.0.1"), "127.0.0.1");
  assert.equal(hostForUrl("host.example"), "host.example");
  assert.equal(hostForUrl("::1"), "[::1]");
  assert.equal(hostForUrl("[::1]"), "[::1]");
});

test("a listen host lookup that hangs counts as not resolved", async () => {
  const lookup = () => new Promise(() => {});
  assert.deepEqual(await resolveConcreteListenHosts(["slow.invalid"], { lookup, keepUnresolved: true }), [
    "slow.invalid",
  ]);
  await assert.rejects(resolveConcreteListenHosts(["slow.invalid"], { lookup }), /timed out/);
});

// Folio: a server respawned by a process whose environment has no FOLIO_AXI_HOST (a waiting poll
// from a session started before the variable was set) used to come back on loopback only. The
// address can now also live in <state dir>/config.json, which every CLI and the server read.
test("withConfiguredHost fills FOLIO_AXI_HOST from config.json only when the environment has none", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "folio-config-host-"));
  const config = path.join(dir, "config.json");
  try {
    const bare = { FOLIO_AXI_PORT: "4388" };
    // No file, and no directory to look in: the environment is returned as it came.
    assert.equal(withConfiguredHost(bare, dir), bare);
    assert.equal(withConfiguredHost(bare, ""), bare);

    await writeFile(config, JSON.stringify({ host: "  192.168.1.5 " }));
    assert.deepEqual(withConfiguredHost(bare, dir), { FOLIO_AXI_PORT: "4388", FOLIO_AXI_HOST: "192.168.1.5" });
    assert.deepEqual(bare, { FOLIO_AXI_PORT: "4388" }, "the caller's environment is not modified");
    assert.equal(withConfiguredHost({ FOLIO_AXI_HOST: "  " }, dir).FOLIO_AXI_HOST, "192.168.1.5");

    // The environment wins.
    const explicit = { FOLIO_AXI_HOST: "100.64.0.1" };
    assert.equal(withConfiguredHost(explicit, dir), explicit);

    // A file saved by a Windows editor may start with a byte-order mark.
    await writeFile(config, `${String.fromCharCode(0xfeff)}${JSON.stringify({ host: "pc1.lan" })}`);
    assert.equal(withConfiguredHost(bare, dir).FOLIO_AXI_HOST, "pc1.lan");

    // Anything that is not a usable host leaves the environment alone.
    for (const body of ["{ not json", "[]", "null", '"192.168.1.5"', '{"host":42}', '{"host":""}', '{"host":"a b"}']) {
      await writeFile(config, body);
      assert.equal(withConfiguredHost(bare, dir), bare, body);
    }
    // Folio only ever reads the file.
    assert.deepEqual(await readdir(dir), ["config.json"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// The same weakness, for the two settings only the server reads: a server respawned by a process
// without FOLIO_AXI_INDEX or FOLIO_AXI_STALE_OPEN_DAYS came back with the defaults.
test("withConfiguredServerSettings fills the index and stale-page settings from config.json", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "folio-config-settings-"));
  const config = path.join(dir, "config.json");
  const INDEX = "FOLIO_AXI_INDEX";
  const DAYS = "FOLIO_AXI_STALE_OPEN_DAYS";
  try {
    const bare = { FOLIO_AXI_PORT: "4388" };
    assert.equal(withConfiguredServerSettings(bare, dir), bare, "no file");
    assert.equal(withConfiguredServerSettings(bare, ""), bare, "no directory to look in");

    // A day count is as natural a JSON number as a string; both reach the resolver as the text
    // an environment variable would hold.
    await writeFile(config, JSON.stringify({ host: "192.168.1.5", index: "lan", staleOpenDays: 30 }));
    assert.deepEqual(withConfiguredServerSettings(bare, dir), { FOLIO_AXI_PORT: "4388", [INDEX]: "lan", [DAYS]: "30" });
    assert.deepEqual(bare, { FOLIO_AXI_PORT: "4388" }, "the caller's environment is not modified");
    await writeFile(config, JSON.stringify({ index: 0, staleOpenDays: "off" }));
    assert.deepEqual(withConfiguredServerSettings({}, dir), { [INDEX]: "0", [DAYS]: "off" });

    // The environment wins, key by key, even when its own value is a typo.
    await writeFile(config, JSON.stringify({ index: "lan", staleOpenDays: 30 }));
    assert.deepEqual(withConfiguredServerSettings({ [INDEX]: "lna" }, dir), { [INDEX]: "lna", [DAYS]: "30" });
    const explicit = { [INDEX]: "off", [DAYS]: "7" };
    assert.equal(withConfiguredServerSettings(explicit, dir), explicit);
    // A blank variable is an unset one, as it is for the resolvers.
    assert.deepEqual(withConfiguredServerSettings({ [INDEX]: " ", [DAYS]: "" }, dir), { [INDEX]: "lan", [DAYS]: "30" });

    // Each helper fills only its own keys: the CLI's host lookup never picks up server settings.
    await writeFile(config, JSON.stringify({ host: "192.168.1.5", index: "lan", staleOpenDays: 30 }));
    assert.deepEqual(withConfiguredHost({}, dir), { FOLIO_AXI_HOST: "192.168.1.5" });
    assert.equal(withConfiguredServerSettings({}, dir).FOLIO_AXI_HOST, undefined);

    await writeFile(config, `${String.fromCharCode(0xfeff)}${JSON.stringify({ index: "off" })}`);
    assert.deepEqual(withConfiguredServerSettings({}, dir), { [INDEX]: "off" });

    // A file or a value that is not a setting is ignored, never thrown on.
    for (const body of [
      "{ not json",
      "[]",
      "null",
      '"lan"',
      '{"index":true,"staleOpenDays":null}',
      '{"index":["lan"],"staleOpenDays":{"days":3}}',
      '{"index":"","staleOpenDays":"  "}',
      '{"staleOpenDays":1e999}',
    ]) {
      await writeFile(config, body);
      assert.equal(withConfiguredServerSettings(bare, dir), bare, body);
    }
    assert.deepEqual(await readdir(dir), ["config.json"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
