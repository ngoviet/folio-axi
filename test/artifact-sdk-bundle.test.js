import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";

import { createSdkJs } from "../src/server.js";

// The SDK the browser actually runs is a serialized bundle, not the module: `createSdkJs` has to
// declare every helper `createArtifactSdk` reaches for. A helper left out compiles fine and only
// ReferenceErrors on the first click, so these tests boot the served bundle and drive the real
// annotation path through a DOM stub instead of inspecting the module directly.

const mutationObservers = [];

function notifyAdded(parent, nodes) {
  for (const observer of mutationObservers) {
    let ancestor = parent;
    while (ancestor && ancestor !== observer.target) ancestor = ancestor.parentElement;
    if (ancestor && nodes.length) observer.callback([{ type: "childList", addedNodes: nodes }]);
  }
}

function decodeHtml(value) {
  return value.replace(
    /&(amp|lt|gt|quot|#39|middot);/g,
    (_, entity) => ({ amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'", middot: "·" })[entity],
  );
}

function createElement(tag) {
  const attributes = new Map();
  const queried = new Map();
  let html = "";
  const element = {
    tagName: String(tag).toUpperCase(),
    nodeName: String(tag).toUpperCase(),
    nodeType: 1,
    parentElement: null,
    children: [],
    childNodes: [],
    style: {},
    value: "",
    get innerHTML() {
      return (
        html ||
        element.childNodes
          .map((child) =>
            child.nodeType === 3
              ? child.data.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
              : child.textContent,
          )
          .join("")
      );
    },
    set innerHTML(value) {
      html = String(value);
      element.children.length = 0;
      element.childNodes.length = 0;
      const stack = [element];
      for (const token of html.match(/<[^>]*>|[^<]+/g) || []) {
        const parent = stack.at(-1);
        if (token.startsWith("</")) {
          stack.pop();
        } else if (token.startsWith("<")) {
          const match = /^<([\w-]+)([^>]*)>/.exec(token);
          if (!match) continue;
          const child = createElement(match[1]);
          for (const attr of match[2].matchAll(/([\w-]+)(?:="([^"]*)")?/g)) {
            child.setAttribute(attr[1], decodeHtml(attr[2] || ""));
          }
          parent.appendChild(child);
          if (!/\/$/.test(match[2]) && !/^(input|img|br|hr)$/i.test(match[1])) stack.push(child);
        } else {
          parent.appendChild({ nodeType: 3, data: decodeHtml(token), parentElement: null });
        }
      }
    },
    get textContent() {
      return element.childNodes.map((child) => (child.nodeType === 3 ? child.data : child.textContent)).join("");
    },
    set textContent(value) {
      element.children.length = 0;
      element.childNodes.length = 0;
      if (value) element.appendChild({ nodeType: 3, data: String(value), parentElement: null });
    },
    offsetWidth: 100,
    offsetHeight: 100,
    hidden: false,
    listeners: [],
    classList: {
      add() {},
      remove() {},
      contains() {
        return false;
      },
    },
    setAttribute(name, value) {
      attributes.set(name, String(value));
    },
    getAttribute(name) {
      return attributes.has(name) ? attributes.get(name) : null;
    },
    matches(selectorList) {
      return String(selectorList)
        .split(",")
        .some((part) => {
          const selector = part.trim();
          // `tag`, `[attr]`, or `tag[attr]` (e.g. `a[href]`): enough selector for what the SDK asks.
          if (selector.startsWith(".")) return (attributes.get("class") || "").split(/\s+/).includes(selector.slice(1));
          const bracket = selector.indexOf("[");
          const tag = bracket >= 0 ? selector.slice(0, bracket) : selector;
          if (tag && tag !== element.tagName.toLowerCase()) return false;
          return bracket < 0 || attributes.has(selector.slice(bracket + 1, selector.indexOf("]")).split("=")[0]);
        });
    },
    closest(selectorList) {
      let current = element;
      while (current) {
        if (current.matches(selectorList)) return current;
        current = current.parentElement;
      }
      return null;
    },
    appendChild(child) {
      child.parentElement = element;
      if (child.nodeType === 1) element.children.push(child);
      element.childNodes.push(child);
      notifyAdded(element, [child]);
      return child;
    },
    remove() {
      const index = element.parentElement?.children.indexOf(element) ?? -1;
      if (index >= 0) element.parentElement.children.splice(index, 1);
      const nodeIndex = element.parentElement?.childNodes.indexOf(element) ?? -1;
      if (nodeIndex >= 0) element.parentElement.childNodes.splice(nodeIndex, 1);
    },
    querySelector(selector) {
      const find = (node) => {
        for (const child of node.children) {
          if (child.matches(selector)) return child;
          const nested = find(child);
          if (nested) return nested;
        }
        return null;
      };
      const found = find(element);
      if (found) return found;
      if (!queried.has(selector)) queried.set(selector, createElement(selector.replace(/^[.#]/, "")));
      return queried.get(selector);
    },
    querySelectorAll() {
      return [];
    },
    getBoundingClientRect() {
      return { left: 10, top: 10, right: 110, bottom: 40, width: 100, height: 30 };
    },
    addEventListener(type, handler) {
      element.listeners.push({ type, handler });
    },
    removeEventListener() {},
    focus() {},
    click() {},
    scrollIntoView() {},
    attachShadow() {
      const shadowRoot = /** @type {any} */ (createElement("shadow-root"));
      // A new Reveal drops the previous marker by querying the shadow root for its class, so that
      // query answers with the markers actually appended there.
      shadowRoot.querySelectorAll = (selector) =>
        selector === ".lavish-reveal-marker"
          ? shadowRoot.children.filter((child) => child.className === "lavish-reveal-marker")
          : [];
      element.shadowRoot = shadowRoot;
      return shadowRoot;
    },
  };
  return element;
}

function appendTo(parent, child) {
  return parent.appendChild(child);
}

function cell(tag, text) {
  const element = createElement(tag);
  element.textContent = text;
  return element;
}

function descendants(element) {
  return element.children.flatMap((child) => [child, ...descendants(child)]);
}

function details(id, open) {
  const element = createElement("details");
  if (id) element.id = id;
  element.open = open;
  return element;
}

// The SDK runs in its own realm, so its objects are compared by value.
const plain = (value) => JSON.parse(JSON.stringify(value));

function stateReports(posted) {
  return posted.filter((message) => message.type === "lavish:reviewState");
}

// Resolves the `tag#id:nth-of-type(n) > ...` chains `selector()` emits against the stub tree, so a
// test can ask the SDK how many elements its own selector matches.
function queryChildChain(root, selectorText) {
  const parts = String(selectorText)
    .split(">")
    .map((part) => part.trim());
  const parsed = parts.map((part) => {
    const match = /^([a-z0-9-]+)(?:#([^:]+))?(?::nth-of-type\((\d+)\))?$/i.exec(part);
    return match ? { tag: match[1].toUpperCase(), id: match[2], nth: match[3] ? Number(match[3]) : null } : null;
  });
  if (parsed.some((part) => !part)) return [];
  const matchesPart = (node, part) => {
    if (!node || node.tagName !== part.tag) return false;
    if (part.id !== undefined && node.id !== part.id) return false;
    if (part.nth !== null) {
      const same = (node.parentElement?.children || []).filter((x) => x.tagName === node.tagName);
      if (same.indexOf(node) + 1 !== part.nth) return false;
    }
    return true;
  };
  const results = [];
  const visit = (node) => {
    let current = node;
    let ok = true;
    for (let index = parsed.length - 1; index >= 0; index -= 1) {
      if (!matchesPart(current, parsed[index])) {
        ok = false;
        break;
      }
      current = current.parentElement;
    }
    if (ok) results.push(node);
    for (const child of node.children) visit(child);
  };
  visit(root);
  return results;
}

function bootSdk({
  runAnimationFrames = false,
  revisionsScript = null,
  revisionMarkElements = [],
  htmlAnnotate = null,
  platform = "Linux",
  locationHref = undefined,
  structuralQueries = false,
  hash = "",
  onScrollTo = /** @type {(x: number, y: number) => void} */ (() => {}),
} = {}) {
  const posted = [];
  const documentListeners = [];
  mutationObservers.length = 0;
  const resizeObservers = [];
  const resizeObserved = [];
  // Deferred work the SDK schedules, run only when a test asks for it: the draft-anchor settle
  // re-query is a real timer, and asserting on it means running it rather than assuming it.
  const timers = [];
  const scheduleTimer = (fn, ms) => timers.push({ fn, ms }) && timers.length;
  const cancelTimer = (id) => {
    if (timers[id - 1]) timers[id - 1].cancelled = true;
  };
  /** @type {(selector: string) => any} */
  let documentQuery = () => null;
  /** @type {any} */
  let selection = null;
  const documentElement = createElement("html");
  const head = createElement("head");
  const body = createElement("body");
  if (htmlAnnotate !== null) documentElement.setAttribute("data-lavish-annotate", htmlAnnotate);
  appendTo(documentElement, head);
  appendTo(documentElement, body);
  for (const element of revisionMarkElements) appendTo(body, element);

  const sandbox = {
    parent: { postMessage: (message) => posted.push(message) },
    navigator: { platform },
    CSS: { escape: (value) => String(value) },
    Element: class Element {},
    MutationObserver: class MutationObserver {
      constructor(callback) {
        this.callback = callback;
        mutationObservers.push(this);
      }
      observe(target) {
        this.target = target;
      }
      disconnect() {}
    },
    Node: { TEXT_NODE: 3, ELEMENT_NODE: 1 },
    ResizeObserver: class ResizeObserver {
      constructor(callback) {
        this.callback = callback;
        this.disconnected = false;
        resizeObservers.push(this);
      }
      observe(element) {
        resizeObserved.push(element);
        this.disconnected = false;
      }
      unobserve() {}
      disconnect() {
        this.disconnected = true;
      }
    },
    URL: class extends URL {
      static createObjectURL() {
        return "blob:lavish-test";
      }
      static revokeObjectURL() {}
    },
    // A stub may carry the computed style the SDK should read for it.
    getComputedStyle: (element) => element?.computedStyle || {},
    setTimeout: scheduleTimer,
    clearTimeout: cancelTimer,
    requestAnimationFrame: (fn) => (runAnimationFrames ? scheduleTimer(fn, 0) : 0),
    document: {
      readyState: "complete",
      documentElement,
      head,
      body,
      activeElement: body,
      baseURI: "http://127.0.0.1/artifact/abc/index.html",
      addEventListener: (type, handler, options) =>
        documentListeners.push({ type, handler, capture: options === true || options?.capture === true }),
      removeEventListener() {},
      createElement,
      getElementById: () => null,
      querySelector: (selector) =>
        selector === "script[data-lavish-revisions]" ? revisionsScript : documentQuery(selector),
      querySelectorAll: (selector) => {
        if (selector === "[data-lavish-revision]") return revisionMarkElements;
        if (selector === "[id]") return descendants(body).filter((element) => element.id);
        if (selector === "details[id]") {
          return descendants(body).filter((element) => element.tagName === "DETAILS" && element.id);
        }
        return structuralQueries ? queryChildChain(documentElement, selector) : [];
      },
      getSelection: () => selection,
    },
  };
  const windowListeners = [];
  const opened = [];
  sandbox.window = {
    open: (...args) => {
      opened.push(args);
      return null;
    },
    addEventListener: (type, handler) => windowListeners.push({ type, handler }),
    removeEventListener(type, handler) {
      const index = windowListeners.findIndex((entry) => entry.type === type && entry.handler === handler);
      if (index >= 0) windowListeners.splice(index, 1);
    },
    setTimeout: scheduleTimer,
    clearTimeout: cancelTimer,
    requestAnimationFrame: (fn) => (runAnimationFrames ? scheduleTimer(fn, 0) : 0),
    innerWidth: 1280,
    innerHeight: 800,
    scrollX: 0,
    scrollY: 0,
    location: { origin: "http://127.0.0.1", hash, ...(locationHref ? { href: locationHref } : {}) },
    scrollTo: (x, y) => onScrollTo(x, y),
    URL: sandbox.URL,
  };
  sandbox.globalThis = sandbox;

  vm.runInNewContext(createSdkJs("abc", 3, "load-token"), sandbox);

  return {
    document: sandbox.document,
    Element: sandbox.Element,
    posted,
    opened,
    body,
    resizeObservers,
    resizeObserved,
    window: sandbox.window,
    dispatchWindow(type) {
      for (const entry of [...windowListeners]) if (entry.type === type) entry.handler({});
    },
    listenerCount(type) {
      return windowListeners.filter((entry) => entry.type === type).length;
    },
    api: sandbox.window.lavish,
    // The SDK checks `instanceof Element`, so a stub that must pass that check takes this prototype.
    asElement(stub) {
      return Object.setPrototypeOf(stub, sandbox.Element.prototype);
    },
    // Returns the dispatched event so a test can tell whether the SDK swallowed the click.
    click(target, modifiers = {}) {
      const listener = documentListeners.find((entry) => entry.type === "click");
      assert.ok(listener, "the SDK registers a document click listener");
      const event = {
        target,
        ctrlKey: false,
        metaKey: false,
        ...modifiers,
        defaultPrevented: false,
        preventDefault() {
          event.defaultPrevented = true;
        },
        stopPropagation() {},
      };
      listener.handler(event);
      return event;
    },
    // Releases the mouse over `target` with `text` selected inside it, as a drag-select would.
    selectText(target, text) {
      const textNode = { nodeType: 3, parentElement: target, parentNode: { childNodes: [] } };
      textNode.parentNode.childNodes.push(textNode);
      const range = {
        collapsed: false,
        commonAncestorContainer: textNode,
        startContainer: textNode,
        startOffset: 0,
        endContainer: textNode,
        endOffset: text.length,
        cloneRange: () => range,
        getClientRects: () => [],
        getBoundingClientRect: () => target.getBoundingClientRect(),
      };
      selection = { rangeCount: 1, getRangeAt: () => range, toString: () => text };
      const listener = documentListeners.find((entry) => entry.type === "mouseup");
      assert.ok(listener, "the SDK registers a document mouseup listener");
      listener.handler({ target });
      selection = null;
    },
    setDocumentQuery(query) {
      documentQuery = query;
    },
    // A control's `change`/`input`: capture listeners, then whatever the page's own handler
    // does, then the bubbling listeners - the order a browser runs them in.
    edit(type, target, pageHandler = () => {}) {
      const listeners = documentListeners.filter((entry) => entry.type === type);
      for (const entry of listeners.filter((listener) => listener.capture)) entry.handler({ target });
      pageHandler();
      for (const entry of listeners.filter((listener) => !listener.capture)) entry.handler({ target });
    },
    // `toggle` does not bubble, so only a capture-phase document listener sees it.
    toggle(target) {
      for (const entry of documentListeners.filter((listener) => listener.type === "toggle" && listener.capture)) {
        entry.handler({ target });
      }
    },
    // Runs only the timers shorter than `ms` until none are left: animation frames and other
    // immediate work, but none of the layout audit's settle or quiescence waits.
    async runTimersBelow(ms) {
      for (let round = 0; round < 100; round += 1) {
        await Promise.resolve();
        await Promise.resolve();
        const due = timers.filter((timer) => !timer.cancelled && !timer.ran && timer.ms < ms);
        if (due.length === 0) return;
        for (const timer of due) {
          timer.ran = true;
          timer.fn();
        }
      }
    },
    runTimers() {
      const pending = timers.splice(0, timers.length);
      for (const timer of pending) {
        if (!timer.cancelled && !timer.ran) timer.fn();
      }
    },
    async runAllTimers() {
      for (let round = 0; round < 100; round += 1) {
        await Promise.resolve();
        await Promise.resolve();
        const pending = timers.splice(0, timers.length);
        if (pending.length === 0) {
          await Promise.resolve();
          if (timers.length === 0) return;
          continue;
        }
        for (const timer of pending) {
          if (!timer.cancelled && !timer.ran) timer.fn();
        }
      }
      assert.fail("the SDK timer queue did not settle");
    },
    // Runs only the queued animation frames (the harness schedules them as 0 ms timers), leaving
    // longer timers such as the reveal marker's removal queued.
    runFrames() {
      const pending = timers.filter((timer) => timer.ms === 0 && !timer.ran && !timer.cancelled);
      for (const timer of pending) {
        timer.ran = true;
        timer.fn();
      }
    },
    // Runs the queued timers of exactly `ms` milliseconds.
    runTimersOf(ms) {
      for (const timer of timers.filter((entry) => entry.ms === ms && !entry.ran && !entry.cancelled)) {
        timer.ran = true;
        timer.fn();
      }
    },
    queuedMarks() {
      return documentElement.children
        .flatMap((child) => child.shadowRoot?.children || [])
        .filter((child) => child.className === "lavish-queued-mark");
    },
    revealMarkers() {
      return documentElement.children
        .flatMap((child) => child.shadowRoot?.children || [])
        .filter((child) => child.className === "lavish-reveal-marker");
    },
    // The chrome is the only legitimate sender, so its messages arrive with `source: parent`.
    sendChromeMessage(data, source = sandbox.parent) {
      const listeners = windowListeners.filter((entry) => entry.type === "message");
      assert.ok(listeners.length > 0, "the SDK registers a window message listener");
      for (const listener of listeners) listener.handler({ source, data });
    },
    cards() {
      return documentElement.children
        .flatMap((child) => child.shadowRoot?.children || [])
        .filter((child) => child.className === "lavish-annotation-card");
    },
    card() {
      const card = this.cards().at(-1);
      assert.ok(card, "clicking an element opens an annotation card");
      return card;
    },
    queue(text) {
      const card = this.card();
      card.querySelector("textarea").value = text;
      card.querySelector(".lavish-send").onclick();
      return posted.at(-1);
    },
  };
}

test("phone annotations stay in the visible part of the frame through keyboard resize and pan, and clean up", () => {
  const sdk = bootSdk();
  sdk.window.innerWidth = 390;
  sdk.window.innerHeight = 760;
  const target = appendTo(sdk.body, cell("p", "Low anchor"));
  target.getBoundingClientRect = () => ({ left: 30, top: 600, right: 130, bottom: 630, width: 100, height: 30 });
  const baseline = sdk.listenerCount("resize");
  const viewport = {
    type: "lavish:annotationViewport",
    artifact_load_token: "load-token",
    mobile: true,
    top: 0,
    height: 760,
  };
  sdk.sendChromeMessage(viewport);
  sdk.click(target);
  const card = sdk.card();
  assert.equal(card.style.top, "638px", "with room, the card sits under its anchor");
  assert.equal(card.style.maxHeight, "736px");
  assert.equal(card.style.overflowY, "auto");
  card.querySelector("textarea").value = "Keep my draft";

  // The opaque iframe still reports 760px; only the chrome sees the keyboard and pan.
  sdk.sendChromeMessage({ ...viewport, top: 80, height: 240 });
  assert.equal(card.style.top, "208px", "the keyboard lifts the card to the lowest place it still fits");
  assert.equal(card.style.maxHeight, "216px", "oversized cards scroll within the visible frame");
  sdk.sendChromeMessage({ ...viewport, top: 120, height: 90 });
  assert.equal(card.style.top, "132px", "a card with no room keeps its first line in view");
  assert.equal(card.style.maxHeight, "66px");
  sdk.sendChromeMessage({ ...viewport, artifact_load_token: "old-load", top: 0 });
  sdk.sendChromeMessage({ ...viewport, height: NaN });
  sdk.sendChromeMessage({ ...viewport, top: 0 }, { postMessage: () => 0 });
  assert.equal(card.style.top, "132px", "stale and malformed geometry is ignored");
  assert.equal(card.querySelector("textarea").value, "Keep my draft");

  const cardObserver = sdk.resizeObservers.at(-1);
  cardObserver.callback();
  assert.equal(card.style.top, "132px", "card growth keeps it in view");
  sdk.queue("Queue still works");
  assert.equal(cardObserver.disconnected, true, "closing disconnects the card size observer");
  assert.equal(sdk.posted.at(-1).prompt.prompt, "Queue still works");
  assert.equal(sdk.listenerCount("resize"), baseline, "closing removes card layout listeners");
  sdk.sendChromeMessage({ ...viewport, top: 0, height: 760 });
  sdk.dispatchWindow("resize");
  assert.equal(card.style.top, "132px", "closed cards are no longer positioned");
});

test("a narrow desktop frame keeps anchor placement until the chrome reports phone mode", () => {
  const sdk = bootSdk();
  sdk.window.innerWidth = 390;
  sdk.window.innerHeight = 220;
  sdk.click(appendTo(sdk.body, cell("p", "Anchor")));
  const card = sdk.card();
  assert.equal(card.style.left, "12px");
  assert.equal(card.style.top, "48px", "a narrow frame alone is not proof of a phone");
  assert.equal(card.style.maxHeight, "");
  assert.equal(card.style.overflowY, "");
  sdk.dispatchWindow("resize");
  assert.equal(card.style.top, "48px");
  const viewport = {
    type: "lavish:annotationViewport",
    artifact_load_token: "load-token",
    mobile: true,
    top: 100,
    height: 200,
  };
  sdk.sendChromeMessage(viewport);
  assert.equal(card.style.top, "112px");
  assert.equal(card.style.maxHeight, "176px");
  assert.equal(card.style.overflowY, "auto");
  sdk.sendChromeMessage({ ...viewport, mobile: false });
  assert.equal(card.style.top, "48px", "chrome desktop mode keeps anchor placement");
  assert.equal(card.style.maxHeight, "");
  assert.equal(card.style.overflowY, "");
});

for (const { label, attributes, enabled } of [
  { label: "default", attributes: {}, enabled: true },
  { label: "html off", attributes: { htmlAnnotate: "off" }, enabled: false },
  { label: "html on", attributes: { htmlAnnotate: "on" }, enabled: true },
  { label: "unknown html value", attributes: { htmlAnnotate: "no" }, enabled: true },
  { label: "empty html value", attributes: { htmlAnnotate: "" }, enabled: true },
]) {
  test(`annotation declaration honours ${label} and reports its initial mode`, () => {
    const sdk = bootSdk(attributes);
    const target = appendTo(sdk.body, cell("p", "Decision board"));
    assert.equal(sdk.click(target).defaultPrevented, enabled);
    assert.equal(sdk.cards().length, enabled ? 1 : 0);
    const mode = sdk.posted.find((message) => message.type === "lavish:annotationMode");
    assert.ok(mode, "the SDK reports the initial mode to the chrome");
    assert.equal(mode.enabled, enabled);
    assert.equal(mode.artifact_load_token, "load-token");
  });
}

// Applying the page's "off" default closes no card, so it must not report one gone: the chrome
// saves every `card: null` report over the stored draft, and the frame's load event that replays
// that draft can arrive after a slow image, later than the report.
test("a page that declares off reports no review state at boot", () => {
  const sdk = bootSdk({ htmlAnnotate: "off" });
  sdk.runTimers();
  assert.equal(
    sdk.posted.some((message) => message.type === "lavish:reviewState"),
    false,
    "nothing was open, so there is no card state to retire",
  );
  const target = appendTo(sdk.body, cell("h1", "Headline"));
  sdk.sendChromeMessage({
    type: "lavish:restoreReviewState",
    state: { card: { selector: "h1", text: "needs a shorter headline" }, fields: [] },
  });
  sdk.setDocumentQuery((selector) => (selector === "h1" ? target : null));
  sdk.runTimers();
  assert.equal(sdk.card().querySelector("textarea").value, "needs a shorter headline");
});

test("the chrome can turn annotation on and off after a page declares off", () => {
  const sdk = bootSdk({ htmlAnnotate: "off" });
  const target = appendTo(sdk.body, cell("p", "Decision board"));
  assert.equal(sdk.click(target).defaultPrevented, false);
  sdk.sendChromeMessage({ type: "lavish:setAnnotationMode", enabled: true });
  assert.equal(sdk.click(target).defaultPrevented, true);
  assert.equal(sdk.cards().length, 1);
  sdk.sendChromeMessage({ type: "lavish:setAnnotationMode", enabled: false });
  assert.equal(sdk.click(target).defaultPrevented, false);
  // This harness retains closed cards; no new card should appear while disabled.
  assert.equal(sdk.cards().length, 1);
  sdk.runTimers();
  const state = sdk.posted.filter((message) => message.type === "lavish:reviewState").at(-1);
  assert.equal(state.state.card, null, "turning annotation off closes the active card");
});

// Reveal scrolls smoothly, so the target's rect only reaches its final place once the scroll
// settles. This target reports its pre-scroll rect until the test says the scroll has settled.
function bootRevealTarget() {
  const sdk = bootSdk({ runAnimationFrames: true });
  const scroll = { settled: false, reads: 0 };
  const target = sdk.asElement(appendTo(sdk.body, cell("section", "Revised block")));
  const calls = [];
  target.scrollIntoView = (options) => calls.push(options);
  target.getBoundingClientRect = () =>
    ++scroll.reads && scroll.settled
      ? { left: 40, top: 300, right: 640, bottom: 420, width: 600, height: 120 }
      : { left: 40, top: 2200, right: 640, bottom: 2320, width: 600, height: 120 };
  sdk.setDocumentQuery((selector) => (selector === "#revised" ? target : null));
  return { sdk, scroll, calls };
}

function assertMarkerAtSettledRect(sdk) {
  const markers = sdk.revealMarkers();
  assert.equal(markers.length, 1);
  assert.deepEqual(
    { left: markers[0].style.left, top: markers[0].style.top, width: markers[0].style.width },
    { left: "40px", top: "300px", width: "600px" },
    "the marker sits on the settled rect, not the pre-scroll one",
  );
}

test("reveal keeps the smooth scroll and moves the marker to the settled rect frame by frame", () => {
  const { sdk, scroll, calls } = bootRevealTarget();
  sdk.sendChromeMessage({ type: "lavish:revealElement", selector: "#revised" });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].behavior, "smooth");
  scroll.settled = true;
  sdk.runFrames();
  assertMarkerAtSettledRect(sdk);
});

test("a reveal marker stops tracking once it is removed or replaced", () => {
  const { sdk, scroll } = bootRevealTarget();
  sdk.sendChromeMessage({ type: "lavish:revealElement", selector: "#revised" });
  sdk.sendChromeMessage({ type: "lavish:revealElement", selector: "#revised" });
  assert.equal(sdk.revealMarkers().length, 1, "a new reveal replaces the previous marker at once");
  const readsBeforeFrame = scroll.reads;
  sdk.runFrames();
  assert.equal(scroll.reads - readsBeforeFrame, 1, "a new reveal stops the previous one's frame loop");
  sdk.runTimersOf(2400);
  assert.equal(sdk.revealMarkers().length, 0);
  const readsAtRemoval = scroll.reads;
  sdk.runFrames();
  sdk.runFrames();
  assert.equal(scroll.reads, readsAtRemoval, "no frame re-reads the target after the marker is gone");
});

function buildTable(sdk) {
  const table = appendTo(sdk.body, createElement("table"));
  const thead = appendTo(table, createElement("thead"));
  const headerRow = appendTo(thead, createElement("tr"));
  for (const label of ["Permission / setting", "Visible state", "Database evidence"]) {
    appendTo(headerRow, cell("th", label));
  }
  const tbody = appendTo(table, createElement("tbody"));
  const dataRow = appendTo(tbody, createElement("tr"));
  appendTo(dataRow, cell("td", "Media & Apple Music"));
  appendTo(dataRow, cell("td", "4 apps"));
  const evidence = appendTo(dataRow, cell("td", ""));
  const badge = appendTo(evidence, cell("code", "Drive"));
  evidence.appendChild({ nodeType: 3, data: ", Neovide, Cursor", parentElement: null });
  return { evidence, badge };
}

test("a requested layout diagnostic publishes even when the result is unchanged", async () => {
  const sdk = bootSdk({ runAnimationFrames: true });

  await sdk.runAllTimers();
  const first = sdk.posted.filter((message) => message.type === "lavish:layoutDiagnostics");
  assert.equal(first.length, 1);

  sdk.sendChromeMessage({ type: "lavish:requestLayoutDiagnostics" });
  await sdk.runAllTimers();
  const diagnostics = sdk.posted.filter((message) => message.type === "lavish:layoutDiagnostics");
  assert.equal(diagnostics.length, 2);
  assert.equal(diagnostics[1].artifact_pass_sequence, diagnostics[0].artifact_pass_sequence + 1);
  assert.deepEqual(diagnostics[1].findings, diagnostics[0].findings);
});

// Upstream #370: the chrome's gate releases on this signal, so it must not wait for the audit's
// settle, quiescence, or stable-sample timers - those only feed the passive inbox.
test("the SDK signals reveal-ready after a painted frame, before the layout audit settles", async () => {
  const sdk = bootSdk({ runAnimationFrames: true });

  await sdk.runTimersBelow(50);
  const ready = sdk.posted.filter((message) => message.type === "lavish:revealReady");
  assert.equal(ready.length, 1);
  assert.equal(ready[0].artifact_revision, 3);
  assert.equal(ready[0].artifact_load_token, "load-token");
  assert.equal(
    sdk.posted.some((message) => message.type === "lavish:layoutDiagnostics"),
    false,
    "the audit is still waiting for geometry when the artifact is revealed",
  );

  await sdk.runAllTimers();
  assert.equal(
    sdk.posted.filter((message) => message.type === "lavish:layoutDiagnostics").length,
    1,
    "the audit still runs after the reveal and publishes its pass",
  );
  assert.equal(sdk.posted.filter((message) => message.type === "lavish:revealReady").length, 1);
});

test("the layout settle wait never observes SVG interiors", async () => {
  const sdk = bootSdk({ runAnimationFrames: true });
  const before = appendTo(sdk.body, cell("p", "Before the figure"));
  const svg = appendTo(sdk.body, createElement("svg"));
  const group = appendTo(svg, createElement("g"));
  const rect = appendTo(group, createElement("rect"));
  const foreign = appendTo(svg, createElement("foreignObject"));
  const foreignText = appendTo(foreign, cell("p", "inside the figure"));
  const after = appendTo(sdk.body, cell("p", "After the figure"));
  const all = [before, svg, group, rect, foreign, foreignText, after];
  /** @type {any} */ (sdk.body).querySelectorAll = (selector) => (selector === "*" ? all : []);

  await sdk.runAllTimers();

  assert.ok(sdk.resizeObserved.includes(before));
  assert.ok(sdk.resizeObserved.includes(svg), "the figure's own box still counts as geometry");
  assert.ok(sdk.resizeObserved.includes(after));
  for (const interior of [group, rect, foreign, foreignText]) {
    assert.equal(sdk.resizeObserved.includes(interior), false, `${interior.tagName} is inside the svg`);
  }
});

// The 800-element cap is applied to what the audit can inspect. A figure's hundreds of shapes are
// skipped by every audit already, so they must not use up the cap ahead of real page content.
test("the layout audit caps its elements after dropping diagram interiors", async () => {
  const sdk = bootSdk({ runAnimationFrames: true });
  const svg = sdk.asElement(appendTo(sdk.body, createElement("svg")));
  const shapes = Array.from({ length: 900 }, () => sdk.asElement(appendTo(svg, createElement("circle"))));
  const late = sdk.asElement(appendTo(sdk.body, cell("p", "Content after the figure")));
  let measured = 0;
  late.getBoundingClientRect = () => {
    measured += 1;
    return { left: 10, top: 10, right: 110, bottom: 40, width: 100, height: 30 };
  };
  /** @type {any} */ (sdk.body).querySelectorAll = (selector) => (selector === "*" ? [svg, ...shapes, late] : []);

  await sdk.runAllTimers();

  assert.ok(measured > 0, "the element after a 900-shape figure is still audited");
});

test("the served SDK echoes the snapshot request id", () => {
  const sdk = bootSdk();

  sdk.sendChromeMessage({ type: "lavish:requestSnapshot", snapshot_request_id: "snapshot-17" });

  const response = sdk.posted.at(-1);
  assert.equal(response.type, "lavish:snapshot");
  assert.equal(response.snapshot_request_id, "snapshot-17");
  assert.equal(response.artifact_load_token, "load-token");
});

// readArtifactRevisions calls parseRevisionRegistry and collectRevisionMarks, which in turn call
// the rest of the revision helper chain; a helper left out of the bundle only ReferenceErrors on
// this real read, which a source-grep over the bundle text cannot catch.
test("the served SDK bundle reports the artifact's own revision registry and marks", () => {
  const revisionsScript = createElement("script");
  revisionsScript.textContent = JSON.stringify([
    { id: "r1", label: "Tightened header copy", summary: "Shortened the hero headline" },
  ]);
  const marked = createElement("h1");
  marked.setAttribute("data-lavish-revision", "r1");
  marked.textContent = "Ship faster";

  const sdk = bootSdk({ revisionsScript, revisionMarkElements: [marked] });

  const message = sdk.posted.find((entry) => entry.type === "lavish:revisions");
  assert.ok(message, "the SDK reports the revision registry on load");
  assert.equal(message.revisions.length, 1);
  assert.equal(message.revisions[0].id, "r1");
  assert.equal(message.revisions[0].label, "Tightened header copy");
  assert.equal(message.revisions[0].mark_count, 1);
  assert.equal(message.marks.length, 1);
  assert.equal(message.marks[0].revision_id, "r1");
  assert.equal(message.marks[0].selector, "html > body > h1");
  assert.equal(message.marks[0].excerpt, "Ship faster");
});

test("the served SDK bundle queues a table-cell annotation without a missing-helper ReferenceError", () => {
  const sdk = bootSdk({ structuralQueries: true });
  const { evidence } = buildTable(sdk);

  sdk.click(evidence);
  const message = sdk.queue("Check this permission");

  assert.equal(message.type, "lavish:queuePrompt");
  assert.equal(message.prompt.prompt, "Check this permission");
  assert.deepEqual(
    { ...message.prompt.target },
    {
      type: "table-cell",
      selector: "body > table > tbody > tr > td:nth-of-type(3)",
      rowLabel: "Media & Apple Music",
      columnLabel: "Database evidence",
      text: "Drive, Neovide, Cursor",
    },
  );
});

test("the served SDK bundle keeps the clicked element's own identity inside a table cell", () => {
  const sdk = bootSdk({ structuralQueries: true });
  const { badge } = buildTable(sdk);

  sdk.click(badge);
  const message = sdk.queue("Rename this app");

  assert.equal(message.prompt.tag, "code");
  assert.equal(message.prompt.selector, "table > tbody > tr > td:nth-of-type(3) > code");
  assert.equal(message.prompt.text, "Drive");
  assert.equal(message.prompt.target.selector, "body > table > tbody > tr > td:nth-of-type(3)");
  assert.equal(message.prompt.target.columnLabel, "Database evidence");
});

test("the annotation card names the cell it annotates when the cell itself is clicked", () => {
  const sdk = bootSdk();
  const { evidence } = buildTable(sdk);

  sdk.click(evidence);

  assert.match(sdk.card().innerHTML, /Annotate cell: Media &amp; Apple Music → Database evidence/);
  assert.match(sdk.card().innerHTML, /about this table cell/);
});

test("the annotation card names the clicked element, not the cell, for a nested click", () => {
  const sdk = bootSdk();
  const { badge } = buildTable(sdk);

  sdk.click(badge);

  assert.match(sdk.card().innerHTML, /Annotate &lt;code&gt; in Media &amp; Apple Music → Database evidence/);
  assert.doesNotMatch(sdk.card().innerHTML, /about this table cell/);
});

test("the served SDK bundle resolves table coordinates only for annotation clicks", () => {
  const sdk = bootSdk();
  const { evidence } = buildTable(sdk);

  sdk.api.queuePrompt("Programmatic note", { element: evidence });

  assert.equal(sdk.posted.at(-1).prompt.target, undefined);
});

test("the served SDK bundle annotates elements outside tables with no table target", () => {
  const sdk = bootSdk();
  const paragraph = appendTo(sdk.body, cell("p", "Just prose"));

  sdk.click(paragraph);
  const message = sdk.queue("Reword this");

  assert.equal(message.prompt.tag, "p");
  assert.equal(message.prompt.target, undefined);
});

// closeCard() clears the element highlight, so that highlight standing or gone is the observable proof of close.
function pressEscape(textarea) {
  const listener = textarea.listeners.find((entry) => entry.type === "keydown");
  assert.ok(listener, "the annotation textarea registers a keydown listener");
  listener.handler({ key: "Escape", preventDefault() {} });
}

test("Escape closes an annotation card with no text and no attachment", () => {
  const sdk = bootSdk();
  const paragraph = appendTo(sdk.body, cell("p", "Just prose"));

  sdk.click(paragraph);
  const textarea = sdk.card().querySelector("textarea");
  textarea.value = "   "; // whitespace-only counts as empty
  pressEscape(textarea);

  assert.equal(paragraph.style.outline, "", "the highlight is cleared, proving the card closed");
});

test("Escape during IME composition leaves an empty annotation card open", () => {
  const sdk = bootSdk();
  const paragraph = appendTo(sdk.body, cell("p", "Just prose"));

  sdk.click(paragraph);
  const textarea = sdk.card().querySelector("textarea");
  const listener = textarea.listeners.find((entry) => entry.type === "keydown");
  listener.handler({ key: "Escape", isComposing: true, preventDefault() {} });

  assert.notEqual(paragraph.style.outline, "", "a composing Escape belongs to the IME, not the card");
});

test("the Enter that confirms an IME conversion in WebKit leaves the annotation card open", () => {
  const sdk = bootSdk();
  const paragraph = appendTo(sdk.body, cell("p", "Just prose"));

  sdk.click(paragraph);
  const textarea = sdk.card().querySelector("textarea");
  textarea.value = "漢字";
  const listener = textarea.listeners.find((entry) => entry.type === "keydown");
  let prevented = false;
  // WebKit fires compositionend before this keydown, so only keyCode 229 marks it as the IME's.
  listener.handler({ key: "Enter", isComposing: false, keyCode: 229, preventDefault: () => (prevented = true) });

  assert.equal(prevented, false, "the IME keeps its Enter");
  assert.notEqual(paragraph.style.outline, "", "the card stays open");
});

test("Escape leaves an annotation card with typed text open and untouched", () => {
  const sdk = bootSdk();
  const paragraph = appendTo(sdk.body, cell("p", "Just prose"));

  sdk.click(paragraph);
  const textarea = sdk.card().querySelector("textarea");
  textarea.value = "keep this note";
  pressEscape(textarea);

  assert.notEqual(paragraph.style.outline, "", "the card is still open, so the highlight remains");
  assert.equal(textarea.value, "keep this note", "Escape never discards the typed text");
});

test("Escape leaves an annotation card with an in-flight attachment open, even with no text", () => {
  const sdk = bootSdk();
  const paragraph = appendTo(sdk.body, cell("p", "Just prose"));

  sdk.click(paragraph);
  const card = sdk.card();
  const attachInput = card.querySelector(".lavish-attach-input");
  // Never resolves - only the synchronous "uploading" status addFiles sets is needed here.
  attachInput.files = [{ name: "shot.png", type: "image/png", size: 10, arrayBuffer: () => new Promise(() => {}) }];
  const changeListener = attachInput.listeners.find((entry) => entry.type === "change");
  assert.ok(changeListener, "the attach input registers a change listener");
  changeListener.handler();

  pressEscape(card.querySelector("textarea"));

  assert.notEqual(
    paragraph.style.outline,
    "",
    "an attachment mid-upload is unsent content, so Escape must not close the card",
  );
});

// The chrome cannot see into this document, so a draft whose anchor is gone is only ever retired
// if the SDK says so. Silence left it to be retried against every later load.
test("the served SDK bundle reports a draft whose anchor the artifact no longer has", () => {
  const sdk = bootSdk();

  sdk.sendChromeMessage({
    type: "lavish:restoreReviewState",
    state: { card: { selector: "#hero", text: "needs a shorter headline" }, fields: [] },
  });

  // The load event proves the document parsed, not that it finished rendering, so nothing is
  // reported until the anchor has had time to appear.
  assert.equal(
    sdk.posted.some((message) => message.type === "lavish:reviewDraftUnrestorable"),
    false,
  );

  sdk.runTimers();
  const report = sdk.posted.at(-1);
  assert.equal(report.type, "lavish:reviewDraftUnrestorable");
  assert.equal(report.selector, "#hero");
  assert.equal(report.artifact_load_token, "load-token");
});

// A section this page builds in script, or a Mermaid diagram, is not in the document when it
// loads. Reporting that as a missing anchor is how a live draft gets thrown away.
test("the served SDK bundle restores a draft whose anchor arrives after the load", () => {
  const sdk = bootSdk();
  let late = null;
  sdk.setDocumentQuery((selector) => (selector === "#hero" ? late : null));

  sdk.sendChromeMessage({
    type: "lavish:restoreReviewState",
    state: { card: { selector: "#hero", text: "needs a shorter headline" }, fields: [] },
  });
  late = appendTo(sdk.body, cell("h1", "Headline"));
  sdk.runTimers();

  assert.equal(
    sdk.posted.some((message) => message.type === "lavish:reviewDraftUnrestorable"),
    false,
    "an anchor that arrived late is restored, not reported gone",
  );
  assert.equal(sdk.card().querySelector("textarea").value, "needs a shorter headline");
});

test("the served SDK bundle reports nothing when there is no draft to restore", () => {
  const sdk = bootSdk();
  const before = sdk.posted.length;

  sdk.sendChromeMessage({ type: "lavish:restoreReviewState", state: { card: null, fields: [] } });
  sdk.sendChromeMessage({ type: "lavish:restoreReviewState", state: { card: { selector: "#hero", text: "  " } } });
  sdk.runTimers();

  // The replay opportunity is answered with the page's disclosure state, and nothing else.
  assert.deepEqual(plain(sdk.posted.slice(before).map((message) => message.state)), [{ details: [] }]);
});

// A live reload resets every <details> to the new file's default, which also changes the height
// above the remembered scroll. Identified sections go back first, so the scroll lands where it was
// (upstream #469).
test("identified details are restored by exact id before the scroll replay", () => {
  const order = [];
  const sdk = bootSdk({ onScrollTo: (x, y) => order.push(`scroll ${x},${y}`) });
  const summary = appendTo(sdk.body, details("summary", false));
  const inner = appendTo(summary, details("inner", false));
  const evidence = appendTo(sdk.body, details("evidence", true));
  const anonymous = appendTo(sdk.body, details("", false));
  const shared = appendTo(sdk.body, details("shared", false));
  const sharedSpan = appendTo(sdk.body, createElement("span"));
  sharedSpan.id = "shared";
  for (const element of [summary, inner, evidence, shared]) {
    let open = element.open;
    Object.defineProperty(element, "open", {
      get: () => open,
      set: (next) => {
        order.push(`${element.id} ${next}`);
        open = next;
      },
    });
  }

  sdk.sendChromeMessage({
    type: "lavish:restoreReviewState",
    state: {
      details: [
        { id: "evidence", open: false },
        { id: "summary", open: true },
        { id: "inner", open: false },
        { id: "shared", open: true },
        { id: "removed", open: true },
        { id: "summary", open: false },
        { id: 7, open: true },
        { id: "inner", open: "true" },
      ],
    },
  });
  sdk.sendChromeMessage({ type: "lavish:restoreScroll", x: 0, y: 900 });

  // Only the sections whose state differs are assigned, an ambiguous id is skipped, a nested
  // section is restored on its own, and nothing is clicked or coerced.
  assert.deepEqual(order, ["evidence false", "summary true", "scroll 0,900"]);
  assert.equal(anonymous.open, false);
  assert.equal(inner.open, false);
});

// The parser fires `toggle` for sections authored open. Reporting those before the chrome has
// replayed would store the new file's defaults over what the reader chose.
test("disclosure state is reported only after the chrome's replay opportunity", () => {
  const sdk = bootSdk();
  const summary = appendTo(sdk.body, details("summary", true));
  appendTo(sdk.body, details("evidence", false));

  sdk.toggle(summary);
  sdk.runTimers();
  assert.deepEqual(stateReports(sdk.posted), []);

  // A card closed before the replay reports the card alone, never the file's disclosure defaults.
  sdk.click(appendTo(sdk.body, cell("p", "Decision board")));
  sdk.card().querySelector(".lavish-cancel").onclick();
  sdk.runTimers();
  assert.deepEqual(
    stateReports(sdk.posted).map((message) => "details" in message.state),
    [false],
  );

  sdk.sendChromeMessage({ type: "lavish:restoreReviewState", state: { details: [] } });
  sdk.runTimers();
  summary.open = false;
  sdk.toggle(summary);
  sdk.runTimers();

  const reports = stateReports(sdk.posted).slice(1);
  assert.deepEqual(plain(reports.at(0).state), {
    details: [
      { id: "summary", open: true },
      { id: "evidence", open: false },
    ],
  });
  assert.deepEqual(plain(reports.at(-1).state), {
    details: [
      { id: "summary", open: false },
      { id: "evidence", open: false },
    ],
  });
  assert.equal(reports.at(-1).artifact_load_token, "load-token");
});

test("details reports retain absent saved ids and prefer present live state across reloads", () => {
  const sdk = bootSdk();
  const summary = appendTo(sdk.body, details("summary", false));
  const shared = appendTo(sdk.body, details("shared", false));
  const sharedSpan = appendTo(sdk.body, createElement("span"));
  sharedSpan.id = shared.id;
  const replaced = appendTo(sdk.body, createElement("span"));
  replaced.id = "replaced";
  sdk.sendChromeMessage({
    type: "lavish:restoreReviewState",
    state: {
      details: [
        { id: "late-open", open: true },
        { id: "late-closed", open: false },
        { id: "summary", open: true },
        { id: "shared", open: true },
        { id: "replaced", open: true },
      ],
    },
  });
  sdk.runTimers();
  const expected = [
    { id: "late-open", open: true },
    { id: "late-closed", open: false },
    { id: "summary", open: true },
  ];
  assert.deepEqual(plain(stateReports(sdk.posted).at(-1).state.details), expected);

  summary.open = false;
  sdk.toggle(summary);
  sdk.runTimers();
  expected[2].open = false;
  assert.deepEqual(plain(stateReports(sdk.posted).at(-1).state), { details: expected });

  sdk.click(appendTo(sdk.body, cell("p", "Decision board")));
  sdk.card().querySelector(".lavish-cancel").onclick();
  sdk.runTimers();
  const state = plain(stateReports(sdk.posted).at(-1).state);
  assert.equal(state.card, null);
  assert.deepEqual(state.details, expected);

  const reloaded = bootSdk();
  const lateOpen = appendTo(reloaded.body, details("late-open", false));
  const lateClosed = appendTo(reloaded.body, details("late-closed", true));
  const live = appendTo(reloaded.body, details("summary", true));
  reloaded.sendChromeMessage({ type: "lavish:restoreReviewState", state });
  assert.equal(lateOpen.open, true);
  assert.equal(lateClosed.open, false);
  assert.equal(live.open, false);
});

// A details report that also said `card: null` would retire a draft whose anchor has not rendered
// yet, so a toggle reports disclosure state alone.
test("a details toggle never reports over a draft still waiting for its anchor", () => {
  const sdk = bootSdk();
  const summary = appendTo(sdk.body, details("summary", false));
  sdk.sendChromeMessage({
    type: "lavish:restoreReviewState",
    state: { card: { selector: "#hero", text: "needs a shorter headline" }, fields: [] },
  });
  summary.open = true;
  sdk.toggle(summary);
  sdk.runTimers();

  assert.ok(stateReports(sdk.posted).length > 0);
  assert.equal(
    stateReports(sdk.posted).some((message) => "card" in message.state),
    false,
  );
});

// Folio deliberately leaves out upstream PR 475's fragment fallback, which skips the whole replay
// while the artifact URL has a fragment: one click on an in-page link would stop every later
// reload from bringing back the reader's place, sections, draft and answers.
test("a fragment in the artifact URL does not stop the replay", () => {
  const scrolls = [];
  const sdk = bootSdk({ hash: "#evidence", onScrollTo: (x, y) => scrolls.push([x, y]) });
  const summary = appendTo(sdk.body, details("summary", false));
  const target = appendTo(sdk.body, cell("h1", "Headline"));
  sdk.setDocumentQuery((selector) => (selector === "h1" ? target : null));

  sdk.sendChromeMessage({ type: "lavish:restoreReviewState", state: { details: [{ id: "summary", open: true }] } });
  sdk.sendChromeMessage({ type: "lavish:restoreScroll", x: 0, y: 900 });
  sdk.sendChromeMessage({
    type: "lavish:restoreReviewState",
    state: { card: { selector: "h1", text: "needs a shorter headline" }, fields: [] },
  });
  sdk.runTimers();

  assert.equal(summary.open, true);
  assert.deepEqual(scrolls, [[0, 900]]);
  assert.equal(sdk.card().querySelector("textarea").value, "needs a shorter headline");
  assert.deepEqual(plain(stateReports(sdk.posted).at(0).state), { details: [{ id: "summary", open: true }] });
});

// `showAnnotationCard` closes whatever card is open before it draws, so a late restore landing on
// a card the user opened inside the settle window would delete text they are still typing - text
// no report has carried to the chrome yet.
test("the served SDK bundle leaves a card the user opened alone when the anchor arrives late", () => {
  const sdk = bootSdk();
  let late = null;
  sdk.setDocumentQuery((selector) => (selector === "#hero" ? late : null));

  sdk.sendChromeMessage({
    type: "lavish:restoreReviewState",
    state: { card: { selector: "#hero", text: "needs a shorter headline" }, fields: [] },
  });

  const paragraph = appendTo(sdk.body, cell("p", "Just prose"));
  sdk.click(paragraph);
  sdk.card().querySelector("textarea").value = "typing something new";
  late = appendTo(sdk.body, cell("h1", "Headline"));
  sdk.runTimers();

  assert.equal(sdk.card().querySelector("textarea").value, "typing something new");
  // The draft is still stored on the chrome side, so a later load can try again; nothing here
  // claims the anchor is gone either.
  assert.equal(
    sdk.posted.some((message) => message.type === "lavish:reviewDraftUnrestorable"),
    false,
  );
});

// Cancelling a card reports `card: null`, which is what retires the stored draft on the chrome
// side. A late restore firing after that cancel would draw text the chrome no longer holds and
// report it back as a live draft, so the card the user dismissed reappears with someone else's
// text in it.
test("the served SDK bundle drops a late restore once the user has opened a card of their own", () => {
  const sdk = bootSdk();
  let late = null;
  sdk.setDocumentQuery((selector) => (selector === "#hero" ? late : null));

  sdk.sendChromeMessage({
    type: "lavish:restoreReviewState",
    state: { card: { selector: "#hero", text: "needs a shorter headline" }, fields: [] },
  });

  const paragraph = appendTo(sdk.body, cell("p", "Just prose"));
  sdk.click(paragraph);
  sdk.card().querySelector(".lavish-cancel").onclick();
  const cardsAfterCancel = sdk.cards().length;

  late = appendTo(sdk.body, cell("h1", "Headline"));
  sdk.runTimers();

  assert.equal(sdk.cards().length, cardsAfterCancel, "the cancelled card is not replaced by a restored one");
  assert.notEqual(sdk.card().querySelector("textarea").value, "needs a shorter headline");
  assert.equal(
    sdk.posted.some((message) => message.type === "lavish:reviewDraftUnrestorable"),
    false,
  );
});

test("clicking an element with a queued note asks the chrome to edit it instead of opening a card", () => {
  const sdk = bootSdk();
  const paragraph = appendTo(sdk.body, cell("p", "Just prose"));
  sdk.click(paragraph);
  const queued = sdk.queue("Reword this");
  sdk.sendChromeMessage({ type: "lavish:queuedAnchors", selectors: [queued.prompt.selector] });
  // The stub shadow root keeps closed cards, so a new card shows as a higher count.
  const cardsBefore = sdk.cards().length;

  sdk.click(paragraph);

  assert.equal(sdk.cards().length, cardsBefore);
  const message = sdk.posted.at(-1);
  assert.equal(message.type, "lavish:editQueuedAnchor");
  assert.equal(message.selector, queued.prompt.selector);
  assert.equal(message.artifact_load_token, "load-token");
});

test("an element whose queued note left the queue opens a fresh card again", () => {
  const sdk = bootSdk();
  const paragraph = appendTo(sdk.body, cell("p", "Just prose"));
  sdk.click(paragraph);
  const queued = sdk.queue("Reword this");
  sdk.sendChromeMessage({ type: "lavish:queuedAnchors", selectors: [queued.prompt.selector] });
  sdk.sendChromeMessage({ type: "lavish:queuedAnchors", selectors: [] });
  const cardsBefore = sdk.cards().length;

  sdk.click(paragraph);

  assert.equal(sdk.cards().length, cardsBefore + 1);
});

test("the chrome can hand an element click back for a fresh card", () => {
  const sdk = bootSdk();
  const paragraph = appendTo(sdk.body, cell("p", "Just prose"));
  sdk.setDocumentQuery((selector) => (selector === "body > p" ? paragraph : null));

  sdk.sendChromeMessage({ type: "lavish:annotateElement", selector: "body > p" });

  assert.match(sdk.card().innerHTML, /Annotate &lt;p&gt;/);
});

// A Mermaid node as the SDK sees one: a `<g class="node">` inside an SVG Mermaid rendered.
function buildMermaidNode(sdk) {
  const svg = appendTo(sdk.body, createElement("svg"));
  svg.id = "mermaid-1";
  const node = appendTo(svg, createElement("g"));
  node.id = "flowchart-A-0";
  const matchesTag = node.matches;
  node.matches = (selectorList) =>
    String(selectorList)
      .split(",")
      .some((part) => part.trim() === "g.node") || matchesTag(selectorList);
  const label = appendTo(node, cell("span", "Start"));
  const shape = appendTo(node, createElement("rect"));
  return { label, shape };
}

test("a note queued from a diagram node's label opens again from the node's shape", () => {
  const sdk = bootSdk();
  const { label, shape } = buildMermaidNode(sdk);
  sdk.click(label);
  const queued = sdk.queue("Rename this step");
  sdk.sendChromeMessage({
    type: "lavish:queuedAnchors",
    selectors: [queued.prompt.selector, queued.prompt.target.selector],
  });
  const cardsBefore = sdk.cards().length;

  sdk.click(shape);

  assert.equal(sdk.cards().length, cardsBefore);
  const message = sdk.posted.at(-1);
  assert.equal(message.type, "lavish:editQueuedAnchor");
  assert.equal(message.selector, queued.prompt.target.selector);
});

// The chrome hands a click on a node whose note is already sending back as `annotateElement` with
// the node's own selector, so a note can be queued from the `<g>` itself. A click on any of its
// shapes still finds that note: the node is one target however deep the click lands.
test("a note queued on a diagram node itself opens again from the node's shape", () => {
  const sdk = bootSdk({ structuralQueries: true });
  const { label, shape } = buildMermaidNode(sdk);
  const node = label.parentElement;
  sdk.setDocumentQuery((selector) => (selector === "g#flowchart-A-0" ? node : null));
  sdk.sendChromeMessage({ type: "lavish:annotateElement", selector: "g#flowchart-A-0" });
  const queued = sdk.queue("Rename this step");
  assert.equal(queued.prompt.selector, queued.prompt.target.selector);
  sdk.sendChromeMessage({ type: "lavish:queuedAnchors", selectors: [queued.prompt.selector] });
  const cardsBefore = sdk.cards().length;

  sdk.click(shape);

  assert.equal(sdk.cards().length, cardsBefore);
  const message = sdk.posted.at(-1);
  assert.equal(message.type, "lavish:editQueuedAnchor");
  assert.equal(message.selector, queued.prompt.selector);
});

// Every note inside a diagram node also answers to the node's selector, and the chrome opens the
// newest note carrying the selector it is given. A click on an element with its own note must
// name that note's selector, not the node's, or it would open a later note on another shape.
test("a click inside a diagram node reopens the clicked element's own note before the node's", () => {
  const sdk = bootSdk({ structuralQueries: true });
  const { label, shape } = buildMermaidNode(sdk);
  const otherShape = appendTo(label.parentElement, createElement("path"));
  const notes = [];
  for (const [element, text] of [
    [shape, "Recolour this box"],
    [label, "Rename this step"],
    [otherShape, "Thicken this border"],
  ]) {
    sdk.click(element);
    notes.push(sdk.queue(text).prompt);
  }
  sdk.sendChromeMessage({
    type: "lavish:queuedAnchors",
    selectors: [...new Set(notes.flatMap((prompt) => [prompt.selector, prompt.target.selector]))],
  });

  sdk.click(label);

  const message = sdk.posted.at(-1);
  assert.equal(message.type, "lavish:editQueuedAnchor");
  assert.equal(message.selector, notes[1].selector);
});

test("a click inside a table cell opens only the note on the exact element clicked", () => {
  const sdk = bootSdk();
  const { evidence } = buildTable(sdk);
  const strong = appendTo(evidence, cell("strong", "Drive"));
  const em = appendTo(evidence, cell("em", "Cursor"));
  sdk.click(evidence);
  const cellNote = sdk.queue("Explain this cell");
  sdk.click(strong);
  const strongNote = sdk.queue("Explain this app");
  sdk.sendChromeMessage({
    type: "lavish:queuedAnchors",
    selectors: [cellNote.prompt.selector, strongNote.prompt.selector],
  });
  const cardsBefore = sdk.cards().length;

  sdk.click(em);

  assert.equal(sdk.cards().length, cardsBefore + 1);
  assert.notEqual(sdk.posted.at(-1)?.type, "lavish:editQueuedAnchor");
});

// In annotate mode a plain click on a link annotates it, so Ctrl-click (Cmd-click on macOS) is the
// way to follow the link without leaving annotate mode: the SDK steps aside and the browser opens it.
function buildLink(sdk, href = "https://example.com/spec") {
  const link = appendTo(sdk.body, cell("a", "Read the spec"));
  link.setAttribute("href", href);
  // A real anchor's `href` property is the resolved absolute URL.
  link.href = href;
  const inner = appendTo(link, cell("span", "spec"));
  return { link, inner };
}

// The follow modifier is the platform's own: Cmd on macOS, Ctrl elsewhere. Meta on Linux/Windows
// is the Super/Windows key, which is not a link-follow gesture there, so it annotates like a plain click.
for (const [platform, modifier] of [
  ["MacIntel", "metaKey"],
  ["Linux x86_64", "ctrlKey"],
  ["Win32", "ctrlKey"],
]) {
  test(`${modifier}-click on a link on ${platform} follows the link instead of annotating`, () => {
    const sdk = bootSdk({ platform });
    const { link, inner } = buildLink(sdk);

    for (const target of [link, inner]) {
      const event = sdk.click(target, { [modifier]: true });
      assert.equal(event.defaultPrevented, false, "the browser's own link handling runs");
    }
    assert.equal(sdk.cards().length, 0);
  });
}

for (const [platform, modifier] of [
  ["Linux x86_64", "metaKey"],
  ["Win32", "metaKey"],
  ["MacIntel", "ctrlKey"],
]) {
  test(`${modifier}-click on a link on ${platform} annotates like a plain click`, () => {
    const sdk = bootSdk({ platform });
    const { link } = buildLink(sdk);

    const event = sdk.click(link, { [modifier]: true });

    assert.equal(event.defaultPrevented, true, "the SDK keeps the frame from navigating");
    assert.match(sdk.card().innerHTML, /Annotate &lt;a&gt;/);
  });
}

test("a plain click on a link in annotate mode still opens an annotation card", () => {
  const sdk = bootSdk();
  const { link } = buildLink(sdk);

  const event = sdk.click(link);

  assert.equal(event.defaultPrevented, true);
  assert.match(sdk.card().innerHTML, /Annotate &lt;a&gt;/);
});

test("a modified click on something that is not a link still annotates", () => {
  const sdk = bootSdk();
  const paragraph = appendTo(sdk.body, cell("p", "Just prose"));

  const event = sdk.click(paragraph, { ctrlKey: true });

  assert.equal(event.defaultPrevented, true);
  assert.match(sdk.card().innerHTML, /Annotate &lt;p&gt;/);
});

test("Ctrl-click follows a link even when the link already has a queued note", () => {
  const sdk = bootSdk();
  const { link } = buildLink(sdk);
  sdk.click(link);
  const queued = sdk.queue("Is this the right spec?");
  sdk.sendChromeMessage({ type: "lavish:queuedAnchors", selectors: [queued.prompt.selector] });
  const postedBefore = sdk.posted.length;

  const event = sdk.click(link, { ctrlKey: true });

  assert.equal(event.defaultPrevented, false);
  assert.equal(
    sdk.posted.slice(postedBefore).some((message) => message.type === "lavish:editQueuedAnchor"),
    false,
  );
});

test("Ctrl-click on a link after a text selection does not eat the next plain click", () => {
  const sdk = bootSdk();
  const { link } = buildLink(sdk);
  const paragraph = appendTo(sdk.body, cell("p", "Just prose"));
  sdk.selectText(paragraph, "prose");
  assert.match(sdk.card().innerHTML, /Annotate text/, "the selection opens a text annotation card");

  const followed = sdk.click(link, { ctrlKey: true });
  assert.equal(followed.defaultPrevented, false);

  sdk.click(paragraph);

  assert.match(sdk.card().innerHTML, /Annotate &lt;p&gt;/);
});

// The plain click above gives no sign that the link can still be opened, so a link's card carries
// an Open link button and names the click that skips the card.
for (const [platform, followKey] of [
  ["Win32", "Ctrl"],
  ["MacIntel", "⌘"],
]) {
  test(`a link's annotation card on ${platform} offers to open the link and names ${followKey}+click`, () => {
    const sdk = bootSdk({ platform });
    const { inner } = buildLink(sdk);

    sdk.click(inner);

    const card = sdk.card();
    assert.equal(card.querySelector(".lavish-open-link").textContent.trim(), "Open link ↗");
    assert.equal(
      card.querySelector(".lavish-link-hint").textContent,
      `${followKey}+click or middle-click opens the link directly`,
    );
    assert.equal(
      card.querySelector(".lavish-hint").textContent,
      `Enter to queue · ${followKey}+Enter to send · paste or drop an image`,
    );
  });
}

test("Open link opens the link in a new tab and closes a card that holds nothing yet", () => {
  const sdk = bootSdk();
  const { link } = buildLink(sdk);
  sdk.click(link);

  assert.notEqual(link.style.outline, "", "the open card highlights the link");

  sdk.card().querySelector(".lavish-open-link").onclick();

  assert.deepEqual(sdk.opened, [["https://example.com/spec", "_blank", "noopener"]]);
  assert.equal(link.style.outline, "", "the highlight is cleared, proving the card closed");
});

test("Open link keeps a card with typed text open", () => {
  const sdk = bootSdk();
  const { link } = buildLink(sdk);
  sdk.click(link);
  const card = sdk.card();
  card.querySelector("textarea").value = "Wrong spec version";

  card.querySelector(".lavish-open-link").onclick();

  assert.equal(sdk.opened.length, 1);
  assert.notEqual(link.style.outline, "", "the card stays open");
  assert.equal(card.querySelector("textarea").value, "Wrong spec version");
});

test("a card for anything but an http(s) link offers no Open link button", () => {
  for (const build of [
    (sdk) => appendTo(sdk.body, cell("p", "Just prose")),
    (sdk) => buildLink(sdk, "javascript:alert(1)").link,
    (sdk) => buildLink(sdk, "mailto:someone@example.com").link,
  ]) {
    const sdk = bootSdk();
    sdk.click(build(sdk));
    assert.doesNotMatch(sdk.card().innerHTML, /lavish-open-link|lavish-link-hint/);
  }
});

// A link to a place in this page resolves to the artifact's own URL. Opening it in a tab loads a
// second, disconnected copy of the review where queued notes never reach the chrome.
test("a link to a place in this page offers no Open link button", () => {
  const page = "http://127.0.0.1/artifact/abc/index.html?artifact_revision=1&artifact_load_token=t";
  for (const [href, resolved] of [
    ["#muc-2", `${page}#muc-2`],
    ["#", `${page}#`],
    [page, page],
  ]) {
    const sdk = bootSdk({ locationHref: `${page}#top` });
    const { link } = buildLink(sdk, href);
    link.href = resolved;
    sdk.click(link);
    assert.doesNotMatch(sdk.card().innerHTML, /lavish-open-link|lavish-link-hint/, href);
  }

  const sdk = bootSdk({ locationHref: page });
  const { link } = buildLink(sdk, "other.html");
  link.href = "http://127.0.0.1/artifact/abc/other.html";
  sdk.click(link);
  assert.match(sdk.card().innerHTML, /lavish-open-link/, "a sibling page still opens in a new tab");
});

test("a text selection inside a link annotates the text and offers no Open link button", () => {
  const sdk = bootSdk();
  const { inner } = buildLink(sdk);

  sdk.selectText(inner, "spec");

  assert.match(sdk.card().innerHTML, /Annotate text/);
  assert.doesNotMatch(sdk.card().innerHTML, /lavish-open-link/);
});

test("a link's card translates its Open link button and hint", () => {
  const sdk = bootSdk();
  const { link } = buildLink(sdk);
  sdk.sendChromeMessage({ type: "lavish:setLanguage", language: "vi" });
  sdk.click(link);

  const card = sdk.card();
  assert.equal(card.querySelector(".lavish-open-link").textContent.trim(), "Mở link ↗");
  assert.equal(card.querySelector(".lavish-link-hint").textContent, "Ctrl+bấm hoặc bấm chuột giữa để mở thẳng link");
});

// #445: two structurally identical elements deeper than five levels used to share one selector,
// so clicking the second reopened the first one's queued note.
test("structurally identical deep elements get distinct selectors and their own notes", () => {
  const sdk = bootSdk({ structuralQueries: true });
  const images = [];
  for (let index = 0; index < 2; index += 1) {
    let node = appendTo(sdk.body, createElement("section"));
    for (let depth = 0; depth < 4; depth += 1) node = appendTo(node, createElement("div"));
    images.push(appendTo(node, createElement("img")));
  }

  sdk.click(images[0]);
  const first = sdk.queue("Swap this photo");
  sdk.sendChromeMessage({ type: "lavish:queuedAnchors", selectors: [first.prompt.selector] });
  const cardsBefore = sdk.cards().length;

  sdk.click(images[1]);

  assert.equal(sdk.cards().length, cardsBefore + 1, "the second image opens a fresh card");
  assert.notEqual(sdk.posted.at(-1)?.type, "lavish:editQueuedAnchor");
  const second = sdk.queue("Crop this one");
  assert.notEqual(second.prompt.selector, first.prompt.selector);
  assert.deepEqual(queryChildChain(sdk.body.parentElement, first.prompt.selector), [images[0]]);
  assert.deepEqual(queryChildChain(sdk.body.parentElement, second.prompt.selector), [images[1]]);
});

// An id only stops the climb when it names one element: generated pages repeat ids.
test("a repeated id does not stop the selector climb", () => {
  const sdk = bootSdk({ structuralQueries: true });
  const images = [];
  for (let index = 0; index < 2; index += 1) {
    const section = appendTo(sdk.body, createElement("section"));
    const card = appendTo(section, createElement("div"));
    card.id = "card";
    images.push(appendTo(card, createElement("img")));
  }

  sdk.click(images[0]);
  const first = sdk.queue("Swap this photo");
  sdk.click(images[1]);
  const second = sdk.queue("Crop this one");

  assert.notEqual(second.prompt.selector, first.prompt.selector);
  assert.deepEqual(queryChildChain(sdk.body.parentElement, first.prompt.selector), [images[0]]);
  assert.deepEqual(queryChildChain(sdk.body.parentElement, second.prompt.selector), [images[1]]);
});

// A chain that matches nothing in the document (here a detached subtree) is not unique either.
test("a selector matching no element keeps climbing", () => {
  const sdk = bootSdk({ structuralQueries: true });
  const detached = createElement("main");
  const images = [];
  for (let index = 0; index < 2; index += 1) {
    let node = appendTo(detached, createElement("section"));
    for (let depth = 0; depth < 4; depth += 1) node = appendTo(node, createElement("div"));
    images.push(appendTo(node, createElement("img")));
  }

  sdk.click(images[0]);
  const first = sdk.queue("Swap this photo");
  sdk.click(images[1]);
  const second = sdk.queue("Crop this one");

  assert.notEqual(second.prompt.selector, first.prompt.selector);
});

// In an HTML document a type selector matches an SVG element only in its own case, so a chain
// through `<foreignObject>` (Mermaid wraps every node label in one) must keep that case to name
// anything. The stubbed query below answers the way a browser does for the lowercased tag.
test("a selector through an SVG foreignObject keeps its case and names the clicked element", () => {
  const sdk = bootSdk({ structuralQueries: true });
  const svg = appendTo(appendTo(sdk.body, createElement("section")), createElement("svg"));
  const foreignObject = appendTo(svg, createElement("foreignObject"));
  foreignObject.localName = "foreignObject";
  const label = appendTo(
    appendTo(appendTo(foreignObject, createElement("div")), createElement("p")),
    createElement("span"),
  );
  const query = sdk.document.querySelectorAll;
  sdk.document.querySelectorAll = (selector) => (String(selector).includes("foreignobject") ? [] : query(selector));

  sdk.click(label);
  const queued = sdk.queue("Rename this step");

  assert.deepEqual(sdk.document.querySelectorAll(queued.prompt.selector), [label]);
});

// A queued note made before a structurally identical branch appeared must still
// reopen when its element is clicked, though that element's fresh selector is now longer.
test("a queued note reopens after an identical branch is added beside it", () => {
  const sdk = bootSdk({ structuralQueries: true });
  const build = () => {
    let node = appendTo(sdk.body, createElement("section"));
    for (let depth = 0; depth < 4; depth += 1) node = appendTo(node, createElement("div"));
    return appendTo(node, createElement("img"));
  };
  const original = build();
  sdk.click(original);
  const queued = sdk.queue("Swap this photo");
  const twin = build();
  sdk.sendChromeMessage({ type: "lavish:queuedAnchors", selectors: [queued.prompt.selector] });
  const cardsBefore = sdk.cards().length;

  sdk.click(original);

  assert.equal(sdk.cards().length, cardsBefore);
  const message = sdk.posted.at(-1);
  assert.equal(message.type, "lavish:editQueuedAnchor");
  assert.equal(message.selector, queued.prompt.selector);

  // The new twin is not the element the note resolves to, so it opens a fresh card.
  sdk.click(twin);
  assert.equal(sdk.cards().length, cardsBefore + 1);
});

// `snapshot()` reads only uid/tag/text, so it must not build selectors, whose
// uniqueness checks query the whole document once per element.
test("snapshot does not query the document for selector uniqueness", () => {
  const sdk = bootSdk({ structuralQueries: true });
  for (let index = 0; index < 3; index += 1) {
    let node = appendTo(sdk.body, createElement("section"));
    for (let depth = 0; depth < 4; depth += 1) node = appendTo(node, createElement("div"));
  }
  // The stub Element class matches nothing; let snapshot()'s walk see the stub elements.
  Object.defineProperty(sdk.Element, Symbol.hasInstance, { value: (value) => Boolean(value?.tagName) });
  const queries = [];
  const realQuery = sdk.document.querySelectorAll;
  sdk.document.querySelectorAll = (selector) => {
    queries.push(selector);
    return realQuery(selector);
  };

  sdk.sendChromeMessage({ type: "lavish:requestSnapshot", snapshot_request_id: "s-1" });

  const response = sdk.posted.at(-1);
  assert.equal(response.type, "lavish:snapshot");
  assert.match(response.snapshot, /section/);
  assert.deepEqual(queries, []);
});

// An identical branch inserted *before* the annotated one makes the queued selector's
// first match the new copy. The note must still follow the element it was queued from.
test("a queued note follows its element when an identical branch is inserted before it", () => {
  const sdk = bootSdk({ structuralQueries: true });
  const build = () => {
    const section = appendTo(sdk.body, createElement("section"));
    let node = section;
    for (let depth = 0; depth < 4; depth += 1) node = appendTo(node, createElement("div"));
    return { section, img: appendTo(node, createElement("img")) };
  };
  const original = build().img;
  sdk.click(original);
  const queued = sdk.queue("Swap this photo");
  const copy = build();
  sdk.body.children.splice(sdk.body.children.indexOf(copy.section), 1);
  sdk.body.children.unshift(copy.section);
  sdk.sendChromeMessage({ type: "lavish:queuedAnchors", selectors: [queued.prompt.selector] });
  const cardsBefore = sdk.cards().length;

  sdk.click(copy.img);
  assert.equal(sdk.cards().length, cardsBefore + 1);
  assert.notEqual(sdk.posted.at(-1)?.type, "lavish:editQueuedAnchor");

  sdk.click(original);
  const message = sdk.posted.at(-1);
  assert.equal(message.type, "lavish:editQueuedAnchor");
  assert.equal(message.selector, queued.prompt.selector);
});

// Two notes on one element whose selector changed between them: the chrome lists selectors oldest
// note first and opens the newest note carrying the selector it gets, so a click must name the
// newer note's selector, as it did when the click sent the element's fresh selector.
test("a click reopens the newer of two notes queued on one element whose selector changed", () => {
  const sdk = bootSdk({ structuralQueries: true });
  const paragraph = appendTo(sdk.body, cell("p", "Just prose"));
  sdk.api.queuePrompt("Reword this", { element: paragraph, queueKey: "" });
  const older = sdk.posted.at(-1).prompt;
  const inserted = cell("p", "Inserted above");
  inserted.parentElement = sdk.body;
  sdk.body.children.unshift(inserted);
  sdk.api.queuePrompt("Shorten this", { element: paragraph, queueKey: "" });
  const newer = sdk.posted.at(-1).prompt;
  assert.notEqual(newer.selector, older.selector);
  sdk.sendChromeMessage({ type: "lavish:queuedAnchors", selectors: [older.selector, newer.selector] });

  sdk.click(paragraph);

  const message = sdk.posted.at(-1);
  assert.equal(message.type, "lavish:editQueuedAnchor");
  assert.equal(message.selector, newer.selector);
});

// A note the chrome cannot open (it is Sending) answers the reopen click with
// `lavish:annotateElement` and the note's stored selector. The fresh card must open on the
// element the note was queued from, not on the inserted copy that selector now matches first.
test("a fresh card for a note that cannot open lands on its element, not the copy its selector now names first", () => {
  const sdk = bootSdk({ structuralQueries: true });
  sdk.setDocumentQuery((selector) => queryChildChain(sdk.body.parentElement, selector)[0] ?? null);
  const build = () => {
    const section = appendTo(sdk.body, createElement("section"));
    let node = section;
    for (let depth = 0; depth < 4; depth += 1) node = appendTo(node, createElement("div"));
    return { section, img: appendTo(node, createElement("img")) };
  };
  const original = build().img;
  sdk.click(original);
  const queued = sdk.queue("Swap this photo");
  const copy = build();
  sdk.body.children.splice(sdk.body.children.indexOf(copy.section), 1);
  sdk.body.children.unshift(copy.section);
  assert.equal(queryChildChain(sdk.body.parentElement, queued.prompt.selector)[0], copy.img);

  sdk.sendChromeMessage({ type: "lavish:annotateElement", selector: queued.prompt.selector });
  const fresh = sdk.queue("Crop this one");

  assert.deepEqual(queryChildChain(sdk.body.parentElement, fresh.prompt.selector), [original]);
});

// After a reload the frame has no record of which element a note came from, so the note falls
// back to its selector and the element that selector names reopens it.
test("after a reload a queued note reopens on the element its selector names", () => {
  const before = bootSdk({ structuralQueries: true });
  before.click(appendTo(before.body, cell("p", "Just prose")));
  const queued = before.queue("Reword this");
  const sdk = bootSdk({ structuralQueries: true });
  const reloaded = appendTo(sdk.body, cell("p", "Just prose"));
  sdk.sendChromeMessage({ type: "lavish:queuedAnchors", selectors: [queued.prompt.selector] });
  const cardsBefore = sdk.cards().length;

  sdk.click(reloaded);

  assert.equal(sdk.cards().length, cardsBefore);
  assert.equal(sdk.posted.at(-1).type, "lavish:editQueuedAnchor");
  assert.equal(sdk.posted.at(-1).selector, queued.prompt.selector);
});

// After a reload the stored selector may be written differently from the selector the page now
// builds for the same element. It still reopens the note when it names that one element alone.
test("after a reload a queued selector that names only the clicked element reopens its note", () => {
  const sdk = bootSdk({ structuralQueries: true });
  const paragraph = appendTo(sdk.body, cell("p", "Just prose"));
  sdk.sendChromeMessage({ type: "lavish:queuedAnchors", selectors: ["body > p"] });
  const cardsBefore = sdk.cards().length;

  sdk.click(paragraph);

  assert.equal(sdk.cards().length, cardsBefore);
  assert.equal(sdk.posted.at(-1).type, "lavish:editQueuedAnchor");
  assert.equal(sdk.posted.at(-1).selector, "body > p");
});

// A text note is about the words, so no click reopens it, and it must not take over an element
// note's selector string either. After a reorder hands that string to another element, a text note
// queued inside that element would otherwise make a click there reopen the other element's note.
test("a text note queued inside an element does not make a click there reopen another element's note", () => {
  const sdk = bootSdk({ structuralQueries: true });
  const moved = appendTo(sdk.body, cell("p", "First"));
  const other = appendTo(sdk.body, cell("p", "Second"));
  sdk.click(moved);
  const elementNote = sdk.queue("Reword this");
  sdk.body.children.reverse();
  sdk.selectText(other, "Second");
  // The drag-select's own click, which the SDK swallows.
  sdk.click(other);
  sdk.queue("Fix this wording");
  sdk.sendChromeMessage({ type: "lavish:queuedAnchors", selectors: [elementNote.prompt.selector] });
  const cardsBefore = sdk.cards().length;

  sdk.click(other);

  assert.notEqual(sdk.posted.at(-1)?.type, "lavish:editQueuedAnchor", "the text note reopened another element's note");
  assert.equal(sdk.cards().length, cardsBefore + 1);
});

// Once a queued note's element is removed from the page, a different element that
// now matches its stored selector must not reopen that note; it opens a fresh card instead.
test("a queued note whose element was removed does not reopen on the element now matching its selector", () => {
  const sdk = bootSdk({ structuralQueries: true });
  const paragraph = appendTo(sdk.body, cell("p", "Just prose"));
  sdk.click(paragraph);
  const queued = sdk.queue("Reword this");
  paragraph.isConnected = false;
  sdk.body.children.splice(sdk.body.children.indexOf(paragraph), 1);
  const other = appendTo(sdk.body, cell("p", "Other text"));
  sdk.sendChromeMessage({ type: "lavish:queuedAnchors", selectors: [queued.prompt.selector] });
  const cardsBefore = sdk.cards().length;

  sdk.click(other);

  assert.notEqual(sdk.posted.at(-1)?.type, "lavish:editQueuedAnchor", "another element reopened the note");
  assert.equal(sdk.cards().length, cardsBefore + 1);
});

// After a reload the page has no record of which element a note came from, so its selector only
// reopens it when that selector names exactly one element, the one clicked.
test("after a reload a queued selector reopens its note only when it names exactly the clicked element", () => {
  const sdk = bootSdk({ structuralQueries: true });
  const first = appendTo(sdk.body, cell("p", "Just prose"));
  appendTo(sdk.body, cell("p", "Just prose"));
  sdk.sendChromeMessage({ type: "lavish:queuedAnchors", selectors: ["body > p"] });
  const cardsBefore = sdk.cards().length;

  sdk.click(first);

  assert.notEqual(sdk.posted.at(-1)?.type, "lavish:editQueuedAnchor", "an ambiguous selector reopened the note");
  assert.equal(sdk.cards().length, cardsBefore + 1);
});

// Deep repeated structure can climb past 300 chars. The queued prompt keeps the whole
// selector, it still names only the clicked element, and a click on it reopens the note.
test("a selector longer than 300 chars is queued whole and still reopens its note", () => {
  const sdk = bootSdk({ structuralQueries: true });
  const images = [];
  for (let index = 0; index < 2; index += 1) {
    let node = appendTo(sdk.body, createElement("section"));
    for (let depth = 0; depth < 60; depth += 1) node = appendTo(node, createElement("div"));
    images.push(appendTo(node, createElement("img")));
  }
  sdk.click(images[1]);
  const queued = sdk.queue("Swap this photo");

  assert.ok(queued.prompt.selector.length > 300, `selector is ${queued.prompt.selector.length} chars`);
  assert.deepEqual(queryChildChain(sdk.body.parentElement, queued.prompt.selector), [images[1]]);

  sdk.sendChromeMessage({ type: "lavish:queuedAnchors", selectors: [queued.prompt.selector] });
  sdk.click(images[1]);
  assert.equal(sdk.posted.at(-1).type, "lavish:editQueuedAnchor");
  assert.equal(sdk.posted.at(-1).selector, queued.prompt.selector);
});

// A Mermaid node's target carries its own selector, so snapshot() must not build
// that one either; tag and text still come from the node.
test("snapshot does not query the document for a diagram node's selector", () => {
  const sdk = bootSdk({ structuralQueries: true });
  buildMermaidNode(sdk);
  Object.defineProperty(sdk.Element, Symbol.hasInstance, { value: (value) => Boolean(value?.tagName) });
  const queries = [];
  const realQuery = sdk.document.querySelectorAll;
  sdk.document.querySelectorAll = (selector) => {
    queries.push(selector);
    return realQuery(selector);
  };

  sdk.sendChromeMessage({ type: "lavish:requestSnapshot", snapshot_request_id: "s-1" });

  const response = sdk.posted.at(-1);
  assert.equal(response.type, "lavish:snapshot");
  assert.match(response.snapshot, /mermaid-node/);
  assert.match(response.snapshot, /Start/);
  assert.deepEqual(queries, []);
});

test("setDocumentMeta posts the title and icon the page asked for, stamped with the load token", () => {
  const sdk = bootSdk();
  sdk.api.setDocumentMeta({ title: "(1) Board", icon: "data:image/svg+xml,<svg/>" });
  const message = sdk.posted.find((entry) => entry.type === "lavish:documentMeta");
  assert.deepEqual(
    { ...message },
    {
      type: "lavish:documentMeta",
      title: "(1) Board",
      icon: "data:image/svg+xml,<svg/>",
      artifact_load_token: "load-token",
    },
  );
});

test("setDocumentMeta forwards null to restore, omits unset fields and drops non-strings", () => {
  const sdk = bootSdk();
  sdk.api.setDocumentMeta({ title: null });
  sdk.api.setDocumentMeta({ icon: 42, title: { toString: () => "x" } });
  sdk.api.setDocumentMeta();
  const messages = sdk.posted.filter((entry) => entry.type === "lavish:documentMeta");
  assert.deepEqual(
    messages.map((entry) => JSON.parse(JSON.stringify({ title: entry.title, icon: entry.icon }))),
    [{ title: null }, {}, {}],
  );
});

test("the SDK asks the chrome for the language, since the sandboxed frame has no storage of its own", () => {
  const sdk = bootSdk();
  assert.ok(sdk.posted.some((message) => message.type === "lavish:requestLanguage"));
});

function cardCopy(sdk) {
  const card = sdk.card();
  return {
    heading: card.querySelector(".lavish-heading").textContent,
    placeholder: card.querySelector("textarea").getAttribute("placeholder"),
    attach: card.querySelector(".lavish-attach").textContent,
    cancel: card.querySelector(".lavish-cancel").textContent,
    queue: card.querySelector(".lavish-send").textContent,
    hint: card.querySelector(".lavish-hint").textContent,
  };
}

// Upstream #336. A `data-lavish-question` wrapper shows that its answer is waiting to be sent. The
// chrome owns the queue, so the mark follows the chrome's list and never the page's own call.
function bootQuestion({ name = "plan" } = {}) {
  const sdk = bootSdk({ runAnimationFrames: true });
  const form = appendTo(sdk.body, createElement("form"));
  form.setAttribute("data-lavish-question", name);
  form.getBoundingClientRect = () => ({ left: 40, top: 120, right: 640, bottom: 320, width: 600, height: 200 });
  const submit = appendTo(form, cell("button", "Queue this answer"));
  sdk.document.querySelectorAll = (selector) => (selector === "[data-lavish-question]" ? [form] : []);
  return { sdk, form, submit };
}

function confirmQueued(sdk, keys) {
  sdk.sendChromeMessage({ type: "lavish:queuedQuestions", keys });
  // One frame creates the status region, the next puts its words in.
  sdk.runFrames();
  sdk.runFrames();
}

// Folio: the chrome cannot see into this document, so an empty Send & End can only hold back for
// work the SDK reports: an answer picked in a question and never queued, or a card still holding
// something.
const lastState = (sdk) => {
  sdk.runTimers();
  return stateReports(sdk.posted).at(-1)?.state;
};

test("an answer picked in a question is reported as unqueued until the page queues", () => {
  const { sdk, form, submit } = bootQuestion();
  const radio = sdk.asElement(appendTo(form, createElement("input")));

  sdk.edit("change", radio);
  assert.equal(lastState(sdk).unqueued, true);

  sdk.api.queuePrompt("Use plan A", { element: submit });
  assert.equal(lastState(sdk).unqueued, false);
});

test("a long answer saved for a reload never ends in half an emoji", () => {
  const { sdk, form } = bootQuestion();
  const answer = sdk.asElement(appendTo(form, createElement("textarea")));
  form.querySelectorAll = () => [answer];
  answer.value = `${"x".repeat(1999)}\u{1F327} rain`;

  sdk.edit("input", answer);

  assert.equal(lastState(sdk).fields[0].value, "x".repeat(1999));
});

test("a page that queues from its own change handler leaves nothing unqueued", () => {
  const { sdk, form } = bootQuestion();
  const radio = sdk.asElement(appendTo(form, createElement("input")));

  sdk.edit("change", radio, () => sdk.api.queuePrompt("Use plan A", { element: radio }));

  assert.equal(lastState(sdk).unqueued, false);
});

test("an answer restored after a reload stays unqueued", () => {
  const { sdk, form, submit } = bootQuestion();
  sdk.sendChromeMessage({ type: "lavish:restoreReviewState", state: { card: null, fields: [], unqueued: true } });

  sdk.edit("input", sdk.asElement(appendTo(sdk.body, createElement("input"))));
  sdk.api.queuePrompt("Use plan A", { element: submit });

  assert.equal(lastState(sdk).unqueued, false, "queueing clears what the reload brought back");
  assert.ok(form);
});

test("a page that queues at boot reports no review state", () => {
  const { sdk, submit } = bootQuestion();

  sdk.api.queuePrompt("Loaded", { element: submit });
  sdk.runTimers();

  assert.equal(stateReports(sdk.posted).length, 0, "a `card: null` report here would erase a stored draft");
});

test("a card holding text is reported as held, including a text-range card", () => {
  // One SDK per case: this harness keeps closed cards, which a browser removes.
  for (const open of ["element", "text"]) {
    const sdk = bootSdk();
    const target = sdk.asElement(appendTo(sdk.body, cell("p", "Decision board")));
    if (open === "element") sdk.click(target);
    else sdk.selectText(target, "Decision");
    sdk.runTimers();
    assert.equal(stateReports(sdk.posted).length, 0, "opening a card reports nothing");

    // The stub matches a class selector by attribute, which `className` does not set.
    sdk.card().setAttribute("class", "lavish-annotation-card");
    const textarea = sdk.card().querySelector("textarea");
    textarea.value = "Reword these words";
    textarea.listeners.find((listener) => listener.type === "input").handler();

    const state = lastState(sdk);
    assert.equal(state.held, true, `${open}: an ending would lose this text`);
    assert.equal(state.card === null, open === "text", "only an element card can be restored");
  }
});

test("an answer queued from a question wrapper carries the question, whatever queueKey the page chose", () => {
  const { sdk, submit } = bootQuestion();
  const outside = appendTo(sdk.body, cell("button", "Elsewhere"));
  const queuedPrompt = () => sdk.posted.filter((message) => message.type === "lavish:queuePrompt").at(-1).prompt;

  sdk.api.queuePrompt("Use plan A", { element: submit });
  assert.equal(queuedPrompt()._lavishQueueKey, "question:plan");
  assert.equal(queuedPrompt()._lavishQuestionKey, "question:plan");

  sdk.api.queuePrompt("Use plan B", { element: submit, queueKey: "my-own-key" });
  assert.equal(queuedPrompt()._lavishQueueKey, "my-own-key");
  assert.equal(queuedPrompt()._lavishQuestionKey, "question:plan");

  // An explicit empty key opts out of replacement, and so of the mark: that is how an annotation
  // made inside a question stays a note about the page and not the question's answer.
  sdk.api.queuePrompt("Reword this", { element: submit, queueKey: "" });
  assert.equal(Object.hasOwn(queuedPrompt(), "_lavishQuestionKey"), false);

  sdk.api.queuePrompt("Unrelated", { element: outside });
  assert.equal(Object.hasOwn(queuedPrompt(), "_lavishQuestionKey"), false);
});

test("a question shows its queued mark only once the chrome confirms the answer is in the queue", () => {
  const { sdk, submit } = bootQuestion();

  sdk.api.queuePrompt("Use plan A", { element: submit });
  sdk.runFrames();
  sdk.runFrames();
  assert.equal(sdk.queuedMarks().length, 0, "the page's own call marks nothing");

  confirmQueued(sdk, ["question:plan"]);
  const [mark] = sdk.queuedMarks();
  assert.ok(mark, "the confirmed question is marked");
  assert.equal(mark.getAttribute("role"), "status", "the mark is announced politely");
  assert.equal(mark.textContent, "Queued");
  assert.equal(mark.style.opacity, "");
  // The label sits across the question's top edge, where a card has padding and not words, so the
  // mark's box starts 14px above the question and is otherwise the question's own.
  assert.deepEqual(
    { left: mark.style.left, top: mark.style.top, width: mark.style.width, height: mark.style.height },
    { left: "40px", top: "106px", width: "600px", height: "214px" },
  );
});

// A question taller than the screen is answered at its bottom, with its top scrolled away. The
// mark has to be where the reviewer is looking, so it stays at the top of what is visible.
test("a queued mark stays in view when its question's top is scrolled off screen", () => {
  const { sdk, form } = bootQuestion();
  form.getBoundingClientRect = () => ({ left: 40, top: -900, right: 640, bottom: 300, width: 600, height: 1200 });

  confirmQueued(sdk, ["question:plan"]);
  const [mark] = sdk.queuedMarks();
  assert.equal(mark.style.opacity, "");
  assert.deepEqual({ top: mark.style.top, height: mark.style.height }, { top: "0px", height: "300px" });
});

test("a queued mark is one stable node per question and goes when its answer leaves the queue", () => {
  const { sdk } = bootQuestion();

  confirmQueued(sdk, ["question:plan"]);
  const [first] = sdk.queuedMarks();
  confirmQueued(sdk, ["question:plan", "question:other"]);
  assert.equal(sdk.queuedMarks().length, 1, "a re-answer or another question adds no second mark here");
  assert.equal(sdk.queuedMarks()[0], first, "a rebuilt status region would be announced again");

  confirmQueued(sdk, []);
  assert.equal(sdk.queuedMarks().length, 0);
});

test("a queued mark is not drawn for a question the page no longer shows", () => {
  const { sdk, form } = bootQuestion();
  form.getBoundingClientRect = () => ({ left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 });

  confirmQueued(sdk, ["question:plan"]);

  assert.equal(sdk.queuedMarks().length, 1, "the answer is still queued, so the region stays");
  assert.equal(sdk.queuedMarks()[0].style.opacity, "0");
  assert.equal(sdk.queuedMarks()[0].textContent, "Queued", "and keeps its words, so it is not announced twice");
});

// The mark is fixed, so the browser clips nothing for it. A question inside a scrolling panel
// would otherwise have its mark painted over whatever lies outside the panel.
test("a queued mark is clipped to the scrolling panel and the viewport around its question", () => {
  const { sdk, form } = bootQuestion();
  const panel = createElement("section");
  panel.computedStyle = { overflowX: "visible", overflowY: "auto", borderTopWidth: "2px", borderBottomWidth: "2px" };
  panel.getBoundingClientRect = () => ({ left: 20, top: 100, right: 700, bottom: 260, width: 680, height: 160 });
  form.parentElement = panel;
  panel.parentElement = sdk.body;

  confirmQueued(sdk, ["question:plan"]);
  const [mark] = sdk.queuedMarks();
  assert.deepEqual(
    { left: mark.style.left, top: mark.style.top, width: mark.style.width, height: mark.style.height },
    { left: "40px", top: "106px", width: "600px", height: "152px" },
    "the panel's padding box ends the mark at 258px, not the question's 320px",
  );

  // Scrolled so only the question's last 18px show: the mark is cut to that strip and no part of
  // it is drawn above the panel's own top edge.
  form.getBoundingClientRect = () => ({ left: 40, top: -80, right: 640, bottom: 120, width: 600, height: 200 });
  sdk.sendChromeMessage({ type: "lavish:queuedQuestions", keys: ["question:plan"] });
  sdk.runFrames();
  assert.deepEqual({ top: mark.style.top, height: mark.style.height }, { top: "102px", height: "18px" });
  form.getBoundingClientRect = () => ({ left: 40, top: 120, right: 640, bottom: 320, width: 600, height: 200 });

  panel.getBoundingClientRect = () => ({ left: 20, top: 400, right: 700, bottom: 560, width: 680, height: 160 });
  sdk.sendChromeMessage({ type: "lavish:queuedQuestions", keys: ["question:plan"] });
  sdk.runFrames();
  assert.equal(mark.style.opacity, "0", "a question scrolled out of its panel shows no mark");
});

test("the queued mark follows the chrome's language", () => {
  const { sdk } = bootQuestion();
  sdk.sendChromeMessage({ type: "lavish:setLanguage", language: "vi" });

  confirmQueued(sdk, ["question:plan"]);
  assert.equal(sdk.queuedMarks()[0].textContent, "Đang chờ gửi");

  sdk.sendChromeMessage({ type: "lavish:setLanguage", language: "en" });
  assert.equal(sdk.queuedMarks()[0].textContent, "Queued");
});

// The mark is Folio's own UI: showing or hiding it is not a change to the page, so it must not
// start a layout audit, and it follows the question only while something is queued.
test("showing and hiding a queued mark runs no layout audit and stops watching the page afterwards", async () => {
  const { sdk } = bootQuestion();
  await sdk.runAllTimers();
  const audits = () => sdk.posted.filter((message) => message.type === "lavish:layoutDiagnostics").length;
  const before = audits();
  const observersBefore = sdk.resizeObservers.length;

  confirmQueued(sdk, ["question:plan"]);
  const watcher = sdk.resizeObservers.at(-1);
  assert.equal(sdk.resizeObservers.length, observersBefore + 1, "a queued answer starts one resize watch");
  assert.equal(watcher.disconnected, false);
  confirmQueued(sdk, []);
  await sdk.runAllTimers();

  assert.equal(audits(), before);
  assert.equal(watcher.disconnected, true);
});

const englishCard = {
  heading: "Annotate <p>",
  placeholder: "Tell the agent what to change about this element...",
  attach: "Attach image",
  cancel: "Cancel",
  queue: "Queue",
  hint: "Enter to queue · Ctrl+Enter to send · paste or drop an image",
};
const vietnameseCard = {
  heading: "Chú thích <p>",
  placeholder: "Cho agent biết cần đổi gì ở phần tử này...",
  attach: "Đính kèm ảnh",
  cancel: "Huỷ",
  queue: "Xếp hàng",
  hint: "Enter để xếp hàng · Ctrl+Enter để gửi · dán hoặc thả ảnh vào",
};

test("the card stays in its source English until the chrome names a language", () => {
  const sdk = bootSdk();
  sdk.click(appendTo(sdk.body, cell("p", "Decision board")));
  assert.deepEqual(cardCopy(sdk), englishCard);
  sdk.sendChromeMessage({ type: "lavish:setLanguage", language: "en" });
  assert.deepEqual(cardCopy(sdk), englishCard);
});

test("an open card follows every language switch", () => {
  const sdk = bootSdk();
  sdk.click(appendTo(sdk.body, cell("p", "Decision board")));
  sdk.sendChromeMessage({ type: "lavish:setLanguage", language: "vi" });
  assert.deepEqual(cardCopy(sdk), vietnameseCard);
  sdk.sendChromeMessage({ type: "lavish:setLanguage", language: "en" });
  assert.deepEqual(cardCopy(sdk), englishCard);
  sdk.sendChromeMessage({ type: "lavish:setLanguage", language: "vi" });
  assert.deepEqual(cardCopy(sdk), vietnameseCard);
});

test("a language named before the first card applies when the card opens", () => {
  const sdk = bootSdk();
  sdk.sendChromeMessage({ type: "lavish:setLanguage", language: "vi" });
  sdk.click(appendTo(sdk.body, cell("p", "Decision board")));
  assert.deepEqual(cardCopy(sdk), vietnameseCard);
});

test("an attachment's file name is never translated", () => {
  const sdk = bootSdk();
  sdk.sendChromeMessage({ type: "lavish:setLanguage", language: "vi" });
  sdk.click(appendTo(sdk.body, cell("p", "Decision board")));
  const input = sdk.card().querySelector(".lavish-attach-input");
  input.files = [{ name: "Queue", type: "image/png", size: 10, arrayBuffer: () => new Promise(() => {}) }];
  input.listeners.find((listener) => listener.type === "change").handler();
  const name = sdk.card().querySelector(".lavish-attachment-name");
  assert.equal(name.textContent, "Queue");
  assert.equal(name.getAttribute("title"), "Queue");
  sdk.sendChromeMessage({ type: "lavish:setLanguage", language: "en" });
  sdk.sendChromeMessage({ type: "lavish:setLanguage", language: "vi" });
  assert.equal(name.textContent, "Queue");
});

test("closing a card releases the observer that kept it inside the viewport", () => {
  const sdk = bootSdk();
  sdk.click(appendTo(sdk.body, cell("p", "Decision board")));
  const cardObservers = sdk.resizeObservers.slice();
  assert.ok(cardObservers.length > 0);
  sdk.card().querySelector(".lavish-cancel").onclick();
  assert.ok(cardObservers.at(-1).disconnected);
});

// Element text is cut to a fixed length for the snapshot. Cutting by UTF-16 code units can split an
// emoji, leaving a lone surrogate that strict JSON readers of state.json reject.
test("snapshot truncation never splits a surrogate pair", () => {
  const sdk = bootSdk();
  const heading = appendTo(sdk.body, createElement("h1"));
  heading.textContent = `${"x".repeat(79)}\u{1F327}\uFE0F rain`;
  Object.defineProperty(sdk.Element, Symbol.hasInstance, { value: (value) => Boolean(value?.tagName) });

  sdk.sendChromeMessage({ type: "lavish:requestSnapshot", snapshot_request_id: "s-1" });

  const response = sdk.posted.at(-1);
  assert.equal(response.type, "lavish:snapshot");
  assert.equal(response.snapshot.isWellFormed(), true);
  assert.match(response.snapshot, /"x{79}"/);
});
