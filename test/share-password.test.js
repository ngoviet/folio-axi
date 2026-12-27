import assert from "node:assert/strict";
import test from "node:test";

import { generateDiscardedPassword, generateSharePassword } from "../src/share-password.js";

test("generateSharePassword returns six digits, none of them a leading zero", () => {
  for (let i = 0; i < 2000; i += 1) {
    const password = generateSharePassword();
    assert.equal(typeof password, "string");
    // A leading zero is lost as soon as someone pastes the password into a spreadsheet.
    assert.match(password, /^[1-9][0-9]{5}$/);
  }
});

test("generateSharePassword draws from the whole range", () => {
  const seen = new Set();
  for (let i = 0; i < 200; i += 1) seen.add(generateSharePassword());
  // 200 draws from 900,000 values repeat about once in 45 runs, and never this often.
  assert.ok(seen.size > 190, `only ${seen.size} different passwords in 200`);
  assert.equal(new Set([...seen].map((password) => password[0])).size, 9);
});

test("generateDiscardedPassword stays long, because nobody has to type it", () => {
  assert.match(generateDiscardedPassword(), /^[A-Za-z0-9_-]{43}$/);
  assert.notEqual(generateDiscardedPassword(), generateDiscardedPassword());
});
