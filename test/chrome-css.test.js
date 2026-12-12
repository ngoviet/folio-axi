import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

// Rules the review chrome's stylesheet must keep. A stylesheet has no behaviour to run here, so
// these only stop a rule from being dropped; real geometry is measured in a browser (the opt-in
// test/conversation-bubbles.browser.test.js, and the design-kit gate).
const css = (await readFile(new URL("../src/chrome.css", import.meta.url), "utf8")).replace(/\/\*[\s\S]*?\*\//g, "");

// The body of the phone breakpoint block (the query `MOBILE_SHEET_MEDIA` mirrors), found by its braces.
const phone = (() => {
  const start = css.indexOf("@media (max-width: 860px) {");
  assert.notEqual(start, -1, "chrome.css has a phone breakpoint");
  const open = css.indexOf("{", start);
  let depth = 0;
  for (let index = open; index < css.length; index += 1) {
    if (css[index] === "{") depth += 1;
    else if (css[index] === "}" && --depth === 0) return css.slice(open + 1, index);
  }
  throw new Error("the phone breakpoint block never closes");
})();

/** Every declaration block whose selector list names `selector` exactly, joined. */
function rule(selector) {
  const bodies = [];
  for (const match of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const selectors = match[1].split(",").map((entry) => entry.trim().replace(/\s+/g, " "));
    if (selectors.includes(selector)) bodies.push(match[2]);
  }
  assert.ok(bodies.length > 0, `chrome.css has no rule for ${selector}`);
  return bodies.join("\n");
}

/** The same, for rules inside the phone breakpoint. */
function phoneRule(selector) {
  const bodies = [];
  for (const match of phone.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const selectors = match[1].split(",").map((entry) => entry.trim().replace(/\s+/g, " "));
    if (selectors.includes(selector)) bodies.push(match[2]);
  }
  assert.ok(bodies.length > 0, `chrome.css has no phone rule for ${selector}`);
  return bodies.join("\n");
}

// ---- Conversation bubbles: the panel hides horizontal overflow, so a word that cannot wrap loses
// its tail. ----

test("the reviewer's own words and agent prose wrap long URLs and paths inside the bubble", () => {
  for (const selector of [".bubble-text", ".bubble.note .note-draft", ".chat-md"]) {
    assert.match(rule(selector), /overflow-wrap:\s*anywhere/, `${selector} lets an unbroken string wrap`);
  }
});

test("inline code stays whole when short and wraps with its chip intact when long", () => {
  const chip = rule(".chat-md code");
  assert.match(chip, /display:\s*inline-block/);
  assert.match(chip, /max-width:\s*100%/);
  const long = rule(".chat-md code.chat-code-long");
  assert.match(long, /display:\s*inline\b/);
  assert.match(long, /overflow-wrap:\s*anywhere/);
  assert.match(long, /box-decoration-break:\s*clone/);
  // A fenced block's inner <code> is not a chip.
  assert.match(rule(".chat-md pre code"), /display:\s*inline\b/);
});

// Same specificity as the heading rule, so only source order lets a reply that opens with a heading
// sit flush under its label.
test("a leading heading loses its top margin like any other first block", () => {
  const heading = css.indexOf(".chat-md .chat-h");
  const reset = css.indexOf(".chat-md > :first-child");
  assert.ok(heading !== -1 && reset !== -1);
  assert.ok(reset > heading, "the first-child reset comes after the heading rule");
  assert.match(rule(".chat-md > :first-child"), /margin-top:\s*0/);
});

test("the queued-note editor grows with its note up to a cap where the browser supports it", () => {
  const block = /@supports \(field-sizing: content\)\s*\{\s*\.queued-edit-input\s*\{([^}]*)\}/.exec(css);
  assert.ok(block, "the editor opts into content sizing behind @supports");
  assert.match(block[1], /field-sizing:\s*content/);
  assert.match(block[1], /max-height:\s*40vh/);
  assert.match(block[1], /overflow-y:\s*auto/);
});

// `--w-semibold` was used by the takeover button and never defined, so the button fell back to the
// inherited weight.
test("every weight token the stylesheet uses is defined", () => {
  const defined = new Set([...css.matchAll(/(--w-[\w-]+)\s*:/g)].map((match) => match[1]));
  const used = new Set([...css.matchAll(/var\(\s*(--w-[\w-]+)/g)].map((match) => match[1]));
  assert.ok(used.size > 0);
  assert.deepEqual(
    [...used].filter((token) => !defined.has(token)),
    [],
  );
});

// ---- Trouble on the tucked-away conversation: the phone dock and the collapsed panel's toggle. ----

test("the closed phone dock marks trouble in the danger colour and a warning in the accent", () => {
  assert.match(phoneRule(".panel-summary.is-alert"), /color:\s*var\(--danger\)/);
  assert.match(phoneRule(".panel-summary.is-warn"), /color:\s*var\(--accent\)/);
  // Colour is never the only sign: both carry a dot before the words.
  for (const selector of [".panel-summary.is-alert::before", ".panel-summary.is-warn::before"]) {
    assert.match(phoneRule(selector), /background:\s*currentColor/);
  }
  assert.match(phoneRule("body:not(.sheet-open) .panel-head.has-alert"), /box-shadow:\s*inset 0 2px 0 var\(--danger\)/);
});

test("the collapsed panel's toggle carries a danger dot for a failure", () => {
  const dot = rule(".sidebar-toggle.is-alert::after");
  assert.match(dot, /background:\s*var\(--danger\)/);
  assert.match(dot, /position:\s*absolute/);
});

// ---- An ended page stays readable: the ended card tucks into its toggle. ----

test("reading mode drops the ended backdrop and leaves only the toggle on the page", () => {
  const reading = rule(".ended-overlay.is-reading");
  assert.match(reading, /background:\s*none/, "nothing dims the page while it is being read");
  assert.match(reading, /inset:\s*auto auto /, "the overlay shrinks to its toggle instead of covering the page");
  assert.match(rule(".ended-overlay.is-reading .ended-card"), /display:\s*none/);
  // The base rule still covers the review by default (test/server.test.js pins its inset and tint).
  assert.doesNotMatch(rule(".ended-overlay"), /pointer-events/);
});

test("the ended toggle has a visible focus ring and a 44px target on phones", () => {
  const focus = rule(".ended-toggle:focus-visible");
  assert.match(focus, /outline:\s*2px solid var\(--accent\)/);
  // A dark ring inside the outline keeps it visible over a light artifact.
  assert.match(focus, /box-shadow:\s*0 0 0 2px var\(--bg-bar\)/);
  assert.match(phoneRule(".ended-toggle"), /min-height:\s*44px/);
  // A raised phone sheet owns the screen; the toggle comes back when the sheet is lowered.
  assert.match(phoneRule("body.sheet-open .ended-overlay.is-reading"), /display:\s*none/);
});
