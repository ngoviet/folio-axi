/* global document, location, window */

const sessionDataElement = document.getElementById("lavish-session");
const sessionData = JSON.parse(sessionDataElement?.textContent || "{}");
const key = String(sessionData.key || "");
const filePath = String(sessionData.file || "");
// Folio: this page was opened by its review link (src/remote-review.js). The address bar keeps the
// link itself, which is the address that can be passed on without taking the review from this tab.
const viaLink = sessionData.viaLink === true;
if (viaLink && location.pathname.endsWith("/review")) {
  window.history.replaceState(null, "", location.pathname.slice(0, -"/review".length) + location.search);
}
// Folio: publishing goes to the owner's own share server instead of ht-ml.app.
const shareSelfHosted = sessionData.shareSelfHosted === true;
const queueStorageKey = "folio-axi:queued:" + key;
const terminalStorageKey = "folio-axi:terminal:" + key;
// Review-chrome state that must survive a browser refresh. Keyed per session so one review's
// triage can never leak into another artifact's.
const warningSelectionStorageKey = "folio-axi:warning-selection:" + key;
// Unsent annotation-card text lives only in the sandboxed iframe, so a full page reload would
// destroy it unless the chrome persists what the SDK reports. Keyed per session like the queue,
// so a draft can never reappear over a different artifact.
const reviewStateStorageKey = "folio-axi:review-state:" + key;
// Drafts Folio could not replay. The text outlives the draft that carried it, so the user can
// still read and copy it after the anchor it was written against is gone for good.
const retiredDraftStorageKey = "folio-axi:retired-drafts:" + key;
// This tab's identity for the server-side copy of its unsent notes (src/review-drafts.js). Kept in
// sessionStorage so a reload of the same tab rewrites its own record instead of adding a second one.
const draftTabStorageKey = "folio-axi:draft-tab:" + key;
// Set only while this tab's last local writes of its queue and card succeeded. A reload trusts its
// local copy over its own server record only then, so a note removed before a failed save does not
// come back; storage that filled up can keep the small tab id while the newest notes reached only
// the server, and then the server copy is merged.
const draftLocalSavedStorageKey = "folio-axi:draft-local-saved:" + key;
// Words typed into a note thread's Reply box and not sent yet, by note id, so a reload of this
// tab opens those boxes again with the words in them.
const threadDraftStorageKey = "folio-axi:thread-drafts:" + key;
const localDraftSavedAtBoot = loadJsonState(draftLocalSavedStorageKey, false) === true;
const localDraftWriteOk = { queue: true, reviewState: true };
// Unsent notes other tabs left on the server. Closing a tab (or an in-app browser discarding it)
// used to lose its queue; a tab opened later now adopts it. An ended page shows them read-only.
const initialDrafts = Array.isArray(sessionData.initialDrafts) ? sessionData.initialDrafts : [];
const DRAFT_SAVE_DEBOUNCE_MS = 400;
// The server keeps at most this many notes per tab record, so a tab never retires a record whose
// notes it could not all hold.
const draftMaxPrompts = Number(sessionData.draftMaxPrompts) || Infinity;
// Browsers cap the bodies of in-flight keepalive requests at 64 KiB in total.
const DRAFT_KEEPALIVE_MAX_BYTES = 60_000;
// Declared before anything can persist the queue: `withdrawGeneratedPrompts` already runs at load.
let draftTabId = "";
/** @type {{ tab: string, seq: number, review_state: boolean }[]} */
let draftAdoptedTabs = [];
/** @type {ReturnType<typeof setTimeout> | undefined} */
let draftSaveTimer;
let draftSaveInFlight = false;
let draftSaveAgain = false;
let draftSaveFailed = false;
// Grows with every write this tab sends. The server keeps the newest per tab and refuses an older
// one, so a hide flush racing an in-flight save can never let the older body win. Floored at the
// clock so a reload of the same tab, which keeps its tab id, continues above its last write.
let draftSeq = 0;
// The {queue, review_state} body the server holds for this tab, as far as this tab knows: its own
// record at boot, then each confirmed write. A save that would send the same body is skipped.
let draftConfirmedState = JSON.stringify({ queue: [], review_state: null });
let draftConfirmedSeq = 0;
/** @type {any[]} */
const retiredDraftNodes = [];
const internalQueueKeyField = "_lavishQueueKey";
const internalQuestionKeyField = "_lavishQuestionKey";
const acceptancePromptField = "_lavishAcceptance";
const promptIdentityField = "prompt_id";
const PROMPT_IDENTITY_MAX = 128;
const PROMPT_IDENTITY_RE = /^[A-Za-z0-9_-]+$/;
const initialChat = Array.isArray(sessionData.initialChat) ? sessionData.initialChat : [];
const initialChatAckIds = Array.isArray(sessionData.initialChatAckIds) ? sessionData.initialChatAckIds : [];
const initialChatRevision = parseChatRevision(sessionData.initialChatRevision) || 0;
const MODE_TOGGLE_HOTKEY_KEY = String(sessionData.modeToggleHotkeyKey || "").toLowerCase();
const attachmentMaxBytes = Number(sessionData.attachmentMaxBytes) || 0;
const attachmentMaxCount = Number(sessionData.attachmentMaxCount) || 4;
// Threaded from the server's single accepted-image list, which also drives the
// file picker's accept attribute, so the two can never disagree. An unwired
// list falls back to the same defaults as the SDK's acceptedImageTypes - an
// empty Set would refuse every image while the card in the same session
// accepts them, the exact divergence the single list exists to prevent.
const CHAT_ATTACHMENT_MIME = new Set(
  (Array.isArray(sessionData.attachmentAcceptedMime) && sessionData.attachmentAcceptedMime.length
    ? sessionData.attachmentAcceptedMime
    : ["image/png", "image/jpeg", "image/webp"]
  ).map(String),
);
// Named in the rejection copy, so the message can never tell the user to use a
// format this build does not accept.
const CHAT_ATTACHMENT_LABELS = (() => {
  const labels = [...CHAT_ATTACHMENT_MIME].map((mime) => mime.replace(/^image\//, "").toUpperCase());
  if (labels.length < 2) return labels.join("");
  return labels.slice(0, -1).join(", ") + (labels.length > 2 ? ", or " : " or ") + labels[labels.length - 1];
})();

// The chrome is the only path from the sandboxed (opaque-origin) artifact iframe to
// the loopback server, so it is the sole place a same-origin confused-deputy can be
// mediated: the frame's postMessage source check proves a message came from the
// artifact frame but NOT that a user gesture (paste/drop/pick) drove it, so hostile
// artifact script could otherwise drive unbounded uploads. Bound both the rate and
// the cumulative bytes per chrome session here; the server keeps a bounded disk
// quota as the durable backstop.
const UPLOAD_RATE_WINDOW_MS = 60_000;
const UPLOAD_RATE_MAX = 30;
const UPLOAD_SESSION_BYTE_QUOTA = 256 * 1024 * 1024; // 256 MiB per chrome session
// The rate and cumulative-byte guards bound uploads over time, but not how many run
// AT ONCE: each accepted message starts fetch() immediately, so a hostile artifact
// could post ~30 large bodies in one tick and hold hundreds of MiB of structured
// clones + server body buffers concurrently before the cumulative quota trips (D8).
// Cap the number in flight; the over-cap ones are refused with a retry hint (like the
// rate guard) and a freed slot admits the next.
const UPLOAD_MAX_IN_FLIGHT = 4;
const uploadTimestamps = [];
let uploadedBytesTotal = 0;
let uploadsInFlight = 0;

function formatByteLimit(bytes) {
  if (bytes >= 1024 * 1024) return Math.round(bytes / (1024 * 1024)) + " MB";
  if (bytes >= 1024) return Math.round(bytes / 1024) + " KB";
  return bytes + " bytes";
}

// Turn the server's atomic-reject detail (C4) into one human line naming the cap
// that was hit, so the user knows what to fix. Nothing was delivered - the queue is
// preserved - so the wording is about correcting, not about a partial send.
function describeAttachmentRejection(rejected, caps) {
  const reasons = new Set(rejected.map((ref) => ref && ref.reason));
  const parts = [];
  if (reasons.has("prompt-bytes-exceeded") && caps && caps.maxPromptBytes) {
    parts.push("images exceed the " + formatByteLimit(caps.maxPromptBytes) + " per-prompt limit");
  }
  if (reasons.has("too-many") && caps && caps.maxPerPrompt) {
    parts.push("more than " + caps.maxPerPrompt + " images on one prompt");
  }
  if (reasons.has("too-many-in-request")) {
    parts.push("too many images queued at once");
  }
  if (reasons.has("malformed")) {
    parts.push("an image attachment was malformed");
  }
  if (reasons.has("not-found")) {
    parts.push("an image is no longer available");
  }
  const detail = parts.length ? parts.join("; ") : "some attachments could not be delivered";
  return "Not sent — " + detail + ". Remove or fix the image, then send again.";
}

function isModeToggleHotkeyEvent(event) {
  if (event.shiftKey || event.altKey) return false;
  return Boolean(event.metaKey || event.ctrlKey) && String(event.key || "").toLowerCase() === MODE_TOGGLE_HOTKEY_KEY;
}

const frame = /** @type {HTMLIFrameElement} */ (document.getElementById("artifact"));
const panelScroll = /** @type {HTMLDivElement} */ (document.getElementById("panelScroll"));
const queuedLog = /** @type {HTMLDivElement} */ (document.getElementById("queuedLog"));
const chatLog = /** @type {HTMLDivElement} */ (document.getElementById("chatLog"));
const chatComposer = /** @type {HTMLDivElement} */ (document.getElementById("chatComposer"));
const chatInput = /** @type {HTMLTextAreaElement} */ (document.getElementById("chatInput"));
const chatAttachments = /** @type {HTMLDivElement} */ (document.getElementById("chatAttachments"));
const chatAttachButton = /** @type {HTMLButtonElement} */ (document.getElementById("chatAttach"));
const chatAttachInput = /** @type {HTMLInputElement} */ (document.getElementById("chatAttachInput"));
const chatAttachmentNotice = /** @type {HTMLSpanElement} */ (document.getElementById("chatAttachmentNotice"));
const panel = /** @type {HTMLElement} */ (document.getElementById("panel"));
const panelHead = /** @type {HTMLDivElement} */ (document.getElementById("panelHead"));
const panelSummary = /** @type {HTMLSpanElement} */ (document.getElementById("panelSummary"));
const panelToggle = /** @type {HTMLButtonElement} */ (document.getElementById("panelToggle"));
const panelScrim = /** @type {HTMLDivElement} */ (document.getElementById("panelScrim"));
const sidebarToggle = /** @type {HTMLButtonElement} */ (document.getElementById("sidebarToggle"));
const sidebarToggleCount = /** @type {HTMLSpanElement} */ (document.getElementById("sidebarToggleCount"));
const sendButton = /** @type {HTMLButtonElement} */ (document.getElementById("send"));
const sendAndEndButton = /** @type {HTMLButtonElement} */ (document.getElementById("sendAndEnd"));
const annotationSwitch = /** @type {HTMLButtonElement} */ (document.getElementById("annotation"));
const moreWrap = /** @type {HTMLDivElement} */ (document.getElementById("moreWrap"));
const moreButton = /** @type {HTMLButtonElement} */ (document.getElementById("moreButton"));
const moreMenu = /** @type {HTMLDivElement} */ (document.getElementById("moreMenu"));
const reloadArtifactButton = /** @type {HTMLButtonElement} */ (document.getElementById("reloadArtifact"));
const copySnapshotButton = /** @type {HTMLButtonElement} */ (document.getElementById("copySnapshot"));
const exportArtifactButton = /** @type {HTMLButtonElement} */ (document.getElementById("exportArtifact"));
const shareArtifactButton = /** @type {HTMLButtonElement} */ (document.getElementById("shareArtifact"));
const shareDialog = /** @type {HTMLDivElement} */ (document.getElementById("shareDialog"));
const shareForm = /** @type {HTMLFormElement} */ (document.getElementById("shareForm"));
const shareCloseButton = /** @type {HTMLButtonElement} */ (document.getElementById("shareClose"));
const shareCancelButton = /** @type {HTMLButtonElement} */ (document.getElementById("shareCancel"));
const sharePublishButton = /** @type {HTMLButtonElement} */ (document.getElementById("sharePublish"));
const sharePasswordInput = /** @type {HTMLInputElement} */ (document.getElementById("sharePassword"));
const shareStatus = /** @type {HTMLDivElement} */ (document.getElementById("shareStatus"));
const shareResult = /** @type {HTMLDivElement} */ (document.getElementById("shareResult"));
const shareUrlInput = /** @type {HTMLInputElement} */ (document.getElementById("shareUrl"));
const shareUpdateKeyInput = /** @type {HTMLInputElement} */ (document.getElementById("shareUpdateKey"));
const shareGenerateInput = /** @type {HTMLInputElement} */ (document.getElementById("shareGenerate"));
const sharePasswordResult = /** @type {HTMLLabelElement} */ (document.getElementById("sharePasswordResult"));
const shareUrlResult = /** @type {HTMLLabelElement} */ (document.getElementById("shareUrlResult"));
const shareUpdateKeyResult = /** @type {HTMLLabelElement} */ (document.getElementById("shareUpdateKeyResult"));
const shareUpdateKeyNote = /** @type {HTMLParagraphElement} */ (document.getElementById("shareUpdateKeyNote"));
const shareSiteIdResult = /** @type {HTMLLabelElement} */ (document.getElementById("shareSiteIdResult"));
const shareSiteIdInput = /** @type {HTMLInputElement} */ (document.getElementById("shareSiteId"));
const sharePasswordOutput = /** @type {HTMLInputElement} */ (document.getElementById("sharePasswordOut"));
const copySharePasswordButton = /** @type {HTMLButtonElement} */ (document.getElementById("copySharePassword"));
const copyShareUrlButton = /** @type {HTMLButtonElement} */ (document.getElementById("copyShareUrl"));
const copyUpdateKeyButton = /** @type {HTMLButtonElement} */ (document.getElementById("copyUpdateKey"));
const copyShareSiteIdButton = /** @type {HTMLButtonElement} */ (document.getElementById("copyShareSiteId"));
const endButton = /** @type {HTMLButtonElement} */ (document.getElementById("end"));
const copyPathButton = /** @type {HTMLButtonElement} */ (document.getElementById("copyPath"));
// Folio: the project chip shows or hides the page-info strip; this browser remembers the choice.
const projectLabel = /** @type {HTMLButtonElement | null} */ (document.getElementById("projectLabel"));
const pageSavedAt = /** @type {HTMLTimeElement | null} */ (document.getElementById("pageSavedAt"));
const PAGE_INFO_STORAGE_KEY = "folio-axi:page-info";
const copyHint = /** @type {HTMLSpanElement} */ (document.getElementById("copyHint"));
const copyHintText = /** @type {HTMLSpanElement} */ (document.getElementById("copyHintText"));
const presenceBanner = /** @type {HTMLDivElement} */ (document.getElementById("presenceBanner"));
const presenceText = /** @type {HTMLSpanElement} */ (document.getElementById("presenceText"));
const copyAnswersButton = /** @type {HTMLButtonElement} */ (document.getElementById("copyAnswers"));
const endedNote = /** @type {HTMLParagraphElement} */ (document.getElementById("endedNote"));
const endedCopyAnswers = /** @type {HTMLButtonElement} */ (document.getElementById("endedCopyAnswers"));
const endedReply = /** @type {HTMLDivElement} */ (document.getElementById("endedReply"));
const endedReplyBody = /** @type {HTMLDivElement} */ (document.getElementById("endedReplyBody"));
const handoffBanner = /** @type {HTMLDivElement} */ (document.getElementById("handoffBanner"));
const draftSaveBanner = /** @type {HTMLDivElement} */ (document.getElementById("draftSaveBanner"));
const handoffTakeoverButton = /** @type {HTMLButtonElement} */ (document.getElementById("handoffTakeover"));
const outdatedBanner = /** @type {HTMLDivElement} */ (document.getElementById("outdatedBanner"));
const outdatedText = /** @type {HTMLSpanElement} */ (document.getElementById("outdatedText"));
const outdatedReloadButton = /** @type {HTMLButtonElement} */ (document.getElementById("outdatedReload"));
const outdatedDismissButton = /** @type {HTMLButtonElement} */ (document.getElementById("outdatedDismiss"));
const endedOverlay = /** @type {HTMLDivElement} */ (document.getElementById("endedOverlay"));
const layoutGateOverlay = /** @type {HTMLDivElement} */ (document.getElementById("layoutGateOverlay"));
const layoutGateTitle = /** @type {HTMLDivElement} */ (document.getElementById("layoutGateTitle"));
const layoutGateCopy = /** @type {HTMLParagraphElement} */ (document.getElementById("layoutGateCopy"));
const layoutGateAction = /** @type {HTMLButtonElement} */ (document.getElementById("layoutGateAction"));
const layoutGateBypass = /** @type {HTMLButtonElement} */ (document.getElementById("layoutGateBypass"));
const layoutGateEscape = /** @type {any} */ (window).__lavishLayoutGateEscape;
const artifactSilentNotice = /** @type {HTMLDivElement} */ (document.getElementById("artifactSilentNotice"));
const artifactSilentCopy = /** @type {HTMLParagraphElement} */ (document.getElementById("artifactSilentCopy"));
const artifactSilentUrl = /** @type {HTMLElement} */ (document.getElementById("artifactSilentUrl"));
const artifactSilentCopyLink = /** @type {HTMLButtonElement} */ (document.getElementById("artifactSilentCopyLink"));
const artifactSilentDismiss = /** @type {HTMLButtonElement} */ (document.getElementById("artifactSilentDismiss"));
const warningsWrap = /** @type {HTMLDivElement} */ (document.getElementById("warningsWrap"));
const warningsButton = /** @type {HTMLButtonElement} */ (document.getElementById("warningsButton"));
const warningsCount = /** @type {HTMLSpanElement} */ (document.getElementById("warningsCount"));
const warningsDrawer = /** @type {HTMLDivElement} */ (document.getElementById("warningsDrawer"));
const warningsSummary = /** @type {HTMLParagraphElement} */ (document.getElementById("warningsSummary"));
const warningsSelectAll = /** @type {HTMLInputElement} */ (document.getElementById("warningsSelectAll"));
const warningsSelected = /** @type {HTMLSpanElement} */ (document.getElementById("warningsSelected"));
const warningsList = /** @type {HTMLDivElement} */ (document.getElementById("warningsList"));
const warningsQueueButton = /** @type {HTMLButtonElement} */ (document.getElementById("warningsQueueButton"));
const revisionsWrap = /** @type {HTMLDivElement} */ (document.getElementById("revisionsWrap"));
const revisionsButton = /** @type {HTMLButtonElement} */ (document.getElementById("revisionsButton"));
const revisionsCount = /** @type {HTMLSpanElement} */ (document.getElementById("revisionsCount"));
const revisionsDrawer = /** @type {HTMLDivElement} */ (document.getElementById("revisionsDrawer"));
const revisionsSummary = /** @type {HTMLParagraphElement} */ (document.getElementById("revisionsSummary"));
const revisionsList = /** @type {HTMLDivElement} */ (document.getElementById("revisionsList"));
const sendHint = /** @type {HTMLDivElement} */ (document.getElementById("sendHint"));
const queuedHint = /** @type {HTMLDivElement} */ (document.getElementById("queuedHint"));
const whiteboardOverlay = /** @type {HTMLDivElement} */ (document.getElementById("whiteboardOverlay"));
const whiteboardFrame = /** @type {HTMLIFrameElement} */ (document.getElementById("whiteboardFrame"));
const whiteboardCloseButton = /** @type {HTMLButtonElement} */ (document.getElementById("whiteboardClose"));
const whiteboardError = /** @type {HTMLDivElement} */ (document.getElementById("whiteboardError"));
const artifactSrc = frame.dataset.artifactSrc || frame.getAttribute?.("data-artifact-src") || frame.src || "";

const queued = loadQueuedPrompts();
let annotation = true;
// Page defaults follow artifact loads until the reviewer explicitly chooses a mode.
let annotationOverridden = false;
let annotationDefaultReceived = false;
let ended = false;
// Folio: an ended page stays readable. The ended card covers the review by default; its toggle
// tucks it away so the artifact and the conversation can be scrolled and read, and brings it back.
// Declared here because updateSendState reads it before the toggle below is wired.
let endedReading = false;
// A control on the page was used while reading an ended page: the card is back saying that
// nothing was queued (`showEndedDropNotice`), until the reviewer goes back to reading.
let endedDropNotice = false;
let agentPresence = "waiting";
// The phone dock and the collapsed desktop toggle summarize trouble the open panel would show,
// because a tucked-away panel hides its own warnings. The summary reads state declared further
// down this file, so it stays quiet until boot reaches it.
let dockSummaryReady = false;
let lastDockAlertKey = "";
let handoffSupersededVisible = false;
let chromeOutdatedVisible = false;
// Folio: the agent session that owns this page has ended (Claude Code's SessionEnd hook said so).
// It is only what the server reports; a poll that is still attached outranks it.
let ownerClosed = Boolean(sessionData.initialOwnerClosed);
const layoutGateEnabled = sessionData.layoutGateEnabled !== false;
const configuredLayoutGateMaxHoldMs = Number(sessionData.layoutGateMaxHoldMs);
const layoutGateMaxHoldMs =
  Number.isFinite(configuredLayoutGateMaxHoldMs) && configuredLayoutGateMaxHoldMs > 0
    ? Math.min(configuredLayoutGateMaxHoldMs, 60_000)
    : 12_000;
let chromeOutdatedReason = "";
let chromeOutdatedGeneration = 0;
let outdatedReloadInFlight = false;
// The live-event socket reconnects forever on a 5s cap. Silence there is indistinguishable from a
// healthy idle stream, so a page whose server has gone away keeps rendering its last state and
// tells the user nothing until they reload into a connection error. Past this many consecutive
// failures the banner says so, with the health-probed reload the banner already offers.
const LIVE_EVENT_UNREACHABLE_FAILURES = 5;
let liveEventFailures = 0;
// Only a banner this path raised may be hidden by this path: a `chrome-outdated` event means the
// server was replaced, which a reconnect does not disprove.
let unreachableBannerOwned = false;
let unreachableDismissed = false;
/** @type {{ selector: string, revision: number } | null} */
let unrestorableDraftMiss = null;
let retiredDrafts = loadRetiredDrafts();
let layoutGateVisible = false;
let layoutGateManuallyBypassed = !layoutGateEnabled;
let layoutGateFailureActive = false;
// A failure only the user can retire. The artifact-load card clears itself once a load succeeds;
// the server-replacement card must not, because the page is still running the pre-upgrade client
// against the replacement server and nothing else would tell the user that.
let layoutGateFailureSticky = false;
let layoutGateCycle = 0;
/** @type {ReturnType<typeof setTimeout> | undefined} */
let layoutGateTimer;
// The warning inbox is server-owned review state. The chrome renders it and posts triage
// actions; it never decides on its own that a warning went away.
let layoutWarnings = Array.isArray(sessionData.initialLayoutWarnings) ? sessionData.initialLayoutWarnings : [];
const selectedWarningIds = new Set(loadJsonState(warningSelectionStorageKey, []));
let warningsDrawerOpen = false;
/** @typedef {{ done: Promise<boolean>, finish: (succeeded: boolean) => void }} FeedbackPreparation */
/** @typedef {{ prompts: any[], inFlight: boolean, order: number }} TerminalSubmission */
/** @type {Map<string, { action: "copy" | "submit", prompts?: any[], chatAtRequest?: any[], endAfter?: boolean, terminal?: TerminalSubmission | null, acknowledgement?: object, order?: number, timeout?: ReturnType<typeof setTimeout> }>} */
const snapshotRequests = new Map();
let nextSnapshotRequestId = 0;
let nextSendOperationOrder = 0;
let workingBubble = null;
let displayedChat = initialChat.slice();
let chatRevision = initialChatRevision;
// Note threads (docs/reference.md, Note threads): every displayed note the agent can answer by its
// id, with the transcript entries that answer it, in order. Rebuilt whenever the log is.
/** @type {Map<string, { el: HTMLElement, entry: any, thread: any[] }>} */
let noteBubbles = new Map();
// Open Reply boxes and their unsent words, by note id. A box closed with Escape keeps its words.
const threadDrafts = loadThreadDrafts();
const openThreadEditors = new Set(threadDrafts.keys());
// Notes whose bubble showed a queued answer at the last render, so render() rebuilds only those.
let threadQueuedNotes = new Set();
// The queue markup render() last drew; null until the first render, which always scrolls.
/** @type {string | null} */
let renderedQueuedHtml = null;
// Settlement is by per-submission identity, not displayed content: two tabs can queue notes
// whose chat projection is identical (same selected text under one container, different range
// boundaries) without settling each other, and a reload after a lost POST response still
// recognizes an already-accepted note.
let submitQueuedPromise = null;
const pendingSubmissions = [];
/** @type {{ prompts?: any[] } | null} */
let activeSubmission = null;
const deliveredPrompts = new WeakSet();
const pendingAcknowledgements = new Set();
/** @type {Set<FeedbackPreparation>} */
const feedbackPreparations = new Set();
/** @type {TerminalSubmission | null} */
let terminalSubmission =
  !viaLink && loadJsonState(terminalStorageKey, false) === true
    ? { prompts: queued.slice(), inFlight: false, order: ++nextSendOperationOrder }
    : null;
// Folio: a reservation that holds only the chrome's own ending sentence (an empty Send & End that
// was in flight when the page reloaded) is not restored. It would leave Send & End as the only
// control and that sentence as the only thing to send; the reviewer wrote none of it, so the
// review simply comes back open.
if (withdrawGeneratedPrompts()) {
  terminalSubmission = null;
  persistTerminalReservation(false);
}
/** @type {ReturnType<typeof setTimeout> | undefined} */
let sendAcknowledgementTimer;
let lastScroll = { x: 0, y: 0 };
// The queued note open for editing in the panel, by prompt identity, and its unsaved words.
let editingPromptId = "";
let editingDraft = "";
let editFocusPending = false;
// The selector list last told to the artifact, so a render that changes nothing stays quiet.
let postedQueuedAnchors = "[]";
let postedQueuedQuestions = "[]";
// In-iframe review context (an open annotation card's unsent text, Folio-owned question
// answers, which identified <details> are open). The sandbox means the chrome cannot read it back
// after a reload, so the SDK reports it as it changes and the chrome replays it once the new
// document is up. It is persisted per session so a full page reload replays it too.
let lastReviewState = loadJsonState(reviewStateStorageKey, null);
if (lastReviewState && typeof lastReviewState !== "object") lastReviewState = null;
const ARTIFACT_SILENCE_PROBE_MS = 8000;
const ARTIFACT_LOAD_BEGIN_RETRY_DELAYS_MS = [100, 300];
// Backoff for retrying a whole begin-load attempt after its in-call retries ran out. The
// in-call retries span 400ms, which only covers a slow response - not the multi-second window
// where the server is being replaced (a version-driven restart, or another `folio-axi <file>`
// invocation restarting the shared server). Without these the chrome abandons the artifact for
// good: the frame is never navigated, `artifact_revision` never advances, and the page sits on
// the layout gate and then on an empty frame with nothing to click.
const ARTIFACT_LOAD_RECOVERY_DELAYS_MS = [1000, 3000, 8000, 20000];
// How long a chrome told to reload after a server restart keeps probing /health before giving
// up, and how long it waits for an outage to appear at all before treating a healthy answer as
// "the server never went away".
const CHROME_RESTART_SETTLE_MS = 5000;
const CHROME_RESTART_WAIT_MS = 60000;
// Probe fast while the replacement is expected to bind, then back off: a server that never comes
// back would otherwise spend the whole wait filling the network log with refused connections.
const CHROME_RESTART_PROBE_MS = 100;
const CHROME_RESTART_SLOW_PROBE_MS = 500;
// A probe must always settle, so the control that is waiting on it always comes back.
const HEALTH_PROBE_TIMEOUT_MS = 4000;
// A send starts before the artifact snapshot arrives and ends only when /prompts acknowledges the
// batch. Bound that whole wait so a missing SDK response or a browser/network stall can never look
// like a dead button while the user's queue remains safely stored in this tab.
const SEND_ACKNOWLEDGEMENT_WARNING_MS = 10_000;
const TERMINAL_PREPARATION_TIMEOUT_MS = 5000;
// A DOM snapshot adds useful context, but the reviewer's own words are the payload.
// If the artifact frame navigated away from the injected SDK (or otherwise stopped
// answering), deliver those words without a snapshot instead of waiting forever.
const SNAPSHOT_REQUEST_TIMEOUT_MS = 5000;
const SEND_STALLED_COPY =
  "Still trying to send. Your feedback is saved in this tab. Keep this tab open while Folio catches up, and check that the server is running.";
const SEND_FAILED_COPY =
  "Could not send. Your feedback is still queued in this tab. Check that Folio is running, then click Send to Agent to retry.";
const TERMINAL_SEND_FAILED_COPY =
  "Could not send. Your terminal feedback is still queued in this tab. Check that Folio is running, then click Send & End to retry the same batch.";
const EMPTY_END_FAILED_COPY = "Could not end the review. Nothing was sent. Click Send & End to try again.";
const EMPTY_END_UNANSWERED_COPY =
  "Could not end the review. Check that Folio is running, then click Send & End to try again.";
const HEALTH_NO_ANSWER_TITLE = "Folio did not answer.";
const HEALTH_NO_ANSWER_COPY =
  "Folio did not answer the check, so this page cannot tell whether it is running. Try again in a moment.";
let artifactLoadToken = "";
let artifactLoadRevision = Number(sessionData.initialArtifactRevision) || 0;
let artifactLoadRequestSequence = Number(sessionData.initialArtifactLoadSequence) || 0;
let chromeLoadToken = String(sessionData.chromeLoadToken || "");
artifactLoadToken = String(sessionData.initialArtifactLoadToken || "");
let artifactSpokeToken = "";
// Whether the frame's load event has fired for the document now in it, and whether that document
// signalled reveal-ready before it. The load handler replays the reviewer's scroll, disclosures
// and draft, so a reload with something to replay is revealed from there.
let artifactFrameLoaded = false;
let revealHeldForReplay = false;
let artifactMessageSequence = 0;
let layoutDiagnosticSequence = 0;
let artifactLoadRecoveryAttempt = 0;
/** @type {ReturnType<typeof setTimeout> | undefined} */
let artifactLoadRecoveryTimer;
/** @type {ReturnType<typeof setTimeout> | undefined} */
let artifactSilenceTimer;
/** @type {ReturnType<typeof setTimeout> | undefined} */
let copyHintTimer;
/** @type {ReturnType<typeof setTimeout> | undefined} */
let sendHintTimer;
let sendHintPersistent = false;
// True while the phone conversation sheet is raised over the artifact. Owned by applySheetState;
// declared here because updateSendState reads it before the sheet controller is initialised.
let sheetCoversArtifact = false;
/** @type {{ kind: "preparation" | "submission" | "terminal", operation: Record<string, any>, preparationType?: string } | null} */
let sendFailureOwner = null;
let sendAcknowledgementWarningVisible = false;

function artifactFrameSrcForLoad(load) {
  const separator = artifactSrc.includes("?") ? "&" : "?";
  return (
    artifactSrc +
    separator +
    "artifact_revision=" +
    encodeURIComponent(load.revision) +
    "&artifact_load_token=" +
    encodeURIComponent(load.token)
  );
}

// Assigning `src` to an iframe that already holds a document adds a session-history entry to the
// tab, so every live reload cost the reviewer one more Back press and grew `history.length` until
// Chromium refused `window.close()` (upstream #426). After the first load, replace the frame's
// location instead; the `src` attribute keeps the first load's URL.
function navigateArtifactFrame(url) {
  artifactFrameLoaded = false;
  revealHeldForReplay = false;
  // The document being left takes its card with it; a card that comes back is reported as `card`.
  if (lastReviewState) lastReviewState.held = false;
  // `src` stays at the first load's URL, so the URL actually loaded is kept here (tests, debugging).
  frame.dataset.loadedUrl = url;
  if (frame.src && frame.contentWindow) {
    frame.contentWindow.location.replace(url);
    return;
  }
  frame.src = url;
}

function escapeHtml(value) {
  return String(value).replace(
    /[&<>"']/g,
    (char) =>
      ({
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&#39;",
      })[char],
  );
}

function loadJsonState(storageKey, fallback) {
  try {
    const raw = sessionStorage.getItem(storageKey);
    return raw === null ? fallback : JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function saveJsonState(storageKey, value) {
  try {
    sessionStorage.setItem(storageKey, JSON.stringify(value));
    return true;
  } catch {
    // The in-memory state still works if browser storage is unavailable.
    return false;
  }
}

// A queued prompt is authored by the untrusted artifact iframe, so its attachment
// refs are validated at the single boundary every prompt crosses before it is
// persisted or rendered. Anything that is not a well-formed `{id}` object is
// dropped: the queue is written to sessionStorage BEFORE it renders, so one bad
// entry would throw out of render(), stay on disk, and throw again on every
// reload - wedging the tab permanently instead of failing once. The card's own
// flow only ever produces `{id, name}`, so a malformed entry is fabricated and
// there is no user image to preserve. The server re-validates independently.
// Each surviving ref is PROJECTED onto a fresh primitives-only object rather than
// kept by reference: postMessage delivers a structured clone, which faithfully
// preserves BigInt values and cycles that `JSON.stringify` then refuses. Passing
// the artifact's own object through would carry that junk into sessionStorage and
// the POST body, where the throw makes the queue unsendable - the same wedge as a
// poisoned entry, just one step later.
function sanitizeAttachmentRefs(value) {
  if (!Array.isArray(value)) return [];
  const refs = [];
  for (const ref of value) {
    if (!ref || typeof ref !== "object" || Array.isArray(ref)) continue;
    if (typeof ref.id !== "string" || !ref.id) continue;
    const projected = { id: ref.id };
    if (typeof ref.name === "string" && ref.name) projected.name = ref.name;
    refs.push(projected);
  }
  return refs;
}

function isPromptIdentity(value) {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= PROMPT_IDENTITY_MAX &&
    PROMPT_IDENTITY_RE.test(value)
  );
}

function promptIdentity(value) {
  return isPromptIdentity(value?.[promptIdentityField]) ? value[promptIdentityField] : "";
}

const chatAckIds = new Set();
function rememberChatAckIds(ids) {
  if (!Array.isArray(ids)) return;
  for (const value of ids) {
    if (isPromptIdentity(value)) chatAckIds.add(value);
  }
}
rememberChatAckIds(initialChatAckIds);

function createPromptIdentity() {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") return crypto.randomUUID();
  return "p" + Date.now().toString(36) + Math.random().toString(36).slice(2, 12);
}

function assignPromptIdentity(prompt, keepExisting) {
  if (keepExisting && promptIdentity(prompt)) return prompt;
  prompt[promptIdentityField] = createPromptIdentity();
  return prompt;
}

function adoptQueuedPrompt(rawPrompt, keepIdentity) {
  const prompt = sanitizeQueuedPrompt(rawPrompt);
  if (!prompt) return null;
  if (!keepIdentity) {
    delete prompt[promptIdentityField];
    delete prompt[acceptancePromptField];
  }
  assignPromptIdentity(prompt, true);
  return prompt;
}

function sanitizeQueuedPrompt(prompt) {
  if (!prompt || typeof prompt !== "object") return null;
  if (!("attachments" in prompt)) return prompt;
  const clean = { ...prompt };
  const refs = sanitizeAttachmentRefs(clean.attachments);
  if (refs.length) clean.attachments = refs;
  else delete clean.attachments;
  return clean;
}

function loadQueuedPrompts() {
  try {
    const parsed = JSON.parse(sessionStorage.getItem(queueStorageKey) || "[]");
    // Also sanitize on restore: a tab poisoned before this guard existed still has
    // the bad prompt on disk and would otherwise stay wedged after an upgrade.
    // Keep a stored identity so a reload can settle an already-accepted note; mint
    // one only when the restored prompt predates identity.
    return Array.isArray(parsed) ? parsed.map((item) => adoptQueuedPrompt(item, true)).filter(Boolean) : [];
  } catch {
    return [];
  }
}

function persistQueuedPrompts() {
  persistQueuedPromptsLocally();
  // The tab's sessionStorage dies with the tab; the server copy is what a reopened link restores.
  saveDraftsNow();
}

function persistQueuedPromptsLocally() {
  try {
    if (queued.length) {
      sessionStorage.setItem(queueStorageKey, JSON.stringify(queued));
    } else {
      sessionStorage.removeItem(queueStorageKey);
    }
    noteLocalDraftWrite("queue", true);
  } catch {
    // The in-memory queue still works if browser storage is unavailable.
    noteLocalDraftWrite("queue", false);
  }
}

function noteLocalDraftWrite(part, ok) {
  localDraftWriteOk[part] = ok;
  try {
    if (localDraftWriteOk.queue && localDraftWriteOk.reviewState) {
      sessionStorage.setItem(draftLocalSavedStorageKey, "true");
    } else sessionStorage.removeItem(draftLocalSavedStorageKey);
  } catch {
    // Without the marker a reload merges its own server record, which is the safe direction.
  }
}

// Only a reload is the same tab. A duplicated tab inherits a copy of sessionStorage, so any other
// load mints its own id and adopts the stored one's record like any other tab's.
function loadDraftTabId() {
  try {
    const stored = sessionStorage.getItem(draftTabStorageKey);
    if (isPromptIdentity(stored) && pageLoadIsReload()) return stored;
  } catch {
    // Fall through to a fresh id; this tab then simply writes a new record.
  }
  const id = createPromptIdentity().replace(/[^A-Za-z0-9_-]/g, "");
  try {
    sessionStorage.setItem(draftTabStorageKey, id);
  } catch {
    // Without storage a reload mints another id; the server bounds the records it keeps.
  }
  return id;
}

function pageLoadIsReload() {
  try {
    const entry = /** @type {PerformanceNavigationTiming | undefined} */ (
      performance.getEntriesByType("navigation")[0]
    );
    return entry?.type === "reload";
  } catch {
    return false;
  }
}

// Folio: an ended page keeps showing what it holds, for Copy my answers, and never writes it back.
function draftsReadOnly() {
  return ended || Boolean(sessionData.initialEnded);
}

function hasCardText(state) {
  return Boolean(state?.card && String(state.card.text || "").trim());
}

// What the reviewer wrote in an open card. Question `fields` list every control, answered or not,
// and `details` is layout: both stay in this tab's sessionStorage and never reach the server.
function draftReviewState() {
  return hasCardText(lastReviewState) ? { card: lastReviewState.card } : null;
}

// The chrome's own ending sentence for an empty Send & End is not the reviewer's: never a draft.
function draftStateBody() {
  const queue = queued.filter((prompt) => !prompt[acceptancePromptField]);
  return JSON.stringify({ queue, review_state: draftReviewState() });
}

function sendDraftWrite() {
  const state = draftStateBody();
  const adopted = draftAdoptedTabs.slice();
  draftSeq = Math.max(draftSeq + 1, Date.now());
  const seq = draftSeq;
  const body = JSON.stringify({ tab: draftTabId, seq, ...JSON.parse(state), ...(adopted.length ? { adopted } : {}) });
  return fetch("/api/" + key + "/drafts", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body,
    // A save started just before the tab closes must still land. Keepalive bodies share a small
    // browser quota, counted in bytes, so an unusually large queue goes as an ordinary request.
    keepalive: new TextEncoder().encode(body).length < DRAFT_KEEPALIVE_MAX_BYTES,
  }).then(
    async (response) => {
      if (seq < draftConfirmedSeq) return;
      // The page ended meanwhile: what this tab holds stays readable here; nothing more is saved.
      if (response?.status === 409) {
        markSessionEnded();
        return;
      }
      showDraftSaveFailed(!response?.ok);
      if (!response?.ok) return;
      let data = null;
      try {
        data = await response.json();
      } catch {
        // An answer without a body is a save, as before.
      }
      // Not newer than what the server holds (the clock went back across a reload): nothing was
      // stored. Continue above the stored seq and send again once this save settles.
      if (data?.status === "stale") {
        if (Number(data.seq) > draftSeq) {
          draftSeq = Number(data.seq);
          draftSaveAgain = true;
        }
        return;
      }
      draftConfirmedSeq = seq;
      draftConfirmedState = state;
      draftAdoptedTabs = draftAdoptedTabs.filter((entry) => !adopted.includes(entry));
    },
    (error) => {
      if (seq >= draftConfirmedSeq) showDraftSaveFailed(true);
      throw error;
    },
  );
}

// A save that did not land leaves the newest notes only in this tab's sessionStorage, which closing
// the tab loses. Say so until a later save is confirmed; the next change or a reconnect retries.
function showDraftSaveFailed(failed) {
  draftSaveFailed = Boolean(failed) && !ended;
  if (draftSaveBanner) draftSaveBanner.hidden = !draftSaveFailed;
  renderSheetSummary();
}

// Mirror this tab's unsent notes to the server. Saves never overlap: a change made while one is in
// flight is sent once it settles, so the server never ends on an older queue than the tab's.
async function saveDraftsNow() {
  if (!draftTabId || draftsReadOnly()) return;
  clearTimeout(draftSaveTimer);
  draftSaveTimer = undefined;
  if (draftSaveInFlight) {
    draftSaveAgain = true;
    return;
  }
  // The server already holds this body (a disclosure toggle, a reload of a tab it has in full).
  if (!draftAdoptedTabs.length && draftStateBody() === draftConfirmedState) {
    if (draftSaveFailed) showDraftSaveFailed(false);
    return;
  }
  draftSaveInFlight = true;
  try {
    await sendDraftWrite();
  } catch {
    // The tab's own sessionStorage copy still holds the notes; the next change retries.
  } finally {
    draftSaveInFlight = false;
    if (draftSaveAgain) {
      draftSaveAgain = false;
      saveDraftsNow();
    }
  }
}

function scheduleDraftSave() {
  if (!draftTabId || draftsReadOnly()) return;
  clearTimeout(draftSaveTimer);
  draftSaveTimer = setTimeout(() => {
    draftSaveTimer = undefined;
    saveDraftsNow();
  }, DRAFT_SAVE_DEBOUNCE_MS);
}

// The page is being hidden or discarded (tab closed, app switched, in-app browser dismissed). Send
// what the server does not have yet as a keepalive request, which outlives the page. It may overlap
// a save still in flight; its higher sequence is what keeps it from being undone.
function flushDraftsOnHide() {
  if (!draftTabId || draftsReadOnly()) return;
  if (!draftSaveInFlight) {
    saveDraftsNow();
    return;
  }
  clearTimeout(draftSaveTimer);
  draftSaveTimer = undefined;
  sendDraftWrite().catch(() => {});
}

// Take over the unsent notes earlier tabs left on the server, so reopening a review link brings
// them back. Notes keep their identity: one that another live tab also holds and sends is settled
// here by the same transcript acknowledgement, never sent twice. A note this tab already holds, by
// identity or by the artifact's replace-key, keeps this tab's version. This tab's own record (a
// reload) is merged first and never named, since this tab's next write replaces it. An ended page
// only shows what was saved: nothing is retired and no card is replayed.
function adoptStoredDrafts() {
  const readOnly = draftsReadOnly();
  const present = new Set(queued.map(promptIdentity).filter(Boolean));
  const queueKeys = new Set(queued.map(promptQueueKey).filter(Boolean));
  const records = [
    ...initialDrafts.filter((record) => String(record?.tab || "") === draftTabId),
    ...initialDrafts.filter((record) => String(record?.tab || "") !== draftTabId),
  ];
  let adopted = 0;
  for (const record of records) {
    const tab = String(record?.tab || "");
    if (!isPromptIdentity(tab)) continue;
    const own = tab === draftTabId;
    if (own)
      draftConfirmedState = JSON.stringify({ queue: record.queue || [], review_state: record.review_state || null });
    // A reload whose last local writes succeeded trusts its own copy: what it removed stays removed.
    // A Send & End batch the reviewer already committed takes nothing in, now or on a later reload.
    if ((own && localDraftSavedAtBoot) || (terminalSubmission && !readOnly)) continue;
    /** @type {any[]} */
    const take = [];
    for (const raw of Array.isArray(record.queue) ? record.queue : []) {
      const prompt = adoptQueuedPrompt(raw, true);
      const id = promptIdentity(prompt);
      if (!prompt || !id || prompt[acceptancePromptField] || present.has(id) || chatAckIds.has(id)) continue;
      const queueKey = promptQueueKey(prompt);
      if (queueKey && (queueKeys.has(queueKey) || take.some((other) => promptQueueKey(other) === queueKey))) continue;
      take.push(prompt);
    }
    // Whole records only: one whose notes do not all fit stays untouched on the server for a later
    // tab, so a note removed here can never come back from a partly copied record.
    if (!readOnly && queued.length + take.length > draftMaxPrompts) continue;
    for (const prompt of take) {
      if (promptQueueKey(prompt)) queueKeys.add(promptQueueKey(prompt));
      present.add(promptIdentity(prompt));
      queued.push(prompt);
      adopted += 1;
    }
    if (readOnly) continue;
    // A record's card text is taken only while this tab has no open card of its own (question
    // fields do not count). Card text it could not take stays on the server for a later tab.
    let tookReviewState = true;
    if (hasCardText(record.review_state)) {
      if (!hasCardText(lastReviewState)) {
        lastReviewState = { ...lastReviewState, card: record.review_state.card };
        noteLocalDraftWrite("reviewState", saveJsonState(reviewStateStorageKey, lastReviewState));
      } else {
        tookReviewState = JSON.stringify(draftReviewState()) === JSON.stringify(record.review_state);
      }
    }
    if (!own) draftAdoptedTabs.push({ tab, seq: Number(record.seq) || 0, review_state: tookReviewState });
  }
  if (adopted) persistQueuedPromptsLocally();
  return adopted;
}

function persistTerminalReservation(reserved) {
  try {
    if (reserved) sessionStorage.setItem(terminalStorageKey, "true");
    else sessionStorage.removeItem(terminalStorageKey);
  } catch {
    // Session storage can be unavailable; the in-memory reservation still protects this page.
  }
}

const REMOVE_ICON_SVG =
  '<svg width="10" height="10" viewBox="0 0 10 10" fill="none" aria-hidden="true" focusable="false"><path d="M1 1L9 9M9 1L1 9" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>';
const EDIT_ICON_SVG =
  '<svg width="10" height="10" viewBox="0 0 10 10" fill="none" aria-hidden="true" focusable="false"><path d="M6.5 1.5L8.5 3.5L3.5 8.5H1.5V6.5L6.5 1.5Z" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/></svg>';
const ANCHOR_EXCERPT_MAX = 120;
const ANCHOR_SELECTOR_MAX = 512;
const ANCHOR_LABEL_MAX = 40;

function boundAnchorText(value, max) {
  const text = String(value || "")
    .replace(/\s+/g, " ")
    .trim();
  if (text.length <= max) return text;
  return text.slice(0, max - 1) + "\u2026";
}

// What a queued note is attached to, in the annotation card's own words. This is the same rule
// as the server's `chatEntryForPrompt` (src/chat-messages.js), which derives the anchor for the
// note once it is sent: a queued prompt has not reached the server yet and this file cannot
// import modules, so the rule is duplicated here and test/chrome-client-queue.test.js pins the
// two against the same fixtures. A bubble must not change its anchor when it settles.
function promptAnchor(prompt) {
  const tag = String(prompt?.tag || "");
  if (tag === "message") return null;
  const target = prompt?.target && typeof prompt.target === "object" ? prompt.target : null;
  const selector = boundAnchorText(prompt?.selector, ANCHOR_SELECTOR_MAX);
  const withSelector = (anchor) => (selector ? { ...anchor, selector } : anchor);
  // An answer inside a note's thread quotes that note in `text`.
  if (tag === "reply") {
    return withSelector({ kind: "reply", label: "reply", excerpt: boundAnchorText(prompt.text, ANCHOR_EXCERPT_MAX) });
  }
  if (tag === "whiteboard") {
    const index = Number(target?.diagramIndex);
    const excerpt = Number.isInteger(index) && index >= 0 ? "Diagram " + (index + 1) : prompt.text;
    return { kind: "whiteboard", label: "whiteboard", excerpt: boundAnchorText(excerpt, ANCHOR_EXCERPT_MAX) };
  }
  if (tag === "layout-warnings") {
    const count = Array.isArray(target?.warnings) ? target.warnings.length : 0;
    const excerpt = count > 0 ? count + (count === 1 ? " issue" : " issues") : prompt.text;
    return { kind: "layout", label: "layout", excerpt: boundAnchorText(excerpt, ANCHOR_EXCERPT_MAX) };
  }
  const type = String(target?.type || "");
  if (type === "text-range") {
    return withSelector({
      kind: "text",
      label: "text",
      excerpt: boundAnchorText(target.text || prompt.text, ANCHOR_EXCERPT_MAX),
    });
  }
  if (type === "table-cell") {
    const semantic = [target.rowLabel, target.columnLabel]
      .map((value) => String(value || "").trim())
      .filter(Boolean)
      .join(" \u2192 ");
    if (semantic)
      return withSelector({ kind: "cell", label: "cell", excerpt: boundAnchorText(semantic, ANCHOR_EXCERPT_MAX) });
  }
  if (type === "mermaid-node") {
    return withSelector({
      kind: "node",
      label: "node",
      excerpt: boundAnchorText(target.label || prompt.text, ANCHOR_EXCERPT_MAX),
    });
  }
  const elementTag = tag.trim();
  if (!elementTag) return null;
  return withSelector({
    kind: "element",
    label: boundAnchorText("<" + elementTag + ">", ANCHOR_LABEL_MAX),
    excerpt: boundAnchorText(prompt.text, ANCHOR_EXCERPT_MAX),
  });
}

// The anchor line: a mono chip naming the kind (`<h2>`, `text`, `cell`, ...) and a quoted
// excerpt, with the full excerpt and selector on hover.
function anchorHtml(anchor) {
  if (!anchor || typeof anchor !== "object") return "";
  const excerpt = String(anchor.excerpt || "");
  const title = [excerpt, anchor.selector].filter(Boolean).join("\n");
  return (
    '<div class="anchor" title="' +
    escapeHtml(title) +
    '"><span class="anchor-kind">' +
    escapeHtml(anchor.label || "") +
    "</span>" +
    (excerpt
      ? '<span class="anchor-excerpt' +
        (anchor.kind === "text" ? " text" : "") +
        '">\u201C' +
        escapeHtml(excerpt) +
        "\u201D</span>"
      : "") +
    "</div>"
  );
}

// What a note with images and no words says for itself. A queued prompt keeps its words in
// `prompt` (`text` is the element's excerpt); a transcript entry keeps them in `text`.
function attachmentOnlyText(entry) {
  if (!attachmentCount(entry)) return "";
  return entry.tag === "message" || entry.kind === "message" ? "Image message" : "Image annotation";
}

function userBubbleTextHtml(entry, text) {
  const displayText = String(text || attachmentOnlyText(entry));
  return displayText ? '<div class="bubble-text">' + escapeHtml(displayText) + "</div>" : "";
}

// A queued note is the user bubble in its not-yet-sent state: dashed, labelled Queued (Sending
// while its batch is in flight), and editable and removable until then. It settles in place as a
// sent bubble once the server's transcript carries it, so nothing moves between regions.
function queuedBubbleHtml(prompt, index) {
  const sending = isPromptSending(prompt);
  if (!sending && editingPromptId && promptIdentity(prompt) === editingPromptId) {
    return queuedEditorHtml(prompt, index);
  }
  return (
    '<div class="bubble user queued" data-index="' +
    index +
    '"><small>' +
    (sending ? "Sending\u2026" : "Queued") +
    ' <button class="queued-edit" type="button" aria-label="Edit queued prompt" data-index="' +
    index +
    '">' +
    EDIT_ICON_SVG +
    '</button><button class="queued-remove" type="button" aria-label="Remove queued prompt" data-index="' +
    index +
    '">' +
    REMOVE_ICON_SVG +
    "</button></small>" +
    anchorHtml(promptAnchor(prompt)) +
    userBubbleTextHtml(prompt, prompt.prompt) +
    bubbleAttachmentsHtml(prompt) +
    "</div>"
  );
}

// The same bubble while its words are being revised. The anchor and images stay as they were:
// an edit changes what the note says, not what it points at.
function queuedEditorHtml(prompt, index) {
  return (
    '<div class="bubble user queued editing" data-index="' +
    index +
    '"><small>Editing</small>' +
    anchorHtml(promptAnchor(prompt)) +
    '<textarea class="queued-edit-input" aria-label="Edit queued prompt" data-index="' +
    index +
    '">' +
    escapeHtml(editingDraft) +
    '</textarea><div class="queued-edit-actions"><button class="queued-edit-cancel" type="button">Cancel</button>' +
    '<button class="queued-edit-save" type="button">Save</button></div>' +
    bubbleAttachmentsHtml(prompt) +
    "</div>"
  );
}

// Whether a queued prompt is committed to a send that has not been answered yet: waiting for its
// snapshot, queued behind another submission, in flight, or held by the terminal reservation.
// Derived from the existing send bookkeeping rather than tracked separately, so no failure path
// can strand a note labelled Sending with its remove control disabled.
function isPromptSending(prompt) {
  if (terminalSubmission?.inFlight && terminalSubmission.prompts.includes(prompt)) return true;
  for (const request of snapshotRequests.values()) {
    if (request.action === "submit" && Array.isArray(request.prompts) && request.prompts.includes(prompt)) return true;
  }
  for (const submission of pendingSubmissions) {
    if (Array.isArray(submission.prompts) && submission.prompts.includes(prompt)) return true;
  }
  return Boolean(
    activeSubmission && Array.isArray(activeSubmission.prompts) && activeSubmission.prompts.includes(prompt),
  );
}

function render() {
  const editing = editingPromptId ? queued.find((prompt) => promptIdentity(prompt) === editingPromptId) : null;
  // A note that left the queue or started sending takes its editor with it.
  if (editingPromptId && (!editing || !isPromptEditable(editing))) endQueuedEdit();
  const keepEditFocus = editFocusPending || queuedLog.contains(document.activeElement);
  // A re-render while the reviewer is typing keeps their caret and scroll; only a freshly opened
  // edit starts at the end of its words.
  const previousInput = /** @type {HTMLTextAreaElement | null} */ (queuedLog.querySelector(".queued-edit-input"));
  const caret =
    !editFocusPending && previousInput && previousInput === document.activeElement
      ? {
          start: previousInput.selectionStart,
          end: previousInput.selectionEnd,
          direction: previousInput.selectionDirection,
          scrollTop: previousInput.scrollTop,
        }
      : null;
  editFocusPending = false;
  // An answer to a note on screen waits inside that note's thread, not here.
  const queuedHtml = queued
    .map((prompt, index) => (isQueuedThreadAnswer(prompt) ? "" : queuedBubbleHtml(prompt, index)))
    .join("");
  // The queue sits at the bottom of the panel, so the panel follows it there when it changes. An
  // answer sent inside a thread leaves the queue as it was, and the reviewer stays at that note.
  const queueChanged = queuedHtml !== renderedQueuedHtml;
  renderedQueuedHtml = queuedHtml;
  queuedLog.innerHTML = queuedHtml;
  renderQueuedThreads();

  for (const button of queuedLog.querySelectorAll(".queued-remove")) {
    const removeButton = /** @type {HTMLButtonElement} */ (button);
    const prompt = queued[Number(removeButton.dataset.index)];
    removeButton.disabled = ended || terminalSubmission !== null || isPromptSending(prompt);
    removeButton.addEventListener("click", (event) => removeQueuedPrompt(Number(removeButton.dataset.index), event));
  }
  for (const button of queuedLog.querySelectorAll(".queued-edit")) {
    const editButton = /** @type {HTMLButtonElement} */ (button);
    editButton.disabled = !isPromptEditable(queued[Number(editButton.dataset.index)]);
  }
  if (editingPromptId && keepEditFocus) {
    const input = /** @type {HTMLTextAreaElement | null} */ (queuedLog.querySelector(".queued-edit-input"));
    if (input) {
      input.focus();
      if (caret) {
        input.setSelectionRange?.(caret.start, caret.end, caret.direction);
        input.scrollTop = caret.scrollTop;
      } else {
        input.setSelectionRange?.(input.value.length, input.value.length);
      }
    }
  }
  postQueuedAnchors();
  postQueuedQuestions();
  updateSendState();
  if (queueChanged) scrollPanelToBottom();
  renderSheetSummary();
  renderAgentSession();
}

function updateSendState() {
  const terminalReserved = terminalSubmission !== null;
  // A terminal send owns the exact review batch, so freeze interactions inside the
  // artifact without disabling annotation mode. Disabling annotation mode closes the
  // SDK card and destroys an unsent draft before delivery has actually succeeded.
  // A raised phone sheet covers the artifact, so it leaves the Tab order until the sheet docks.
  // So does the ended card, until the reviewer tucks it away to read.
  frame.inert = (ended && !endedReading) || terminalReserved || sheetCoversArtifact;
  // A note queued from the page is saved, not sent: say that it still has to be sent.
  queuedHint.hidden = ended || terminalReserved || !queued.some((prompt) => !isPromptSending(prompt));
  sendButton.disabled = ended || terminalReserved;
  sendAndEndButton.disabled = ended || Boolean(terminalSubmission?.inFlight);
  annotationSwitch.disabled = ended || terminalReserved;
  chatInput.disabled = ended || terminalReserved;
  chatAttachButton.disabled = ended || terminalReserved;
  endButton.disabled = ended || terminalReserved;
  for (const button of chatLog.querySelectorAll(".thread-reply,.thread-send")) {
    /** @type {HTMLButtonElement} */ (button).disabled = ended || terminalReserved;
  }
  if (warningsQueueButton) updateWarningSelectionState();
}

function attachmentCount(prompt) {
  return Array.isArray(prompt.attachments) ? prompt.attachments.length : 0;
}

// How many thumbnails a bubble shows before the rest collapse into a badge.
const BUBBLE_THUMBNAIL_LIMIT = 4;

// Thumbnails for a note's images, served straight from the same-origin attachment endpoint (the
// ids are already server-vetted at upload time). The bubble has room for only a few, but the
// per-prompt cap is configurable (FOLIO_AXI_MAX_ATTACHMENTS_PER_PROMPT), so a note can
// legitimately carry more than fit: the remainder collapses into a +N badge rather than being
// dropped from the preview, which would make the queue look like it lost the extra images (W-A).
function bubbleAttachmentsHtml(entry) {
  const count = attachmentCount(entry);
  if (!count) return "";
  const hidden = count - BUBBLE_THUMBNAIL_LIMIT;
  return (
    '<span class="bubble-attachments">' +
    entry.attachments
      .slice(0, BUBBLE_THUMBNAIL_LIMIT)
      .map((attachment) => {
        const alt = escapeHtml(attachment.name || "image");
        return (
          '<img class="bubble-attachment" src="/api/' +
          encodeURIComponent(key) +
          "/attachments/" +
          encodeURIComponent(attachment.id) +
          '" alt="' +
          alt +
          '" title="' +
          alt +
          '">'
        );
      })
      .join("") +
    (hidden > 0
      ? '<span class="bubble-attachment-more" title="' +
        hidden +
        " more image" +
        (hidden === 1 ? "" : "s") +
        '">+' +
        hidden +
        "</span>"
      : "") +
    "</span>"
  );
}

function replaceExpiredThumbnail(event) {
  const image = event.target;
  if (
    String(image?.tagName || "").toUpperCase() !== "IMG" ||
    !String(image.className || "")
      .split(/\s+/)
      .includes("bubble-attachment")
  )
    return;
  const expired = document.createElement("span");
  expired.className = "bubble-attachment bubble-attachment-expired";
  expired.textContent = "Image expired";
  expired.title = String(image.alt || "image");
  image.replaceWith(expired);
}

chatLog.addEventListener("error", replaceExpiredThumbnail, true);

const UNSENT_OWNERSHIP_COPY = viaLink
  ? "Unsent notes stay in this browser tab until you send them."
  : "Unsent notes are saved with this review, so opening it again in a new tab, window or device brings them back.";
const DEFAULT_SEND_HINT = "Nothing queued in this tab. " + UNSENT_OWNERSHIP_COPY;
const EMPTY_SEND_HINT_HOLD_MS = 9000;
// Sent to the agent when Send & End has nothing else to deliver, so both stay English. The
// acceptance approves the page as it is; the neutral one only says the reviewer is done, for an
// end that follows a note no agent has read yet (`endingPrompt`).
const ACCEPT_REVIEW_PROMPT = "Review accepted. No comments.";
const NO_FURTHER_COMMENTS_PROMPT = "No further comments.";
// Shown instead of ending when an empty Send & End would approve a page still being filled in.
const UNQUEUED_PAGE_WORK_HINT =
  "Something you entered on the page is not queued yet. Queue it there first, or press Send & End again to end without it.";
// Shown instead of ending while a note's Reply box holds words: any Send & End would leave them unsent.
const UNSENT_THREAD_REPLY_HINT =
  "A reply you typed under a note is not sent yet. Send it there first, or press Send & End again to end without it.";
// Armed by that warning, so the next click is the reviewer's answer; new page work disarms it. The
// page warning answers for all the page held, the Reply box one only for the words in Reply boxes.
/** @type {"" | "page" | "thread"} */
let endConfirmedOver = "";
// Which of those warnings the hint shows ("page" or "thread"), if any. An end from anywhere makes
// it untrue, and so does sending or emptying the Reply box it is about, so each takes it down.
/** @type {"" | "page" | "thread"} */
let endWarningShown = "";
// The persistent failure `sendFailureOwner` owns, which a warning may cover for one click.
let sendFailureMessage = "";

// The warning goes, and a failure it covered shows again: that failure still stands.
function retireEndWarning() {
  if (!endWarningShown) return;
  if (sendFailureOwner && sendFailureMessage) showSendHint(sendFailureMessage, null, false);
  else hideSendHint(true);
}

function showSendHint(message = DEFAULT_SEND_HINT, holdMs = 2600, focusInput = true) {
  endWarningShown = "";
  sendHint.textContent = message;
  sendHint.hidden = false;
  clearTimeout(sendHintTimer);
  sendHintPersistent = holdMs === null;
  sendHint.classList.toggle("persistent", sendHintPersistent);
  renderSheetSummary();
  if (sendHintPersistent) {
    sendHintTimer = undefined;
    if (focusInput) chatInput.focus();
    return;
  }
  sendHintTimer = setTimeout(() => {
    sendHint.hidden = true;
    sendHint.textContent = DEFAULT_SEND_HINT;
    sendHintPersistent = false;
  }, holdMs);
  if (focusInput) chatInput.focus();
}

function hideSendHint(force = false) {
  if (sendHintPersistent && force !== true) return;
  endWarningShown = "";
  clearTimeout(sendHintTimer);
  sendHint.hidden = true;
  sendHint.textContent = DEFAULT_SEND_HINT;
  sendHint.classList.remove("persistent");
  sendHintPersistent = false;
  sendAcknowledgementWarningVisible = false;
  renderSheetSummary();
}

function armSendAcknowledgementWarning() {
  if (sendAcknowledgementTimer || pendingAcknowledgements.size === 0) return;
  sendAcknowledgementTimer = setTimeout(() => {
    sendAcknowledgementTimer = undefined;
    if (pendingAcknowledgements.size > 0 && !sendFailureOwner) {
      sendAcknowledgementWarningVisible = true;
      showSendHint(SEND_STALLED_COPY, null, false);
      renderSheetSummary();
    }
  }, SEND_ACKNOWLEDGEMENT_WARNING_MS);
}

function clearSendAcknowledgementWarning() {
  clearTimeout(sendAcknowledgementTimer);
  sendAcknowledgementTimer = undefined;
  // The stall hint goes with its flag, so the dock never reads it as a send failure in between.
  if (sendAcknowledgementWarningVisible) hideSendHint(true);
}

function showQueuedSendFailure(message = SEND_FAILED_COPY, owner = null) {
  showPersistentSendFailure(message, true, owner);
}

function showPersistentSendFailure(message, requireQueuedFeedback = false, owner = null) {
  if (ended) return;
  clearSendAcknowledgementWarning();
  if (requireQueuedFeedback && !queued.length) return;
  if (sendFailureOwner?.kind === "preparation") return;
  const currentOrder = Number(sendFailureOwner?.operation?.order) || 0;
  const nextOrder = Number(owner?.operation?.order) || 0;
  if (owner?.kind !== "preparation" && currentOrder > nextOrder) return;
  sendFailureOwner = owner;
  sendFailureMessage = message;
  showSendHint(message, null, false);
}

function clearPersistentSendFailure() {
  sendFailureOwner = null;
  hideSendHint(true);
}

function clearPreparationFailure(preparationType) {
  if (sendFailureOwner?.kind !== "preparation" || sendFailureOwner.preparationType !== preparationType) return;
  clearPersistentSendFailure();
}

function setMenuOpen(button, menu, open) {
  menu.hidden = !open;
  button.setAttribute("aria-expanded", String(open));
}

function closeMenus() {
  setMenuOpen(moreButton, moreMenu, false);
}

function toggleMenu(button, menu) {
  const open = menu.hidden;
  closeMenus();
  setMenuOpen(button, menu, open);
}

async function copyText(text) {
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall through to the textarea-based fallback below.
  }
  const helper = document.createElement("textarea");
  helper.value = text;
  helper.style.position = "fixed";
  helper.style.opacity = "0";
  document.body.appendChild(helper);
  helper.select();
  document.execCommand("copy");
  helper.remove();
  return true;
}

// One transcript entry, as the server serialized it (src/chat-messages.js). An agent entry's
// `html` is the server's rendering of the agent's text and is the only html ever set here; a
// user entry is always escaped text, with its anchor line and thumbnails when it carries them.
function chatBubbleHtml(entry) {
  if (entry.role === "agent") {
    return (
      "<small>Agent</small>" +
      (typeof entry.html === "string" && entry.html
        ? '<div class="chat-md">' + entry.html + "</div>"
        : '<div class="bubble-text">' + escapeHtml(entry.text) + "</div>")
    );
  }
  return (
    "<small>You</small>" +
    anchorHtml(entry.anchor) +
    userBubbleTextHtml(entry, entry.text) +
    bubbleAttachmentsHtml(entry) +
    receiptHtml(entry)
  );
}

// Delivery receipt (docs/delivery-acks.md): the per-note view of what the server observed. Seen,
// Working, and Done are stamps on the entry, so the row is derived from it on every render and
// never tracked here. Before Seen, the row says why, from the presence the live stream reports.
// The three steps are the emoji of the Telegram ack protocol the receipt mirrors (seen, working,
// done); a step that has not happened is the same glyph dimmed, and every step carries its label
// and time as `title` and `aria-label`, so hover and screen readers both say the word.
const RECEIPT_EMOJI = { Seen: "\u{1F440}", Working: "\u{1F6E0}️", Done: "✅" };

function receiptTime(at) {
  const date = new Date(String(at));
  return Number.isNaN(date.getTime())
    ? String(at)
    : date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

function receiptStepHtml(label, at) {
  const ticked = Boolean(at);
  const text = ticked ? label + " " + receiptTime(at) : label + ": not yet";
  return (
    '<span class="receipt-step' +
    (ticked ? " is-done" : "") +
    '" role="img" aria-label="' +
    escapeHtml(text) +
    '" title="' +
    escapeHtml(text) +
    '">' +
    RECEIPT_EMOJI[label] +
    "</span>"
  );
}

// Every branch must be true where it is shown: `waiting` is no poll at all, `listening` is a poll
// that will take the note within milliseconds, and `working` or an external listener is an agent
// whose next poll will take it.
function receiptNoteText() {
  if (agentPresence === "waiting" && ownerClosed) return "Saved; the agent session has closed";
  if (agentPresence === "waiting") return "Saved; delivered when the agent is next active";
  if (agentPresence === "listening") return "Delivering";
  return "Agent is busy; delivered on its next poll";
}

// A transcript entry from before receipts existed (`receipt: "none"`, marked by the server once at
// load) gets no row: nothing was ever observed about it, and an empty row would read as "never seen".
function hasReceipt(entry) {
  return Boolean(entry) && entry.receipt !== "none";
}

function receiptHtml(entry) {
  if (!hasReceipt(entry)) return "";
  return (
    '<div class="receipt">' +
    receiptStepHtml("Seen", entry.delivered_at) +
    receiptStepHtml("Working", entry.working_at) +
    receiptStepHtml("Done", entry.done_at) +
    (entry.delivered_at ? "" : '<span class="receipt-note">' + escapeHtml(receiptNoteText()) + "</span>") +
    "</div>"
  );
}

// Only the pre-Seen line names the live presence, so a presence change rewrites that line alone.
// Rebuilding the bubble would also rebuild its thumbnails and undo an "Image expired" placeholder.
function refreshUnseenReceipts() {
  for (const note of chatLog.querySelectorAll(".receipt-note")) note.textContent = receiptNoteText();
}

function addChat(entry, shouldScroll = true) {
  if (!entry || typeof entry !== "object") return;
  const role = entry.role === "agent" ? "agent" : "user";
  const text = String(entry.text || "");
  if (!text && !(role === "agent" ? entry.html : attachmentCount(entry) || entry.anchor)) return;

  // An answer to a note on screen joins that note's thread. One whose note has left the
  // transcript stands alone, and a reviewer's answer then says what it answered.
  const replyTo = threadNoteId(entry.reply_to);
  const note = replyTo ? noteBubbles.get(replyTo) : null;
  if (note) {
    note.thread.push({ ...entry, role, text });
    renderNoteBubble(replyTo);
    if (shouldScroll) scrollElementIntoView(note.el);
    return note.el;
  }

  const el = document.createElement("div");
  el.className = "bubble " + role;
  const noteId = role === "user" && !replyTo ? threadNoteId(entry.note_id) : "";
  if (noteId) {
    noteBubbles.set(noteId, { el, entry: { ...entry, role, text }, thread: [] });
    renderNoteBubble(noteId);
  } else {
    el.innerHTML = chatBubbleHtml({ ...entry, role, text });
  }
  chatLog.appendChild(el);
  if (shouldScroll) scrollElementIntoView(el);
  return el;
}

// A note id as the server mints it (`n` and a sequence number, src/chat-messages.js), or "".
function threadNoteId(value) {
  return typeof value === "string" && /^n[1-9]\d{0,8}$/.test(value) ? value : "";
}

// What an answer in a note's thread quotes of that note: the server's `noteQuote`, which
// replaces it on arrival with the same words.
function noteQuote(entry) {
  return boundAnchorText(String(entry?.text || "").trim() || entry?.anchor?.excerpt || "", 280);
}

function loadThreadDrafts() {
  const stored = loadJsonState(threadDraftStorageKey, {});
  const drafts = new Map();
  if (!stored || typeof stored !== "object") return drafts;
  for (const [noteId, text] of Object.entries(stored)) {
    if (threadNoteId(noteId) && typeof text === "string") drafts.set(noteId, text);
  }
  return drafts;
}

function persistThreadDrafts() {
  try {
    if (threadDrafts.size)
      sessionStorage.setItem(threadDraftStorageKey, JSON.stringify(Object.fromEntries(threadDrafts)));
    else sessionStorage.removeItem(threadDraftStorageKey);
  } catch {
    // The open box still holds the words; only a reload of this tab would lose them.
  }
}

// Replies can be written only on a live page, and not while Send & End holds the batch.
function canAnswerThreads() {
  return !ended && terminalSubmission === null;
}

// Words the reviewer typed in a note's Reply box and has not sent, in transcript order. Like text
// on an annotation card they are the reviewer's: Send & End warns before it ends without them, an
// end never approves the page over them, and a page that can no longer take them shows them for
// Copy my answers.
function unsentThreadReplies() {
  const replies = [];
  for (const [noteId, note] of noteBubbles) {
    const text = String(threadDrafts.get(noteId) || "").trim();
    if (text) replies.push({ noteId, note, text });
  }
  return replies;
}

function noteSelector(note) {
  return String(note?.entry?.anchor?.selector || "");
}

// The Send & End warning points at words the reviewer may have closed away with Escape.
function showUnsentThreadReplies() {
  const replies = unsentThreadReplies();
  if (!replies.length || !canAnswerThreads()) return;
  for (const { noteId } of replies) {
    if (openThreadEditors.has(noteId)) continue;
    openThreadEditors.add(noteId);
    renderNoteBubble(noteId);
  }
  scrollElementIntoView(replies[0].note.el);
}

function unsentThreadReplyHtml(text) {
  return (
    '<div class="thread-entry user queued draft"><small>Not sent</small><div class="bubble-text">' +
    escapeHtml(text) +
    "</div></div>"
  );
}

// The reviewer's answers in this tab that have not reached the transcript yet, in queue order.
function queuedThreadAnswers(noteId) {
  return queued.filter((prompt) => threadNoteId(prompt?.reply_to) === noteId);
}

function isQueuedThreadAnswer(prompt) {
  return noteBubbles.has(threadNoteId(prompt?.reply_to));
}

function threadEntryHtml(entry) {
  if (entry.role === "agent") return '<div class="thread-entry agent">' + chatBubbleHtml(entry) + "</div>";
  return (
    '<div class="thread-entry user"><small>You</small>' +
    userBubbleTextHtml(entry, entry.text) +
    bubbleAttachmentsHtml(entry) +
    receiptHtml(entry) +
    "</div>"
  );
}

// An answer on its way, labelled like a queued note. Once the send is over and it is still here
// (the send failed), it can be removed, or sent again with the composer's Send.
function queuedThreadEntryHtml(prompt) {
  const sending = isPromptSending(prompt);
  const removable = !sending && canAnswerThreads();
  return (
    '<div class="thread-entry user queued"><small>' +
    (sending ? "Sending…" : "Queued") +
    (removable
      ? ' <button class="thread-remove" type="button" aria-label="Remove queued reply" data-prompt="' +
        escapeHtml(promptIdentity(prompt)) +
        '">' +
        REMOVE_ICON_SVG +
        "</button>"
      : "") +
    "</small>" +
    userBubbleTextHtml(prompt, prompt.prompt) +
    "</div>"
  );
}

function threadEditorHtml(noteId) {
  return (
    '<div class="thread-editor"><textarea class="thread-input" aria-label="Reply to this note" data-note="' +
    noteId +
    '">' +
    escapeHtml(threadDrafts.get(noteId) || "") +
    '</textarea><div class="queued-edit-actions"><button class="queued-edit-cancel thread-cancel" type="button" data-note="' +
    noteId +
    '">Cancel</button><button class="queued-edit-save thread-send" type="button" data-note="' +
    noteId +
    '">Send reply</button></div></div>'
  );
}

// The note, then its thread: the agent's answers (server-rendered html, as in any agent bubble)
// and the reviewer's (always escaped), then this tab's answers on their way, then the Reply box.
// Reply is offered once the thread has begun: it answers what the agent said about the note.
function renderNoteBubble(noteId, focusEditor = false) {
  const note = noteBubbles.get(noteId);
  if (!note) return;
  const focus = threadFocusState();
  const pending = queuedThreadAnswers(noteId);
  const editing = openThreadEditors.has(noteId) && canAnswerThreads();
  // Once the box cannot take them (the page ended, or Send & End holds the batch), the words typed
  // in it stay readable here.
  const unsent = canAnswerThreads() ? "" : String(threadDrafts.get(noteId) || "").trim();
  const entries = note.thread
    .map(threadEntryHtml)
    .concat(pending.map(queuedThreadEntryHtml), unsent ? [unsentThreadReplyHtml(unsent)] : []);
  const offerReply = !editing && note.thread.length > 0 && canAnswerThreads();
  note.el.className = "bubble user" + (entries.length || editing ? " has-thread" : "");
  note.el.innerHTML =
    chatBubbleHtml(note.entry) +
    (entries.length || editing
      ? '<div class="thread">' + entries.join("") + (editing ? threadEditorHtml(noteId) : "") + "</div>"
      : "") +
    (offerReply
      ? '<div class="thread-actions"><button class="thread-reply" type="button" aria-label="Reply to this note" data-note="' +
        noteId +
        '">Reply</button></div>'
      : "");
  if (focus?.noteId === noteId) restoreThreadFocus(focus);
  else if (editing && focusEditor) focusThreadEditor(noteId);
}

// Which thread control has keyboard focus (a note's Reply box, with the caret, or its Reply
// button), so a redraw of the note or of the whole log can give it back.
function threadFocusState() {
  const active = /** @type {HTMLTextAreaElement | null} */ (document.activeElement);
  const noteId = threadNoteId(active?.dataset?.note);
  if (!active || !noteId || !active.classList) return null;
  if (active.classList.contains("thread-reply")) return { noteId, input: false, caret: null };
  if (!active.classList.contains("thread-input")) return null;
  return {
    noteId,
    input: true,
    caret: {
      start: active.selectionStart,
      end: active.selectionEnd,
      direction: active.selectionDirection,
      scrollTop: active.scrollTop,
    },
  };
}

function restoreThreadFocus(focus) {
  const note = noteBubbles.get(focus.noteId);
  if (!note) return;
  if (focus.input) focusThreadEditor(focus.noteId, focus.caret);
  else /** @type {HTMLElement | null} */ (note.el.querySelector?.(".thread-reply") || null)?.focus();
}

function focusThreadEditor(noteId, caret = null) {
  const input = /** @type {HTMLTextAreaElement | null} */ (
    noteBubbles.get(noteId)?.el.querySelector?.(".thread-input") || null
  );
  if (!input) return;
  input.focus();
  if (caret) {
    input.setSelectionRange?.(caret.start, caret.end, caret.direction);
    input.scrollTop = caret.scrollTop;
  } else {
    input.setSelectionRange?.(input.value.length, input.value.length);
  }
}

function renderQueuedThreads() {
  const notes = new Set(queued.map((prompt) => threadNoteId(prompt?.reply_to)).filter((id) => noteBubbles.has(id)));
  for (const noteId of new Set([...notes, ...threadQueuedNotes])) renderNoteBubble(noteId);
  threadQueuedNotes = notes;
}

function openThreadEditor(noteId) {
  if (!noteBubbles.has(noteId) || !canAnswerThreads()) return;
  openThreadEditors.add(noteId);
  renderNoteBubble(noteId, true);
}

// Closing keeps the words: Reply opens the box again with them.
function closeThreadEditor(noteId) {
  if (!openThreadEditors.delete(noteId)) return;
  renderNoteBubble(noteId);
  /** @type {HTMLElement | null} */ (noteBubbles.get(noteId)?.el.querySelector?.(".thread-reply") || null)?.focus();
}

// Sends this one answer at once, tied to its note; notes waiting in the queue stay there for the
// composer's Send. The server checks the note and quotes it for the agent.
function sendThreadReply(noteId) {
  const note = noteBubbles.get(noteId);
  if (!note || !canAnswerThreads() || !openThreadEditors.has(noteId)) return;
  const text = String(threadDrafts.get(noteId) || "").trim();
  if (!text) {
    focusThreadEditor(noteId);
    return;
  }
  threadDrafts.delete(noteId);
  persistThreadDrafts();
  openThreadEditors.delete(noteId);
  retireThreadWarningWhenAnswered();
  const prompt = {
    uid: "",
    prompt: text,
    selector: noteSelector(note),
    tag: "reply",
    text: noteQuote(note.entry),
    reply_to: noteId,
  };
  pushQueuedPrompt(prompt);
  requestSnapshot("submit", [prompt], false, null);
  render();
  // Keyboard focus stays at the note, on the control that answers it again.
  /** @type {HTMLElement | null} */ (note.el.querySelector?.(".thread-reply") || null)?.focus();
}

function removeQueuedThreadReply(identity, event) {
  const index = queued.findIndex((prompt) => isQueuedThreadAnswer(prompt) && promptIdentity(prompt) === identity);
  if (index !== -1) removeQueuedPrompt(index, event);
}

chatLog.addEventListener("click", (event) => {
  const target = /** @type {Element | null} */ (event.target);
  if (!target || typeof target.closest !== "function") return;
  const noteOf = (selector) => {
    const control = /** @type {HTMLElement | null} */ (target.closest(selector));
    return control ? String(control.dataset.note || "") : null;
  };
  const reply = noteOf(".thread-reply");
  if (reply !== null) return openThreadEditor(reply);
  const send = noteOf(".thread-send");
  if (send !== null) return sendThreadReply(send);
  const cancel = noteOf(".thread-cancel");
  if (cancel !== null) return closeThreadEditor(cancel);
  const remove = /** @type {HTMLElement | null} */ (target.closest(".thread-remove"));
  if (remove) removeQueuedThreadReply(String(remove.dataset.prompt || ""), event);
});
chatLog.addEventListener("input", (event) => {
  const target = /** @type {HTMLTextAreaElement | null} */ (event.target);
  if (!target || typeof target.closest !== "function" || !target.closest(".thread-input")) return;
  const noteId = threadNoteId(target.dataset?.note);
  if (!noteId || !openThreadEditors.has(noteId)) return;
  const text = String(target.value || "");
  const held = unsentThreadReplies().length;
  if (text) threadDrafts.set(noteId, text);
  else threadDrafts.delete(noteId);
  persistThreadDrafts();
  // New words are new work: a Send & End warning already given asks again.
  endConfirmedOver = "";
  retireThreadWarningWhenAnswered();
  if (unsentThreadReplies().length !== held) renderAgentSession();
});

// The Reply box warning is about words that are no longer there once the last box is sent or emptied.
function retireThreadWarningWhenAnswered() {
  if (endWarningShown === "thread" && unsentThreadReplies().length === 0) retireEndWarning();
}
chatLog.addEventListener("keydown", (event) => {
  const target = /** @type {HTMLElement | null} */ (event.target);
  if (!target || typeof target.closest !== "function" || !target.closest(".thread-input")) return;
  const noteId = threadNoteId(target.dataset?.note);
  if (!noteId || event.isComposing || event.keyCode === 229) return;
  // The queued-note editor's keys: Enter sends, Shift+Enter breaks the line, Escape closes.
  if (event.key === "Enter" && !event.shiftKey) {
    event.preventDefault();
    event.stopPropagation();
    sendThreadReply(noteId);
  } else if (event.key === "Escape") {
    event.preventDefault();
    event.stopPropagation();
    closeThreadEditor(noteId);
  }
});

function chatEntryDisplayKey(entry) {
  return JSON.stringify({
    role: entry?.role === "agent" ? "agent" : "user",
    kind: entry?.kind,
    text: String(entry?.text || ""),
    anchor: entry?.anchor,
    attachments: Array.isArray(entry?.attachments) ? entry.attachments.map((item) => String(item?.id || "")) : [],
  });
}

function chatEntriesMatch(left, right) {
  if (chatEntryDisplayKey(left) !== chatEntryDisplayKey(right)) return false;
  const leftAt = String(left?.at || "");
  const rightAt = String(right?.at || "");
  return !leftAt || !rightAt || leftAt === rightAt;
}

function parseChatRevision(value) {
  const revision = Number(value);
  return Number.isSafeInteger(revision) && revision >= 0 ? revision : null;
}

function chatContainsEntries(candidate, entries) {
  if (!Array.isArray(candidate) || !Array.isArray(entries)) return false;
  if (entries.length === 0) return true;
  // A size-bound transcript may drop a prefix of what this tab already showed. The remaining
  // displayed suffix must still appear in order; a stale sync that is missing a newer tail
  // (including an empty wipe) is rejected.
  for (let start = 0; start < entries.length; start += 1) {
    const suffix = entries.slice(start);
    let matched = 0;
    for (const entry of candidate) {
      if (matched < suffix.length && chatEntriesMatch(entry, suffix[matched])) matched += 1;
    }
    if (matched === suffix.length) return true;
  }
  return false;
}

function chatStartsWith(candidate, prefix) {
  return (
    Array.isArray(candidate) &&
    Array.isArray(prefix) &&
    candidate.length >= prefix.length &&
    prefix.every((entry, index) => chatEntriesMatch(candidate[index], entry))
  );
}

function mergeAcceptedChat(accepted, chatAtRequest) {
  if (!Array.isArray(accepted) || !Array.isArray(chatAtRequest)) return null;
  if (!chatStartsWith(displayedChat, chatAtRequest)) return null;
  let requestOffset = chatAtRequest.length;
  for (let i = 0; i <= chatAtRequest.length; i += 1) {
    if (chatStartsWith(accepted, chatAtRequest.slice(i))) {
      requestOffset = i;
      break;
    }
  }
  const displayedTail = displayedChat.slice(chatAtRequest.length);
  const unmatchedDisplayed = [];
  let acceptedIndex = chatAtRequest.length - requestOffset;
  for (const displayedEntry of displayedTail) {
    while (acceptedIndex < accepted.length && !chatEntriesMatch(accepted[acceptedIndex], displayedEntry)) {
      acceptedIndex += 1;
    }
    if (acceptedIndex < accepted.length) {
      acceptedIndex += 1;
    } else {
      unmatchedDisplayed.push(displayedEntry);
    }
  }
  return accepted.concat(unmatchedDisplayed);
}

function queuedPromptMatchesEntry(prompt, entry) {
  const id = promptIdentity(prompt);
  return Boolean(id) && entry?.role === "user" && promptIdentity(entry) === id;
}

function promptAcknowledgedInChat(prompt, chat) {
  const id = promptIdentity(prompt);
  if (!id) return false;
  if (chatAckIds.has(id)) return true;
  if (!Array.isArray(chat)) return false;
  return chat.some((entry) => queuedPromptMatchesEntry(prompt, entry));
}

function settleQueuedFromTranscript(chat, shouldRender = true) {
  if (!Array.isArray(chat) || !queued.length) return false;
  // Match by the per-submission identity only. Displayed content is not identity: two tabs
  // can send the same selected text under one container with different range boundaries,
  // and each note must settle exactly once against its own acknowledgement.
  const settledPrompts = new Set();
  for (const prompt of queued) {
    if (!promptAcknowledgedInChat(prompt, chat)) continue;
    settledPrompts.add(prompt);
    deliveredPrompts.add(prompt);
  }
  if (!settledPrompts.size) return false;
  for (let i = queued.length - 1; i >= 0; i -= 1) {
    if (settledPrompts.has(queued[i])) queued.splice(i, 1);
  }
  persistQueuedPrompts();
  if (shouldRender) render();
  return true;
}

function syncChat(chat, revision) {
  const nextChat = Array.isArray(chat) ? chat : [];
  settleQueuedFromTranscript(nextChat);
  const nextRevision = parseChatRevision(revision);
  if (nextRevision !== null && nextRevision < chatRevision) return false;
  if (nextRevision === null || nextRevision === chatRevision) {
    if (!chatContainsEntries(nextChat, displayedChat)) return false;
  }
  if (nextRevision !== null) chatRevision = nextRevision;
  displayedChat = nextChat.slice();
  const threadFocus = threadFocusState();
  for (const el of [...chatLog.querySelectorAll(".bubble.user,.bubble.agent:not(.agent-working)")]) {
    el.remove();
  }
  noteBubbles = new Map();

  let lastChatBubble = null;
  for (const item of nextChat) lastChatBubble = addChat(item, false) || lastChatBubble;
  // The rebuilt notes already draw this tab's answers on their way; the queue drops them too.
  if (queued.some((prompt) => threadNoteId(prompt?.reply_to))) render();
  if (threadFocus) restoreThreadFocus(threadFocus);
  if (workingBubble) chatLog.appendChild(workingBubble);
  // Handed-back drafts were written at the end of the conversation, and a rebuild re-appends the
  // whole transcript - so without this they end up above it, where the scroll below would leave
  // them off-screen. They are the one thing here the user cannot recover anywhere else.
  for (const note of retiredDraftNodes) chatLog.appendChild(note);
  // Someone working in a thread stays at that note; otherwise the newest thing comes into view.
  const focusedNote = threadFocus ? noteBubbles.get(threadFocus.noteId)?.el : null;
  const anchor = retiredDraftNodes[retiredDraftNodes.length - 1] || focusedNote || workingBubble || lastChatBubble;
  if (anchor) scrollElementIntoView(anchor);
  renderAgentSession();
  return true;
}

function setAgentPresence(state) {
  agentPresence = state === "listening" || state === "external" || state === "working" ? state : "waiting";
  updateSendState();
  renderSheetSummary();
  refreshUnseenReceipts();
  renderAgentSession();

  // A supervisor-owned process-only listener is busy on the agent's behalf. It must not make the
  // composer look like an idle captain turn while the owning agent is offline.
  if (agentPresence !== "working" && agentPresence !== "external") {
    if (workingBubble) workingBubble.remove();
    workingBubble = null;
    return;
  }

  if (!workingBubble) {
    workingBubble = document.createElement("div");
    workingBubble.className = "bubble agent agent-working";
    workingBubble.innerHTML = '<span class="spinner"></span><span>Working...</span>';
    chatLog.appendChild(workingBubble);
  }
  scrollElementIntoView(workingBubble);
}

// Folio: what the user wrote that no agent has read - notes the server holds with no Seen stamp,
// then notes still queued in this tab, then words left in a note's Reply box. Derived on every
// call, never tracked. An ending sentence the chrome generated and has not delivered is not
// something the user wrote.
function unreadAnswers() {
  const sent = displayedChat
    .filter((entry) => entry && entry.role !== "agent" && hasReceipt(entry) && !entry.delivered_at)
    .map((entry) => ({ anchor: entry.anchor, text: String(entry.text || attachmentOnlyText(entry)) }));
  const unsent = queued
    .filter((prompt) => !prompt[acceptancePromptField])
    .map((prompt) => ({ anchor: promptAnchor(prompt), text: String(prompt.prompt || attachmentOnlyText(prompt)) }));
  const replies = unsentThreadReplies().map(({ note, text }) => ({
    anchor: promptAnchor({ tag: "reply", text: noteQuote(note.entry), selector: noteSelector(note) }),
    text,
  }));
  return sent.concat(unsent, replies);
}

// Plain text the user can paste into a new agent session. It is addressed to an agent, so it
// stays English whatever language the page shows.
function unreadAnswersText() {
  const lines = ["My feedback on " + filePath + " (written on its Folio review page, not read by an agent yet):", ""];
  unreadAnswers().forEach((answer, index) => {
    const anchor = answer.anchor
      ? "[" +
        [answer.anchor.label, answer.anchor.excerpt ? "“" + answer.anchor.excerpt + "”" : ""]
          .filter(Boolean)
          .join(" ") +
        "] "
      : "";
    lines.push(index + 1 + ". " + anchor + answer.text);
  });
  return lines.join("\n");
}

// The agent's replies since the user last wrote, for the ended card: the conversation panel is
// read-only behind that card, and a reply to Send & End would otherwise go unseen. Only an agent
// entry's server-rendered `html` is ever set as html, the same rule as `chatBubbleHtml`.
function endedReplyHtml() {
  const replies = [];
  for (let i = displayedChat.length - 1; i >= 0 && displayedChat[i]?.role === "agent"; i -= 1) {
    replies.unshift(displayedChat[i]);
  }
  return replies
    .map((entry) =>
      typeof entry.html === "string" && entry.html
        ? '<div class="chat-md">' + entry.html + "</div>"
        : '<div class="bubble-text">' + escapeHtml(entry.text) + "</div>",
    )
    .join("");
}

// One place decides what the page says about a closed agent session, so the banner beside the
// composer and the ended card cannot disagree. Each line must be true where it is shown.
function renderAgentSession() {
  const unread = unreadAnswers().length;
  const closed = ownerClosed && agentPresence === "waiting";
  if (presenceBanner) presenceBanner.hidden = ended || agentPresence !== "waiting";
  if (presenceText) {
    presenceText.textContent = closed
      ? "The agent session that opened this page has closed. What you send is saved, and a new session in the same folder is told it is waiting."
      : "The agent session is not waiting on this page right now. What you send is saved and reaches it the next time it is active.";
  }
  if (copyAnswersButton) copyAnswersButton.hidden = !closed || unread === 0;
  if (!ended) return;
  if (endedNote) {
    endedNote.hidden = unread === 0 && !endedDropNotice;
    endedNote.textContent = endedDropNotice
      ? "The session has ended, so this was not queued."
      : closed
        ? "The agent session that opened this page closed before reading your last answers."
        : "The agent has not read your last answers yet.";
  }
  if (endedCopyAnswers) endedCopyAnswers.hidden = unread === 0;
  const replyHtml = endedReplyHtml();
  if (endedReply) endedReply.hidden = !replyHtml;
  if (endedReplyBody && endedReplyBody.innerHTML !== replyHtml) endedReplyBody.innerHTML = replyHtml;
}

function setOwnerClosed(closed) {
  ownerClosed = Boolean(closed);
  refreshUnseenReceipts();
  renderSheetSummary();
  renderAgentSession();
}

function setHandoffSuperseded(visible) {
  if (handoffBanner) handoffBanner.hidden = ended || !visible;
  handoffSupersededVisible = !ended && Boolean(visible);
  renderSheetSummary();
}

// The server this page was connected to went away. What is true beyond that depends on why, so
// the shutdown names its reason and each one gets its own line - a page told "Folio was updated"
// after a deliberate stop is being told something false. An unnamed reason (SIGTERM, or any
// caller that names none) claims neither.
function chromeOutdatedCopy(reason) {
  if (reason === "upgrade") return "Folio was updated. This page is running the previous version.";
  if (reason === "local-build") {
    return "Folio was restarted to pick up a local build. This page is running the copy the previous server sent.";
  }
  if (reason === "stop") return "Folio was stopped. Reload after you start it again.";
  return "The Folio server this page was connected to is no longer running. Reloading will work once it is running again.";
}

// Say so where the user can dismiss it, and never reload on their behalf - a forced reload
// interrupts whatever they were reading or writing.
function setChromeOutdated(visible, reason = chromeOutdatedReason) {
  chromeOutdatedReason = String(reason || "");
  chromeOutdatedGeneration += 1;
  if (outdatedText) outdatedText.textContent = chromeOutdatedCopy(chromeOutdatedReason);
  outdatedReloadInFlight = false;
  if (outdatedReloadButton) outdatedReloadButton.disabled = false;
  if (outdatedBanner) outdatedBanner.hidden = ended || !visible;
  chromeOutdatedVisible = !ended && Boolean(visible);
  renderSheetSummary();
}

// Merge partial reports so a disclosure toggle cannot retire a draft waiting for its anchor.
function setReviewState(patch) {
  const state = patch ? { ...lastReviewState, ...patch } : null;
  lastReviewState = state;
  endConfirmedOver = "";
  // Card typing reaches the server after a pause, and on hide (`flushDraftsOnHide`).
  scheduleDraftSave();
  // The artifact reported a card, so its anchor exists: whatever miss was recorded is answered.
  if (patch?.card) unrestorableDraftMiss = null;
  if (
    !state ||
    (!state.card &&
      !(Array.isArray(state.fields) && state.fields.length) &&
      !(Array.isArray(state.details) && state.details.length))
  ) {
    try {
      sessionStorage.removeItem(reviewStateStorageKey);
      noteLocalDraftWrite("reviewState", true);
    } catch {
      // The in-memory state still works if browser storage is unavailable.
      noteLocalDraftWrite("reviewState", false);
    }
    return;
  }
  noteLocalDraftWrite("reviewState", saveJsonState(reviewStateStorageKey, state));
}

function hasUnsentDraft() {
  if (editingPromptId || unsentThreadReplies().length > 0) return true;
  return Boolean(lastReviewState && lastReviewState.card && String(lastReviewState.card.text || "").trim());
}

// Work on the artifact that no queued note carries: an open edit, text or images on an open card,
// or an answer picked inside `data-lavish-question` since the page last queued one.
function holdsArtifactWork() {
  return (
    Boolean(editingPromptId) ||
    hasCardText(lastReviewState) ||
    Boolean(lastReviewState?.held || lastReviewState?.unqueued)
  );
}

// All the work the page holds that no queued note carries: the artifact's, and words in a Reply box.
function holdsUnqueuedPageWork() {
  return holdsArtifactWork() || unsentThreadReplies().length > 0;
}

// The SDK looked for this draft's anchor in a loaded artifact and did not find it. Retiring a
// draft is itself data loss - the user may still be typing while the agent rewrites the element
// they anchored to - so one miss only records the answer. The draft is retired only when a
// SECOND artifact revision reports the same anchor missing: an element that is merely being
// rewritten comes back, and a report on the revision already recorded is the same answer twice,
// not two answers. Any report for a different draft, or for a draft that is no longer stored,
// leaves the stored text alone.
function discardUnrestorableDraft(selector) {
  if (!selector || !lastReviewState || !lastReviewState.card) return;
  if (String(lastReviewState.card.selector || "") !== selector) return;
  const revision = artifactLoadRevision;
  if (unrestorableDraftMiss?.selector !== selector) {
    unrestorableDraftMiss = { selector, revision };
    return;
  }
  if (unrestorableDraftMiss.revision === revision) return;
  unrestorableDraftMiss = null;
  keepRetiredDraft(String(lastReviewState.card.text || ""));
  setReviewState({ ...lastReviewState, card: null });
}

// Retiring a draft ends Folio's ability to replay it, so the text itself is handed back to the
// user before it goes: it is written to the conversation panel verbatim, where it is selectable,
// nothing overwrites what they may already be typing, and no control can discard it by accident.
// It is persisted per session so a reload does not take the last copy with it.
function loadRetiredDrafts() {
  const stored = loadJsonState(retiredDraftStorageKey, []);
  if (!Array.isArray(stored)) return [];
  return stored.filter((entry) => typeof entry === "string" && entry.trim());
}

// No entry already handed back is ever dropped to make room for a new one. When browser storage
// refuses the write, the note says so on the spot instead of an older one quietly disappearing at
// the next page load - the text the user wrote is the thing being protected here.
function keepRetiredDraft(text) {
  if (!text.trim()) return;
  retiredDrafts = [...retiredDrafts, text];
  renderRetiredDraft(text, saveJsonState(retiredDraftStorageKey, retiredDrafts));
}

function renderRetiredDraft(text, stored = true) {
  if (!chatLog) return;
  const el = document.createElement("div");
  el.className = "bubble note";
  el.innerHTML =
    "<small>Unsent annotation</small><div>The artifact removed or replaced what this note was attached to, so Folio could not keep it open. Your text is kept here:</div>" +
    '<div class="note-draft">' +
    escapeHtml(text) +
    "</div>" +
    (stored
      ? ""
      : '<div class="note-warning">This browser refused to store it, so copy it before you reload this page.</div>');
  retiredDraftNodes.push(el);
  chatLog.appendChild(el);
  scrollElementIntoView(el);
}

async function refreshChromeLoadHandoff(requestSequence) {
  const response = await fetch("/api/" + key + "/chrome-loads/begin", {
    method: "POST",
    headers: { "content-type": "application/json" },
  });
  const data = await response.json().catch(() => ({}));
  const token = String(data?.chrome_load_token || "");
  if (!response.ok || !token) throw new Error("failed to refresh chrome handoff");
  if (requestSequence !== artifactLoadRequestSequence || ended) return false;
  chromeLoadToken = token;
  const revision = Number(data?.artifact_revision);
  const loadToken = String(data?.artifact_load_token || "");
  if (Number.isSafeInteger(revision) && revision >= 0) artifactLoadRevision = revision;
  if (loadToken) artifactLoadToken = loadToken;
  return true;
}

function scrollPanelToBottom() {
  panelScroll.scrollTop = panelScroll.scrollHeight;
}

// ---- Phone-width conversation sheet ----
// Below this width chrome.css turns the conversation panel into a dock the user raises as a
// bottom sheet over the artifact. This controller owns intent, accessibility state, gestures,
// visual-viewport measurements, and the dock summary; CSS owns the geometry. The query must match
// the one chrome.css lays the sheet out under.
const MOBILE_SHEET_MEDIA = "(max-width: 860px)";
// How far a drag on the dock must travel before it counts as a gesture rather than a tap.
const SHEET_DRAG_THRESHOLD_PX = 48;
const sheetStorageKey = "folio-axi:sheet-open:" + key;
const sheetMedia = typeof window.matchMedia === "function" ? window.matchMedia(MOBILE_SHEET_MEDIA) : null;
// The user's intent, kept across a chrome reload so a live-reload or server upgrade does not drop
// them back onto a closed dock mid-conversation.
let sheetOpen = readSheetOpen();
// The latest agent reply that landed while the sheet was closed: the dock previews it until the
// user opens the sheet, so a reply never arrives silently behind the artifact.
let unreadAgentReply = "";
/** @type {{ pointerId: any, startY: number, moved: boolean } | null} */
let sheetDrag = null;
let suppressSheetClick = false;

function readSheetOpen() {
  try {
    return sessionStorage.getItem(sheetStorageKey) === "1";
  } catch {
    return false;
  }
}

function isMobileSheet() {
  return Boolean(sheetMedia && sheetMedia.matches);
}

function setSheetOpen(open) {
  const next = Boolean(open);
  const changed = next !== sheetOpen;
  sheetOpen = next;
  try {
    if (sheetOpen) sessionStorage.setItem(sheetStorageKey, "1");
    else sessionStorage.removeItem(sheetStorageKey);
  } catch {
    // Storage refused is not worth a broken sheet: the state just stops surviving a reload.
  }
  if (sheetOpen) unreadAgentReply = "";
  applySheetState();
  if (!changed || !isMobileSheet()) return;
  if (sheetOpen) scrollPanelToBottom();
}

// Re-derives every sheet attribute from the phone layout, sheet-open, and session-ended state so a
// viewport crossing the breakpoint in either direction cannot make an ended panel interactive or
// leave a closed dock trapping focus.
function applySheetState() {
  const mobile = isMobileSheet();
  const open = mobile && sheetOpen;
  document.body.classList.toggle("sheet-open", open);
  const docked = mobile && !open;
  panelScroll.inert = (ended && !endedReading) || docked;
  chatComposer.inert = ended || docked;
  sheetCoversArtifact = open;
  updateSendState();
  const activeElement = document.activeElement;
  if (docked && activeElement && (panelScroll.contains(activeElement) || chatComposer.contains(activeElement))) {
    panelToggle.focus();
  }
  panelToggle.setAttribute("aria-expanded", open ? "true" : "false");
  panelToggle.setAttribute("aria-label", open ? "Hide conversation" : "Show conversation");
  renderSheetSummary();
}

// Trouble the reviewer has to act on, in priority order. Each one is also shown in full inside the
// panel; this is the one-line version for when the panel is tucked away. It reads the chrome's own
// state, never a banner's DOM visibility, and the unreachable alert follows the live socket, so
// dismissing the banner does not make the dock claim the server is back. Folio: a sent note no
// agent has read yet is not trouble here - it is saved and delivered on the agent's next turn.
function dockAlert() {
  if (ended) return null;
  const serverReplaced = chromeOutdatedReason === "upgrade" || chromeOutdatedReason === "local-build";
  if ((chromeOutdatedVisible && !serverReplaced) || liveEventFailures >= LIVE_EVENT_UNREACHABLE_FAILURES) {
    return { text: chromeOutdatedReason === "stop" ? "Folio stopped" : "Folio unreachable", level: "error" };
  }
  if (sendHintPersistent && !sendAcknowledgementWarningVisible) return { text: "Could not send", level: "error" };
  if (sendAcknowledgementWarningVisible) return { text: "Still sending…", level: "warn" };
  if (chromeOutdatedVisible) {
    return {
      text: chromeOutdatedReason === "upgrade" ? "Folio updated · reload" : "Folio restarted · reload",
      level: "warn",
    };
  }
  // The newest notes are only in this tab: closing it would lose them (`showDraftSaveFailed`).
  if (draftSaveFailed) return { text: "Unsent notes not saved", level: "warn" };
  if (handoffSupersededVisible) return { text: "Open in another tab", level: "warn" };
  return null;
}

// What the closed dock says. One line, most actionable state first: trouble, then work the user
// has queued, then a reply they have not seen, then that what they send is saved for the agent.
function sheetSummary() {
  if (ended) return { text: "Session ended", accent: false, unread: false, alert: "" };
  const alert = dockAlert();
  if (alert) {
    const count = queued.length;
    const suffix = count === 0 ? "" : count === 1 ? " · 1 queued" : " · " + count + " queued";
    return {
      text: alert.text + suffix,
      accent: false,
      unread: false,
      alert: alert.level,
      alertKey: alert.level + ":" + alert.text,
    };
  }
  if (queued.length > 0) {
    return {
      text: queued.length === 1 ? "1 queued" : queued.length + " queued",
      accent: true,
      unread: false,
      alert: "",
    };
  }
  if (unreadAgentReply) return { text: unreadAgentReply, accent: false, unread: true, alert: "" };
  if (agentPresence === "working") return { text: "Agent is working…", accent: false, unread: false, alert: "" };
  if (agentPresence === "external") {
    return { text: "External listener active", accent: false, unread: false, alert: "" };
  }
  if (agentPresence === "listening") return { text: "Agent listening", accent: false, unread: false, alert: "" };
  if (ownerClosed) return { text: "Agent session closed", accent: false, unread: false, alert: "" };
  return { text: "Saved for the agent", accent: false, unread: false, alert: "" };
}

function renderSheetSummary() {
  if (!dockSummaryReady) return;
  const summary = sheetSummary();
  panelSummary.textContent = summary.text;
  panelSummary.classList.toggle("is-accent", summary.accent);
  panelSummary.classList.toggle("is-unread", summary.unread);
  panelSummary.classList.toggle("is-alert", summary.alert === "error");
  panelSummary.classList.toggle("is-warn", summary.alert === "warn");
  panelHead.classList.toggle("has-alert", summary.alert === "error");
  // A newly raised failure pulses the closed dock once, like a reply does.
  const alertKey = summary.alert === "error" ? summary.alertKey : "";
  if (alertKey && alertKey !== lastDockAlertKey) pulseSheetDock();
  lastDockAlertKey = alertKey;
  renderSidebarToggle(summary);
}

// A brief pulse on the dock when something the user should notice lands while the sheet is
// closed: a prompt they queued from the artifact, or an agent reply.
function pulseSheetDock() {
  if (!isMobileSheet() || sheetOpen) return;
  panelHead.classList.remove("is-fresh");
  // Restart the animation even when the previous pulse is still running.
  void panelHead.offsetWidth;
  panelHead.classList.add("is-fresh");
}

function noteAgentReply(text) {
  if (!isConversationHidden()) return;
  unreadAgentReply = String(text || "");
  renderSheetSummary();
  pulseSheetDock();
}

// The artifact is opaque-origin: relay the visible frame intersection rather than
// asking its visualViewport to report a top-level keyboard it cannot see.
function syncAnnotationViewport() {
  const rect = frame.getBoundingClientRect();
  const viewport = window.visualViewport;
  const top = viewport ? viewport.offsetTop : 0;
  const mobile = isMobileSheet();
  // Reserve the dock, including safe-area padding. Its top can still reflect the
  // previous --vv-height during keyboard resize; its height is independent of that.
  const dockHeight = mobile ? panelHead.getBoundingClientRect().height : 0;
  const bottom = top + (viewport ? viewport.height : window.innerHeight) - dockHeight;
  if (!Number.isFinite(bottom) || !Number.isFinite(rect.height)) return;
  const visibleTop = Math.max(rect.top, top);
  postToFrame({
    type: "lavish:annotationViewport",
    artifact_load_token: artifactLoadToken,
    mobile,
    top: Math.max(0, Math.min(rect.height, visibleTop - rect.top)),
    height: Math.max(0, Math.min(rect.bottom, bottom) - visibleTop),
  });
}

// The phone keyboard shrinks the visual viewport without touching the layout viewport on iOS, so
// the sheet reads its height and offset from here; chrome.css consumes these only under the phone
// breakpoint. Android reports the same numbers through the layout viewport thanks to the
// `interactive-widget=resizes-content` viewport meta, which makes this a no-op there.
function syncVisualViewport() {
  syncAnnotationViewport();
  const root = document.documentElement;
  if (!root || !root.style || typeof root.style.setProperty !== "function") return;
  const viewport = window.visualViewport;
  const height = viewport ? viewport.height : window.innerHeight;
  const top = viewport ? viewport.offsetTop : 0;
  if (!(height > 0)) return;
  root.style.setProperty("--vv-height", Math.round(height) + "px");
  root.style.setProperty("--vv-top", Math.round(Math.max(0, top || 0)) + "px");
}

function sheetDragOffset(event) {
  return sheetDrag ? Number(event.clientY) - sheetDrag.startY : 0;
}

function clearSheetDrag() {
  sheetDrag = null;
  panel.classList.remove("is-dragging");
  panel.style.transform = "";
}

function finishSheetDrag(event) {
  if (!sheetDrag || event.pointerId !== sheetDrag.pointerId) return;
  const offset = sheetDragOffset(event);
  const moved = sheetDrag.moved;
  clearSheetDrag();
  if (!moved) return;
  // The click that follows a completed drag must not undo what the drag decided.
  suppressSheetClick = true;
  if (sheetOpen && offset > SHEET_DRAG_THRESHOLD_PX) setSheetOpen(false);
  else if (!sheetOpen && offset < -SHEET_DRAG_THRESHOLD_PX) setSheetOpen(true);
}

panelHead.addEventListener("click", () => {
  if (!isMobileSheet()) return;
  if (suppressSheetClick) {
    suppressSheetClick = false;
    return;
  }
  setSheetOpen(!sheetOpen);
});
panelScrim.addEventListener("click", () => setSheetOpen(false));
panelHead.addEventListener("pointerdown", (event) => {
  if (!isMobileSheet() || event.button) return;
  sheetDrag = { pointerId: event.pointerId, startY: Number(event.clientY), moved: false };
  if (typeof panelHead.setPointerCapture === "function") panelHead.setPointerCapture(event.pointerId);
});
panelHead.addEventListener("pointermove", (event) => {
  if (!sheetDrag || event.pointerId !== sheetDrag.pointerId) return;
  const offset = sheetDragOffset(event);
  if (Math.abs(offset) > 6) sheetDrag.moved = true;
  if (!sheetDrag.moved) return;
  panel.classList.add("is-dragging");
  // Follow the finger: an open sheet only moves down, a closed dock only up.
  panel.style.transform = sheetOpen
    ? "translateY(" + Math.max(0, offset) + "px)"
    : "translateY(calc(100% - var(--dock-h) - env(safe-area-inset-bottom, 0px) + " + Math.min(0, offset) + "px))";
});
panelHead.addEventListener("pointerup", finishSheetDrag);
panelHead.addEventListener("pointercancel", (event) => {
  if (!sheetDrag || event.pointerId !== sheetDrag.pointerId) return;
  clearSheetDrag();
  suppressSheetClick = false;
});
if (sheetMedia && typeof sheetMedia.addEventListener === "function") {
  sheetMedia.addEventListener("change", (event) => {
    if (!event.matches) {
      sheetOpen = false;
      try {
        sessionStorage.removeItem(sheetStorageKey);
      } catch {
        // Storage refusal only prevents persistence; the in-memory state is already reset.
      }
    }
    // A reply previewed while one layout hid the conversation is no longer owed once the other
    // layout shows it.
    if (!isConversationHidden()) unreadAgentReply = "";
    applySheetState();
    applyPanelCollapsed();
    syncAnnotationViewport();
  });
}
if (window.visualViewport && typeof window.visualViewport.addEventListener === "function") {
  window.visualViewport.addEventListener("resize", syncVisualViewport);
  window.visualViewport.addEventListener("scroll", syncVisualViewport);
}
window.addEventListener("resize", syncVisualViewport);
window.addEventListener("scroll", syncAnnotationViewport);
// Grid/breakpoint changes can move or resize the frame independently of a
// visual-viewport event. Observe only the frame, never the opaque document.
if (typeof window.ResizeObserver === "function") new window.ResizeObserver(syncAnnotationViewport).observe(frame);
syncVisualViewport();

// ---- Desktop conversation panel collapse ----
// Above the phone breakpoint the conversation is a fixed side column; the bar's sidebar toggle
// hides it so the artifact gets the full width. The choice is a per-viewer preference rather than
// per-review state, so it lives in localStorage under one key for every session. chrome.css only
// honours `panel-collapsed` outside the phone breakpoint, and this controller never sets it there,
// so a stored preference cannot hide the phone dock.
const panelCollapsedStorageKey = "folio-axi:panel-collapsed";
let panelCollapsed = readPanelCollapsed();

function readPanelCollapsed() {
  try {
    return localStorage.getItem(panelCollapsedStorageKey) === "1";
  } catch {
    return false;
  }
}

// Whether the conversation is out of sight right now, in whichever layout is active.
function isConversationHidden() {
  return isMobileSheet() ? !sheetOpen : panelCollapsed;
}

function revealConversation() {
  if (isMobileSheet()) setSheetOpen(true);
  else if (panelCollapsed) setPanelCollapsed(false);
}

function setPanelCollapsed(collapsed) {
  panelCollapsed = Boolean(collapsed);
  try {
    if (panelCollapsed) localStorage.setItem(panelCollapsedStorageKey, "1");
    else localStorage.removeItem(panelCollapsedStorageKey);
  } catch {
    // Storage refused only means the preference does not survive a reload.
  }
  if (!panelCollapsed) unreadAgentReply = "";
  applyPanelCollapsed();
  if (!panelCollapsed && !isMobileSheet()) scrollPanelToBottom();
}

function applyPanelCollapsed() {
  const collapsed = panelCollapsed && !isMobileSheet();
  document.body.classList.toggle("panel-collapsed", collapsed);
  // Focus inside a panel that just went display:none would be lost to the document body.
  const activeElement = document.activeElement;
  if (collapsed && activeElement && panel.contains(activeElement)) sidebarToggle.focus();
  sidebarToggle.setAttribute("aria-expanded", collapsed ? "false" : "true");
  renderSidebarToggle();
}

// While collapsed the toggle stands in for the panel: it marks a failure the panel would show,
// counts queued notes (the thing still to send) or, failing that, marks an agent reply that
// arrived out of sight.
function renderSidebarToggle(summary = dockSummaryReady ? sheetSummary() : null) {
  const collapsed = panelCollapsed && !isMobileSheet();
  const count = collapsed ? queued.length : 0;
  const unread = collapsed && count === 0 && Boolean(unreadAgentReply);
  const alert = collapsed && summary?.alert === "error";
  sidebarToggleCount.textContent = count > 0 ? String(count) : "";
  sidebarToggleCount.hidden = count === 0;
  sidebarToggle.classList.toggle("is-unread", unread && !alert);
  sidebarToggle.classList.toggle("is-alert", alert);
  let label = collapsed ? "Show conversation" : "Hide conversation";
  if (alert) label += " (" + summary.text + ")";
  else if (count > 0) label += count === 1 ? " (1 queued)" : " (" + count + " queued)";
  else if (unread) label += " (new reply)";
  sidebarToggle.setAttribute("aria-label", label);
  sidebarToggle.title = label;
}

sidebarToggle.addEventListener("click", () => setPanelCollapsed(!panelCollapsed));

function scrollElementIntoView(el) {
  el.scrollIntoView({ block: "nearest", inline: "nearest" });
}

function isPromptEditable(prompt) {
  return Boolean(prompt) && !terminalSubmission && !isPromptSending(prompt);
}

function editQueuedPrompt(index, { reveal = true } = {}) {
  const prompt = queued[index];
  if (ended || !isPromptEditable(prompt)) return;
  const id = promptIdentity(prompt);
  if (!id) return;
  if (id === editingPromptId) {
    // Collapsing keeps the open edit, so asking for it again brings it back into view.
    if (isConversationHidden()) {
      editFocusPending = true;
      revealConversation();
      render();
    }
    return;
  }
  // Moving to another note keeps what was typed into the first, the way leaving a field does.
  commitQueuedEdit();
  editingPromptId = id;
  editingDraft = String(prompt.prompt || "");
  editFocusPending = true;
  revealConversation();
  render();
  if (reveal && prompt.selector) postToFrame({ type: "lavish:revealElement", selector: String(prompt.selector) });
}

function endQueuedEdit() {
  editingPromptId = "";
  editingDraft = "";
}

// Writes the open edit into its note without rendering. Returns whether the queue changed. A note
// cleared of words and images is removed, as if its remove control had been used.
function commitQueuedEdit() {
  if (!editingPromptId) return false;
  const index = queued.findIndex((prompt) => promptIdentity(prompt) === editingPromptId);
  const text = editingDraft.trim();
  endQueuedEdit();
  const prompt = queued[index];
  if (!isPromptEditable(prompt)) return false;
  if (!text && !attachmentCount(prompt)) {
    queued.splice(index, 1);
    afterQueuedPromptRemoved();
  } else {
    // In place, not replaced: the send bookkeeping tracks notes by object identity.
    prompt.prompt = text;
    persistQueuedPrompts();
  }
  return true;
}

function saveQueuedEdit() {
  commitQueuedEdit();
  render();
}

function cancelQueuedEdit() {
  endQueuedEdit();
  render();
}

// A click on an element the artifact knows carries a queued note. The artifact names only the
// selector, so the most a forged message can do is open one of the user's own notes for editing.
function editQueuedAnchor(selector) {
  if (!selector) return;
  for (let index = queued.length - 1; index >= 0; index--) {
    if (isElementAnchoredPrompt(queued[index]) && queuedAnchorSelectorsOf(queued[index]).includes(selector)) {
      if (isPromptEditable(queued[index])) {
        editQueuedPrompt(index, { reveal: false });
        return;
      }
      break;
    }
  }
  // The note is already on its way, or gone: the click still deserves the card it would have had.
  postToFrame({ type: "lavish:annotateElement", selector });
}

// Notes that point at a whole element, cell, or diagram node, which a later click on that same
// target can find again. A text selection's note is about the words, not the element around them.
function isElementAnchoredPrompt(prompt) {
  const kind = promptAnchor(prompt)?.kind;
  return Boolean(prompt.selector) && (kind === "element" || kind === "cell" || kind === "node");
}

// A diagram node is one target however deep the click lands, so its note answers to the node's
// own selector as well as the clicked element's. Other notes name only the exact element.
function queuedAnchorSelectorsOf(prompt) {
  const target = prompt.target && typeof prompt.target === "object" ? prompt.target : null;
  const whole = target?.type === "mermaid-node" ? String(target.selector || "") : "";
  return whole ? [String(prompt.selector), whole] : [String(prompt.selector)];
}

// Tells the artifact which element selectors carry a queued note. Only selectors cross into the
// frame: the artifact is agent-authored, and the note text stays in the chrome. Each selector is
// listed where its newest note sits, oldest first, so the artifact can prefer an element's newest note.
function postQueuedAnchors(force = false) {
  const anchored = queued.filter((prompt) => isElementAnchoredPrompt(prompt)).flatMap(queuedAnchorSelectorsOf);
  const selectors = [...new Set(anchored.reverse())].reverse();
  const signature = JSON.stringify(selectors);
  if (!force && signature === postedQueuedAnchors) return;
  postedQueuedAnchors = signature;
  postToFrame({ type: "lavish:queuedAnchors", selectors });
}

// The `data-lavish-question` wrapper a queued note answers, as the SDK names it. A page that set
// its own queueKey inside a wrapper still carries the question in its own field.
function promptQuestionKey(prompt) {
  const own = prompt && typeof prompt[internalQuestionKeyField] === "string" ? prompt[internalQuestionKeyField] : "";
  const questionKey = own.trim() || promptQueueKey(prompt);
  return questionKey.startsWith("question:") ? questionKey : "";
}

// Tells the artifact which questions have an answer waiting in this queue, so it can mark them.
// The queue is the chrome's: the artifact shows only what is listed here, and a page that has
// ended lists nothing, because a note left in its queue can no longer be sent.
function postQueuedQuestions(force = false) {
  const keys = ended ? [] : [...new Set(queued.map(promptQuestionKey).filter(Boolean))];
  const signature = JSON.stringify(keys);
  if (!force && signature === postedQueuedQuestions) return;
  postedQueuedQuestions = signature;
  postToFrame({ type: "lavish:queuedQuestions", keys });
}

queuedLog.addEventListener("click", (event) => {
  const target = /** @type {Element | null} */ (event.target);
  if (!target || typeof target.closest !== "function") return;
  // The remove control owns its own click, and an editor's textarea is for typing.
  if (target.closest(".queued-remove") || target.closest(".queued-edit-input")) return;
  if (target.closest(".queued-edit-save")) return saveQueuedEdit();
  if (target.closest(".queued-edit-cancel")) return cancelQueuedEdit();
  const bubble = /** @type {HTMLElement | null} */ (target.closest(".queued-edit") || target.closest(".bubble.queued"));
  if (bubble) editQueuedPrompt(Number(bubble.dataset.index));
});
queuedLog.addEventListener("input", (event) => {
  const target = /** @type {HTMLTextAreaElement | null} */ (event.target);
  if (target && typeof target.closest === "function" && target.closest(".queued-edit-input")) {
    editingDraft = String(target.value || "");
  }
});
queuedLog.addEventListener("keydown", (event) => {
  const target = /** @type {Element | null} */ (event.target);
  if (!target || typeof target.closest !== "function" || !target.closest(".queued-edit-input")) return;
  // The annotation card's keys: Enter keeps the words, Shift+Enter breaks the line.
  if (event.key === "Enter" && !event.shiftKey && !event.isComposing && event.keyCode !== 229) {
    event.preventDefault();
    event.stopPropagation();
    saveQueuedEdit();
  } else if (event.key === "Escape" && !event.isComposing && event.keyCode !== 229) {
    event.preventDefault();
    event.stopPropagation();
    cancelQueuedEdit();
  }
});

function removeQueuedPrompt(index, event) {
  if (event) event.stopPropagation();
  if (ended || terminalSubmission || isPromptSending(queued[index])) return;
  queued.splice(index, 1);
  afterQueuedPromptRemoved();
  render();
}

function afterQueuedPromptRemoved() {
  persistQueuedPrompts();
  if (!queued.length) {
    clearSendAcknowledgementWarning();
    if (sendFailureOwner?.kind !== "preparation") clearPersistentSendFailure();
  }
}

function promptQueueKey(prompt) {
  return prompt && typeof prompt[internalQueueKeyField] === "string" ? prompt[internalQueueKeyField].trim() : "";
}

function beginFeedbackPreparation() {
  if (ended || terminalSubmission) return null;
  /** @type {(succeeded: boolean) => void} */
  let finishPromise = () => {};
  const done = new Promise((resolve) => {
    finishPromise = resolve;
  });
  const preparation = {
    done,
    finish(succeeded) {
      if (!feedbackPreparations.delete(preparation)) return;
      finishPromise(succeeded);
    },
  };
  feedbackPreparations.add(preparation);
  return preparation;
}

function enqueuePrompt(rawPrompt, /** @type {FeedbackPreparation | null} */ preparation = null) {
  // An ended page can still be read, so its own controls still fire; nothing they queue could be sent.
  if (ended) return false;
  if ((preparation && !feedbackPreparations.has(preparation)) || (terminalSubmission && !preparation)) return false;
  // The sandboxed iframe is untrusted: never accept a caller-supplied settlement identity.
  const prompt = adoptQueuedPrompt(rawPrompt, false);
  if (!prompt) return false;
  // Only the chrome's own Reply box answers inside a note's thread.
  delete prompt.reply_to;

  const queueKey = promptQueueKey(prompt);
  if (queueKey) {
    const index = queued.findIndex((item) => promptQueueKey(item) === queueKey);
    if (index !== -1) {
      // The replacement is the artifact's newer answer. Words typed against the old answer never
      // move onto it; they are handed back to the reviewer instead.
      if (editingPromptId && promptIdentity(queued[index]) === editingPromptId) {
        const draft = editingDraft.trim();
        endQueuedEdit();
        if (draft !== String(queued[index].prompt || "").trim()) keepRetiredDraft(draft);
      }
      queued[index] = prompt;
    } else {
      queued.push(prompt);
    }
  } else {
    queued.push(prompt);
  }
  persistQueuedPrompts();
  render();
  return true;
}

function stripInternalPromptFields(prompt) {
  if (!prompt || typeof prompt !== "object") return prompt;
  const clean = { ...prompt };
  delete clean[internalQueueKeyField];
  delete clean[internalQuestionKeyField];
  delete clean[acceptancePromptField];
  return clean;
}

function postToFrame(message) {
  if (frame.contentWindow) frame.contentWindow.postMessage(message, "*");
}

function requestSnapshot(action, prompts = [], endAfter = false, terminal = null) {
  const requestId = "snapshot-" + ++nextSnapshotRequestId;
  const request =
    action === "submit"
      ? {
          action,
          prompts,
          chatAtRequest: displayedChat.slice(),
          endAfter,
          terminal,
          order: terminal?.order || ++nextSendOperationOrder,
        }
      : { action };
  snapshotRequests.set(requestId, request);
  if (action === "submit") {
    request.acknowledgement = {};
    pendingAcknowledgements.add(request.acknowledgement);
    armSendAcknowledgementWarning();
    request.timeout = setTimeout(() => completeSnapshotRequest(requestId, ""), SNAPSHOT_REQUEST_TIMEOUT_MS);
  }
  postToFrame({ type: "lavish:requestSnapshot", snapshot_request_id: requestId });
}

function takeSnapshotRequest(requestId) {
  if (typeof requestId !== "string" || !requestId || !snapshotRequests.has(requestId)) return null;
  const request = snapshotRequests.get(requestId);
  snapshotRequests.delete(requestId);
  if (request?.timeout) clearTimeout(request.timeout);
  return request || null;
}

function completeSnapshotRequest(requestId, snapshot) {
  const request = takeSnapshotRequest(requestId);
  if (!request) return;
  if (request.action === "copy") {
    copyText(snapshot || "");
    return;
  }

  submitQueued({
    prompts: request.prompts || [],
    chatAtRequest: request.chatAtRequest || [],
    domSnapshot: snapshot || "",
    endAfter: request.endAfter === true,
    terminal: request.terminal || null,
    acknowledgement: request.acknowledgement || null,
    order: request.order || 0,
  }).catch(() => {});
}

function createChatAttachmentsController() {
  const items = [];
  let nextId = 0;
  let capRejected = false;
  let sendBlocked = false;

  function currentImageCount() {
    return items.filter((item) => item.file && CHAT_ATTACHMENT_MIME.has(item.file.type)).length;
  }

  function renderAttachments() {
    chatAttachments.innerHTML = items
      .map((item) => {
        const status = item.status === "uploading" ? "Uploading…" : item.status === "error" ? item.error : "";
        const preview = item.preview
          ? '<img class="chat-attachment-thumb" src="' + escapeHtml(item.preview) + '" alt="">'
          : "";
        const retry =
          item.status === "error" && item.file
            ? '<button type="button" aria-label="Retry ' +
              escapeHtml(item.name) +
              '" data-chat-attachment-retry="' +
              item.localId +
              '">Retry</button>'
            : "";
        const errorData = item.errorCode ? ' data-error="' + escapeHtml(item.errorCode) + '"' : "";
        return (
          '<div class="chat-attachment-chip chat-attachment-' +
          item.status +
          '"' +
          errorData +
          ">" +
          preview +
          '<span class="chat-attachment-copy"><strong>' +
          escapeHtml(item.name) +
          "</strong>" +
          (status ? '<span class="chat-attachment-status" aria-live="polite">' + escapeHtml(status) + "</span>" : "") +
          "</span>" +
          retry +
          '<button type="button" aria-label="Remove ' +
          escapeHtml(item.name) +
          '" title="Remove ' +
          escapeHtml(item.name) +
          '" data-chat-attachment-remove="' +
          item.localId +
          '">×</button></div>'
        );
      })
      .join("");
    syncNotice();
  }

  // The notice is DERIVED from the current item states on every render, never
  // written imperatively by a caller: a blocked send that only stamped a string
  // went stale the moment the pending upload it described failed, leaving the
  // user waiting on an upload that was already over.
  function syncNotice() {
    if (currentImageCount() < attachmentMaxCount) capRejected = false;
    const pending = items.some((item) => item.status === "uploading");
    const errored = items.some((item) => item.status === "error");
    if (!pending && !errored) sendBlocked = false;
    chatAttachmentNotice.textContent =
      sendBlocked && pending
        ? "Waiting for an image to finish uploading…"
        : sendBlocked && errored
          ? "An image couldn't be attached. Retry or remove it before sending."
          : capRejected
            ? "You can attach up to " + attachmentMaxCount + " image" + (attachmentMaxCount === 1 ? "" : "s") + "."
            : "";
  }

  async function startUpload(item) {
    const abortController = new AbortController();
    item.abortController = abortController;
    item.status = "uploading";
    item.error = "";
    renderAttachments();
    try {
      const bytes = await item.file.arrayBuffer();
      if (!items.includes(item)) return;
      await uploadAttachment(
        { localId: item.localId, bytes, mime: item.file.type },
        (result) => {
          if (!items.includes(item)) return;
          if (result.ok && result.id) {
            item.status = "ready";
            item.id = result.id;
          } else {
            item.status = "error";
            item.error = String(result.error || "Upload failed");
          }
          renderAttachments();
        },
        abortController.signal,
      );
    } catch (error) {
      if (!items.includes(item)) return;
      item.status = "error";
      item.error = error instanceof Error ? error.message : String(error);
      renderAttachments();
    }
  }

  function addFiles(files) {
    let added = false;
    let imageCount = currentImageCount();
    for (const file of Array.from(files || [])) {
      if (!CHAT_ATTACHMENT_MIME.has(String(file.type || ""))) continue;
      const tooLarge = attachmentMaxBytes > 0 && Number(file.size) > attachmentMaxBytes;
      // The cap counts only chips that can upload, mirroring currentImageCount:
      // if a size-refused chip (file: null) consumed a slot here, syncNotice
      // would clear the cap notice on the same render tick and a valid image
      // later in the batch would vanish with no chip and no explanation.
      if (!tooLarge && imageCount >= attachmentMaxCount) {
        capRejected = true;
        continue;
      }
      const localId = String(nextId++);
      const item = {
        localId,
        file: tooLarge ? null : file,
        name: String(file.name || "image"),
        preview: tooLarge ? "" : URL.createObjectURL(file),
        status: tooLarge ? "error" : "uploading",
        error: tooLarge ? "Image is larger than the " + formatByteLimit(attachmentMaxBytes) + " limit" : "",
        errorCode: "",
        id: "",
        abortController: /** @type {AbortController | null} */ (null),
      };
      items.push(item);
      if (!tooLarge) imageCount += 1;
      added = true;
      if (!tooLarge) startUpload(item);
    }
    renderAttachments();
    return added;
  }

  function rejectUnsupported(files) {
    for (const file of Array.from(files || [])) {
      if (CHAT_ATTACHMENT_MIME.has(String(file.type || ""))) continue;
      items.push({
        localId: String(nextId++),
        file: null,
        name: String(file.name || "file"),
        preview: "",
        status: "error",
        error: "Unsupported file type. Use " + CHAT_ATTACHMENT_LABELS + ".",
        errorCode: "UNSUPPORTED_TYPE",
        id: "",
        abortController: /** @type {AbortController | null} */ (null),
      });
    }
    renderAttachments();
  }

  function remove(localId) {
    const index = items.findIndex((item) => item.localId === localId);
    if (index < 0) return;
    const [item] = items.splice(index, 1);
    item.abortController?.abort();
    if (item.preview) URL.revokeObjectURL(item.preview);
    renderAttachments();
  }

  function reset() {
    for (const item of items) {
      item.abortController?.abort();
      if (item.preview) URL.revokeObjectURL(item.preview);
    }
    items.length = 0;
    capRejected = false;
    sendBlocked = false;
    renderAttachments();
  }

  return {
    addFiles,
    rejectUnsupported,
    remove,
    retry(localId) {
      const item = items.find((candidate) => candidate.localId === localId);
      if (item?.file) startUpload(item);
    },
    hasPending: () => items.some((item) => item.status === "uploading"),
    hasErrors: () => items.some((item) => item.status === "error"),
    noteSendBlocked() {
      sendBlocked = true;
      syncNotice();
    },
    collectReady: () =>
      items.filter((item) => item.status === "ready").map((item) => ({ id: item.id, name: item.name })),
    reset,
  };
}

const chatAttachmentController = createChatAttachmentsController();

function sendQueued(endAfter) {
  if (ended) return;
  if (terminalSubmission) {
    if (endAfter && !terminalSubmission.inFlight) retryTerminalSubmission();
    return;
  }
  closeMenus();
  // Send delivers what the panel shows, so an open edit is kept rather than sent stale.
  if (commitQueuedEdit()) render();

  // A pending or failed chip holds back only the COMPOSER message (and an
  // explicit end, which would strand the chips) - queued annotation prompts
  // still deliver, mirroring how the annotation card holds only its own card
  // open. Gating the whole pipeline here made Send and Send & End silently
  // deliver nothing while the only signal sat in the composer toolbar.
  const chipsBlocked = chatAttachmentController.hasPending() || chatAttachmentController.hasErrors();
  if (chipsBlocked) chatAttachmentController.noteSendBlocked();

  if (!chipsBlocked) {
    const text = chatInput.value.trim();
    const attachments = chatAttachmentController.collectReady();
    if (text || attachments.length) {
      const prompt = freeformPrompt(text);
      if (attachments.length) prompt.attachments = attachments;
      // Render the durable queued bubble before clearing the editor. If anything after this point
      // fails, the user's words are already both stored and visibly recoverable in the tab. It
      // becomes a sent bubble only when the server's transcript carries it (see submitQueuedOnce).
      pushQueuedPrompt(prompt);
      chatInput.value = "";
      chatAttachmentController.reset();
    }
  }
  const shouldEnd = Boolean(endAfter && !chipsBlocked);
  const preparations = shouldEnd ? [...feedbackPreparations] : [];
  // Send & End with nothing to say still ends the review: completeTerminalPreparation queues the
  // acceptance. A visible layout-fix preparation failure is the one thing it must not talk over.
  const acceptsEmptyReview = shouldEnd && sendFailureOwner?.kind !== "preparation";
  // An empty Send & End approves the page. Work left on it says otherwise, so warn once first.
  const approves = acceptsEmptyReview && !queued.length && preparations.length === 0;
  // Words in a Reply box are left unsent by any end, whatever else it delivers. The warning is only
  // for a click that would end: one that ends nothing (a layout-fix failure showing, nothing queued)
  // must not cover that failure with a promise the next click cannot keep.
  const ends = acceptsEmptyReview || queued.length > 0 || preparations.length > 0;
  const threadWork = shouldEnd && ends && unsentThreadReplies().length > 0;
  const pageWork = approves && holdsArtifactWork();
  const answered = pageWork ? endConfirmedOver === "page" : endConfirmedOver !== "";
  if (!answered && ((approves && holdsUnqueuedPageWork()) || threadWork)) {
    endConfirmedOver = pageWork ? "page" : "thread";
    showSendHint(pageWork ? UNQUEUED_PAGE_WORK_HINT : UNSENT_THREAD_REPLY_HINT, null, false);
    endWarningShown = endConfirmedOver;
    if (threadWork) showUnsentThreadReplies();
    return;
  }
  if (!queued.length && preparations.length === 0 && !acceptsEmptyReview) {
    if (!chipsBlocked && !sendFailureOwner) showSendHint(DEFAULT_SEND_HINT, EMPTY_SEND_HINT_HOLD_MS);
    return;
  }
  if (!sendFailureOwner) hideSendHint(true);
  else retireEndWarning();
  if (shouldEnd) {
    const terminal = {
      prompts: [],
      inFlight: true,
      order: ++nextSendOperationOrder,
    };
    terminalSubmission = terminal;
    updateSendState();
    for (const noteId of noteBubbles.keys()) renderNoteBubble(noteId);
    finishTerminalPreparation(terminal, preparations);
    return;
  }
  requestSnapshot("submit", queued.slice(), false, null);
  render();
}

function freeformPrompt(text) {
  return { uid: "", prompt: text, selector: "", tag: "message", text: "Freeform message" };
}

function pushQueuedPrompt(prompt) {
  assignPromptIdentity(prompt, false);
  queued.push(prompt);
  persistQueuedPrompts();
  render();
}

// Folio: which sentence an empty Send & End delivers, derived at the click and never tracked. A
// note the reviewer sent that no agent has read yet travels to the agent together with this
// sentence, and "accepted" beside a change request would approve the page it asks to change.
function endingPrompt() {
  return unreadAnswers().length ? NO_FURTHER_COMMENTS_PROMPT : ACCEPT_REVIEW_PROMPT;
}

function queueAcceptancePrompt() {
  pushQueuedPrompt({ ...freeformPrompt(endingPrompt()), [acceptancePromptField]: true });
}

function finishTerminalPreparation(terminal, preparations) {
  if (preparations.length === 0) {
    completeTerminalPreparation(terminal, []);
    return;
  }
  const timeout = setTimeout(() => {
    if (terminalSubmission !== terminal || ended) return;
    for (const preparation of preparations) preparation.finish(false);
    showPersistentSendFailure(
      "Could not finish preparing all feedback within 5 seconds. This review remains open, and existing queued feedback is still editable.",
      false,
      { kind: "preparation", operation: terminal, preparationType: "terminal" },
    );
    releaseTerminalSubmission(terminal);
  }, TERMINAL_PREPARATION_TIMEOUT_MS);
  Promise.all(preparations.map((preparation) => preparation.done)).then((results) => {
    clearTimeout(timeout);
    completeTerminalPreparation(terminal, results);
  });
}

function completeTerminalPreparation(terminal, results) {
  if (terminalSubmission !== terminal || ended) return;
  if (results.some((succeeded) => !succeeded)) {
    releaseTerminalSubmission(terminal);
    return;
  }
  clearPreparationFailure("terminal");
  if (!queued.length) queueAcceptancePrompt();
  terminal.prompts = queued.slice();
  // Only make the reservation durable once every preparation has joined the exact
  // batch. A reload before this point must restore an ordinary editable queue, not
  // an incomplete terminal submission.
  persistTerminalReservation(true);
  requestSnapshot("submit", terminal.prompts, true, terminal);
  render();
}

function retryTerminalSubmission() {
  if (!terminalSubmission || terminalSubmission.inFlight || ended) return;
  terminalSubmission.inFlight = true;
  updateSendState();
  requestSnapshot("submit", terminalSubmission.prompts, true, terminalSubmission);
  render();
}

function markTerminalSubmissionFailed(submission) {
  if (!terminalSubmission || submission.terminal !== terminalSubmission || ended) return;
  terminalSubmission.inFlight = false;
  updateSendState();
}

// Folio: an ending sentence the chrome generated is not the reviewer's. A send of it that fails
// takes it out of the queue, so it is never held as a batch to retry, never rides along with the
// reviewer's next message, and never sits on an ended page as their unread answer.
function withdrawGeneratedPrompts() {
  const kept = queued.filter((prompt) => !prompt[acceptancePromptField]);
  if (kept.length === queued.length) return false;
  queued.splice(0, queued.length, ...kept);
  persistQueuedPrompts();
  return true;
}

function releaseTerminalSubmission(terminal) {
  // An ended session has no reservation left to release, only the sentence to take back.
  if (ended) {
    if (withdrawGeneratedPrompts()) render();
    return;
  }
  if (terminalSubmission !== terminal) return;
  terminalSubmission = null;
  withdrawGeneratedPrompts();
  afterQueuedPromptRemoved();
  persistTerminalReservation(false);
  render();
  // A note redrawn while the batch was held shows its Reply words read-only; the box comes back.
  for (const noteId of noteBubbles.keys()) renderNoteBubble(noteId);
}

function reportRejectedSend(submission, message) {
  if (!submission.terminal) {
    showQueuedSendFailure(message, { kind: "submission", operation: submission });
    return;
  }
  const acceptanceOnly = queued.every((prompt) => prompt[acceptancePromptField]);
  releaseTerminalSubmission(submission.terminal);
  if (ended) return;
  if (acceptanceOnly) showSendHint(EMPTY_END_FAILED_COPY, null, false);
  else showQueuedSendFailure(message, { kind: "submission", operation: submission });
}

// A send that got no answer saying what became of it: no response at all, or a server error. A
// batch holding anything the reviewer wrote stays queued for a retry. A batch that is only the
// generated ending sentence is withdrawn and the review handed back as it was before the click;
// what the server did with it is unknown, so the hint claims neither that it was sent nor that
// it was not.
function reportUnansweredSend(submission) {
  if (submission.terminal && queued.some((prompt) => prompt[acceptancePromptField])) {
    releaseTerminalSubmission(submission.terminal);
    if (!ended) showSendHint(EMPTY_END_UNANSWERED_COPY, null, false);
    return;
  }
  showQueuedSendFailure(submission.terminal ? TERMINAL_SEND_FAILED_COPY : SEND_FAILED_COPY, {
    kind: submission.terminal ? "terminal" : "submission",
    operation: submission.terminal || submission,
  });
}

async function submitQueued(submission) {
  if (!Array.isArray(submission.chatAtRequest)) submission.chatAtRequest = displayedChat.slice();
  pendingSubmissions.push(submission);
  if (submitQueuedPromise) {
    return submitQueuedPromise;
  }

  submitQueuedPromise = (async () => {
    /** @type {unknown} */
    let firstError = null;
    while (pendingSubmissions.length && !ended) {
      const next = pendingSubmissions.shift();
      if (!next) continue;
      activeSubmission = next;
      try {
        const result = await submitQueuedOnce(next, firstError !== null);
        if (result === false) markTerminalSubmissionFailed(next);
      } catch (error) {
        markTerminalSubmissionFailed(next);
        if (firstError === null) firstError = error;
      } finally {
        if (next.acknowledgement) pendingAcknowledgements.delete(next.acknowledgement);
        activeSubmission = null;
        // Whatever happened, the batch is no longer in flight: a failed note reads Queued again
        // with its remove control back.
        render();
      }
    }
    if (firstError !== null) throw firstError;
  })();
  try {
    return await submitQueuedPromise;
  } finally {
    submitQueuedPromise = null;
  }
}

async function submitQueuedOnce(submission, preserveFailureState = false) {
  settleQueuedFromTranscript(displayedChat);
  const prompts = submission.prompts.filter(
    (prompt) => !deliveredPrompts.has(prompt) && !promptAcknowledgedInChat(prompt, displayedChat),
  );
  const shouldEndSession = submission.endAfter;
  if (!prompts.length) {
    if (shouldEndSession && !ended) {
      try {
        await endSession(submission.terminal);
      } catch (error) {
        showPersistentSendFailure(TERMINAL_SEND_FAILED_COPY, false, {
          kind: "terminal",
          operation: submission.terminal,
        });
        throw error;
      }
    }
    settleAcknowledgementGuidance(submission, preserveFailureState);
    return;
  }
  const body = { prompts: prompts.map(stripInternalPromptFields), domSnapshot: submission.domSnapshot };
  if (shouldEndSession) body.endSession = true;
  let response;
  try {
    response = await fetch("/api/" + key + "/prompts", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    // The DOM snapshot is optional context and can be the difference between a
    // useful terminal batch and Express' request-size limit. Retry exactly once
    // without it; never mutate or split the user's exact feedback batch.
    if (response.status === 413 && body.domSnapshot) {
      body.domSnapshot = "";
      response = await fetch("/api/" + key + "/prompts", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    }
  } catch (error) {
    reportUnansweredSend(submission);
    throw error;
  }
  if (!response.ok) {
    if (response.status === 413) {
      reportRejectedSend(
        submission,
        "Could not send because this feedback is too large. It is still queued. Remove some feedback or attachments, then try again.",
      );
      throw new Error("queued feedback exceeds the request size limit");
    }
    if (response.status === 409) {
      const data = await response.json().catch(() => null);
      // The session already ended before this batch arrived - most likely this chrome missed the
      // live `ended` event (a dropped connection). Go read-only now instead of leaving Send enabled
      // for another attempt that will be refused the same way.
      if (data?.status === "ended") {
        clearSendAcknowledgementWarning();
        markSessionEnded();
        // Nothing of this batch was stored. What the reviewer wrote stays queued to copy; an
        // ending sentence the chrome generated does not.
        if (submission.terminal) releaseTerminalSubmission(submission.terminal);
        return false;
      }
      if (Array.isArray(data?.warnings)) setLayoutWarnings(data.warnings);
      reportRejectedSend(
        submission,
        "Could not send because the layout issue selection changed. Your feedback is still queued. Review the current issues, then click Send to Agent to retry.",
      );
      return;
    }
    // C4: the server persisted nothing (atomic reject) - the queue below is left
    // intact because the splice only runs on success. Surface exactly what failed
    // so the user can fix the offending attachment(s) rather than losing them.
    if (response.status === 400) {
      const detail = await response.json().catch(() => ({}));
      if (Array.isArray(detail.rejected) && detail.rejected.length) {
        reportRejectedSend(submission, describeAttachmentRejection(detail.rejected, detail.caps));
      } else {
        reportUnansweredSend(submission);
      }
    } else {
      reportUnansweredSend(submission);
    }
    throw new Error("failed to submit queued prompts");
  }
  const accepted = typeof response.json === "function" ? await response.json().catch(() => null) : null;
  rememberChatAckIds(accepted?.ack_ids);
  const acceptedChat = Array.isArray(accepted?.chat) ? accepted.chat : null;
  if (acceptedChat) settleQueuedFromTranscript(acceptedChat);
  const acceptedRevision = parseChatRevision(accepted?.chat_revision);
  const reconciledChat = acceptedChat
    ? acceptedRevision !== null && acceptedRevision > chatRevision
      ? acceptedChat
      : mergeAcceptedChat(acceptedChat, submission.chatAtRequest)
    : null;
  if (!acceptedChat || reconciledChat) {
    for (const prompt of prompts) {
      deliveredPrompts.add(prompt);
      const index = queued.indexOf(prompt);
      if (index !== -1) queued.splice(index, 1);
    }
    persistQueuedPrompts();
    if (reconciledChat) syncChat(reconciledChat, acceptedRevision);
  }
  render();
  settleAcknowledgementGuidance(submission, preserveFailureState);
  if (shouldEndSession) {
    markSessionEnded();
    return;
  }
}

function submissionResolvesSendFailure(submission) {
  if (!sendFailureOwner) return true;
  if (sendFailureOwner.kind === "preparation") return false;
  if (sendFailureOwner.kind === "terminal") return sendFailureOwner.operation === submission.terminal;
  const failedSubmission = sendFailureOwner.operation;
  return (
    failedSubmission === submission ||
    (Array.isArray(failedSubmission.prompts) &&
      failedSubmission.prompts.every((prompt) => deliveredPrompts.has(prompt)))
  );
}

function settleAcknowledgementGuidance(submission, preserveFailureState) {
  if (!submissionResolvesSendFailure(submission) || (preserveFailureState && queued.length)) return;
  const hasLaterAcknowledgement = [...pendingAcknowledgements].some(
    (acknowledgement) => acknowledgement !== submission.acknowledgement,
  );
  if (hasLaterAcknowledgement) {
    if (!sendAcknowledgementTimer && !sendAcknowledgementWarningVisible) armSendAcknowledgementWarning();
    return;
  }
  clearSendAcknowledgementWarning();
  clearPersistentSendFailure();
}

function normalizeLayoutFindings(value) {
  return Array.isArray(value)
    ? value.filter((item) => item && typeof item === "object" && String(item.severity || "").toLowerCase() === "error")
    : [];
}

function clearLayoutGateTimer() {
  layoutGateEscape?.cancel?.();
  if (layoutGateTimer) clearTimeout(layoutGateTimer);
  layoutGateTimer = undefined;
}

function setLayoutGateCard(state) {
  if (!layoutGateTitle || !layoutGateCopy) return;

  if (state === "held") {
    layoutGateTitle.innerHTML = "Fixing a layout issue...";
    layoutGateCopy.textContent =
      "The browser found inaccessible or unusable content. Your agent has been notified and this will reveal after the next clean reload.";
    return;
  }

  layoutGateTitle.innerHTML = "Checking layout.<br>One moment.";
  layoutGateCopy.textContent = "Folio is waiting for this artifact's fonts and first paint.";
}

function setLayoutGateActive(active) {
  layoutGateVisible = active;
  if (layoutGateOverlay) layoutGateOverlay.hidden = !active;
  document.body?.classList?.toggle("layout-gate-active", active);
}

// Terminal, user-recoverable failure state for the one thing the chrome cannot work around on
// its own: the artifact never loaded and retrying stopped helping. The overlay is reused because
// it already covers the empty artifact area; without this the user is left looking at either a
// spinner that never resolves or a blank frame, with nothing explaining it and nothing to click.
// Bumping the cycle invalidates the previous timer; setLayoutGateFailure immediately replaces it
// with a fresh hold timer so the card cannot strand the visual gate.
function setLayoutGateFailure(title, copy, actionLabel = "Reload", onAction, { sticky = false } = {}) {
  if (ended) return;
  // A sticky card is the user's to retire, and that has to hold against being overwritten as
  // well as against being cleared: the version-skew warning is the only thing telling this page
  // it is running the pre-upgrade client, and a later ordinary load failure must not replace it.
  if (layoutGateFailureActive && layoutGateFailureSticky && !sticky) return;
  layoutGateFailureActive = true;
  layoutGateFailureSticky = sticky;
  layoutGateCycle += 1;
  // Failure copy must not disable the visual gate's own recovery paths. Keep a fresh hold timer
  // over the card so a server replacement or any other failure cannot strand the artifact behind
  // a sticky message forever.
  if (layoutGateTitle) layoutGateTitle.textContent = title;
  if (layoutGateCopy) layoutGateCopy.textContent = copy;
  if (layoutGateAction) {
    layoutGateAction.disabled = false;
    layoutGateAction.textContent = actionLabel;
    layoutGateAction.onclick = onAction || (() => location.reload());
  }
  if (layoutGateBypass) {
    layoutGateBypass.hidden = false;
    layoutGateBypass.onclick = () => forceRevealLayoutGate("manual");
  }
  setLayoutGateActive(true);
  armLayoutGateTimer();
}

// Every failure card in this feature is raised in a state where the server may not be listening,
// so none of them may navigate on trust: a reload into a dead port replaces a recoverable page
// with the browser's own connection-error page. Ask first, and say so when nothing answers.
// Title and body are written together: a probe that timed out establishes neither that the server
// is running nor that it is gone, so a heading naming a definite cause may not stand over a line
// saying the cause is unknown.
function checkServerThenReload(failureTitle, stillDownCopy) {
  let checking = false;
  return async () => {
    if (checking) return;
    checking = true;
    if (layoutGateAction) layoutGateAction.disabled = true;
    // The card this click was made on. A probe can take until HEALTH_PROBE_TIMEOUT_MS, and the
    // overlay may have moved on to a different card - or back to the checking gate - by then; its
    // copy is not this probe's to overwrite.
    const cycle = layoutGateCycle;
    let outcome = "not-running";
    let navigating = false;
    try {
      outcome = await probeChromeHealth();
      if (outcome === "running") {
        navigating = true;
        await flushWhiteboardsBeforeChromeReload();
        location.reload();
      }
    } finally {
      // Every path that does not navigate hands the control back, including a probe that timed
      // out or threw: a button that stays disabled is worse than the reload it was guarding.
      if (!navigating) {
        checking = false;
        if (layoutGateAction) layoutGateAction.disabled = false;
        if (cycle === layoutGateCycle) {
          const answered = outcome !== "no-answer";
          if (layoutGateTitle) layoutGateTitle.textContent = answered ? failureTitle : HEALTH_NO_ANSWER_TITLE;
          if (layoutGateCopy) layoutGateCopy.textContent = answered ? stillDownCopy : HEALTH_NO_ANSWER_COPY;
        }
      }
    }
  };
}

// A load attempt that gets going again retires the failure card. This runs even when the gate is
// disabled or the user already bypassed it, because otherwise the card would keep covering an
// artifact that has since loaded.
function clearLayoutGateFailure() {
  if (!layoutGateFailureActive || layoutGateFailureSticky) return;
  layoutGateFailureActive = false;
  if (layoutGateAction) {
    layoutGateAction.textContent = "Show anyway";
    layoutGateAction.onclick = () => forceRevealLayoutGate("manual");
  }
  if (layoutGateBypass) layoutGateBypass.hidden = true;
  revealLayoutGate();
}

function revealLayoutGate() {
  clearLayoutGateTimer();
  layoutGateEscape?.reveal?.();
  setLayoutGateActive(false);
}

function forceRevealLayoutGate(reason) {
  if (ended) return;
  if (reason === "manual") {
    layoutGateManuallyBypassed = true;
    layoutGateEscape?.manualReveal?.();
  }
  revealLayoutGate();
}

function armLayoutGateTimer() {
  clearLayoutGateTimer();
  if (layoutGateEscape?.arm) {
    layoutGateEscape.arm(layoutGateMaxHoldMs, () => forceRevealLayoutGate("timeout"));
    return;
  }
  const cycle = layoutGateCycle;
  layoutGateTimer = setTimeout(() => {
    if (cycle !== layoutGateCycle || !layoutGateVisible || ended) return;
    forceRevealLayoutGate("timeout");
  }, layoutGateMaxHoldMs);
  layoutGateTimer?.unref?.();
}

function startLayoutGateCycle() {
  clearLayoutGateFailure();
  if (!layoutGateEnabled || layoutGateManuallyBypassed || ended) return;

  layoutGateCycle += 1;
  setLayoutGateActive(true);
  // A sticky failure owns the card copy, but never the reveal. Do not repaint it as a checking
  // card, and do arm a fresh timer for reloads that happen while the sticky card is present.
  if (!layoutGateFailureSticky) setLayoutGateCard("checking");
  armLayoutGateTimer();
}

// The gate only waits for the artifact's fonts and first painted frame (`lavish:revealReady`).
// The layout audit runs after the reveal and only feeds the passive inbox, so its geometry and
// hydration waits never hold the reviewer (upstream #370). A completed pass still reveals, as a
// fallback for a reveal-ready signal that lost a token race, and never holds the artifact hostage
// pending an agent repair: findings are the user's to triage.
function handleLayoutGatePass() {
  if (ended || !layoutGateVisible) return;
  revealLayoutGate();
}

function initializeLayoutGate() {
  if (layoutGateEscape?.isManuallyBypassed?.()) layoutGateManuallyBypassed = true;
  if (!layoutGateEnabled) {
    setLayoutGateActive(false);
    return;
  }

  if (layoutGateAction) layoutGateAction.onclick = () => forceRevealLayoutGate("manual");
  if (layoutGateBypass) layoutGateBypass.onclick = () => forceRevealLayoutGate("manual");
  startLayoutGateCycle();
}

// ---------------------------------------------------------------------------
// Passive layout-warning inbox
// ---------------------------------------------------------------------------

async function submitLayoutDiagnostics(pass) {
  const response = await fetch("/api/" + key + "/layout-diagnostics", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      complete: pass?.complete !== false,
      target_presence_complete: pass?.targetPresenceComplete === true,
      artifact_revision: Number(pass?.artifactRevision) || 0,
      artifact_load_token: String(pass?.artifactLoadToken || artifactLoadToken),
      artifact_pass_sequence: Number(pass?.artifactPassSequence) || 0,
      viewport_width: Number(pass?.viewportWidth) || 0,
      findings: normalizeLayoutFindings(pass?.findings),
    }),
  });
  if (!response.ok) throw new Error("failed to submit layout diagnostics");
  return response.json();
}

async function reportArtifactFailures(failures, loadToken = artifactLoadToken) {
  if (loadToken !== artifactLoadToken) return;
  await fetch("/api/" + key + "/artifact-failures", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ failures, artifact_load_token: loadToken, artifact_revision: artifactLoadRevision }),
  });
}

// The narrow fatal probe. A healthy artifact boots its SDK and starts talking within seconds; if
// nothing ever arrives we ask the server whether the document is servable at all. Probing only on
// silence keeps the normal path to a single artifact request, and a non-OK answer is the one
// signal that separates "the review is unusable" from "the review has layout problems".
function armArtifactAvailabilityProbe(loadToken = artifactLoadToken) {
  clearTimeout(artifactSilenceTimer);
  artifactSilenceTimer = setTimeout(() => {
    if (loadToken !== artifactLoadToken) return;
    probeArtifactAvailability(loadToken).catch(() => {});
  }, ARTIFACT_SILENCE_PROBE_MS);
  artifactSilenceTimer?.unref?.();
}

function artifactProbeSrc() {
  const separator = artifactSrc.includes("?") ? "&" : "?";
  return (
    artifactSrc +
    separator +
    "probe=1&artifact_revision=" +
    encodeURIComponent(artifactLoadRevision) +
    "&artifact_load_token=" +
    encodeURIComponent(artifactLoadToken)
  );
}

async function probeArtifactAvailability(loadToken) {
  if (loadToken !== artifactLoadToken) return;
  try {
    const response = await fetch(artifactProbeSrc(), { cache: "no-store" });
    if (loadToken !== artifactLoadToken) return;
    if (response.status === 409) return;
    if (response.ok) {
      showArtifactSilentNotice(loadToken);
      return;
    }
    await reportArtifactFailures(
      [{ kind: "artifact-unavailable", detail: "the artifact document responded with HTTP " + response.status }],
      loadToken,
    );
  } catch {
    // A transient fetch failure is uncertainty, not proof - stay silent.
  }
}

// The server has the document but the frame never spoke, so the browser refused or stalled it.
// Claude's built-in browser does this: its loopback guard cancels every request from an opaque
// origin, including the sandboxed frame itself. This is local to the reviewer, so it must not go
// through artifact-failures and wake poll. It lives in the frame, not on the layout gate, because
// the gate's bounded hold would retire the card and leave the empty frame unexplained.
function showArtifactSilentNotice(loadToken) {
  if (ended || loadToken !== artifactLoadToken || artifactSpokeToken === loadToken) return;
  if (artifactSilentCopy) {
    artifactSilentCopy.textContent = String(navigator.userAgent || "").includes("Claude/")
      ? "Claude's built-in browser blocks the sandboxed frame Folio uses. Open this link in Chrome or another browser."
      : "The server has this page, but this browser did not load it. Open this link in another browser, or check extensions that block local pages.";
  }
  if (artifactSilentUrl) artifactSilentUrl.textContent = location.href;
  if (artifactSilentNotice) artifactSilentNotice.hidden = false;
  if (!layoutGateFailureActive) revealLayoutGate();
}

function hideArtifactSilentNotice() {
  if (artifactSilentNotice) artifactSilentNotice.hidden = true;
}

function activeWarnings() {
  return layoutWarnings.filter((warning) => warning && warning.active);
}

function pendingLayoutWarningIds() {
  const ids = new Set();
  for (const prompt of queued) {
    if (prompt?.tag !== "layout-warnings" || prompt.target?.type !== "layout-warnings") continue;
    for (const warning of Array.isArray(prompt.target.warnings) ? prompt.target.warnings : []) {
      if (warning?.id) ids.add(String(warning.id));
    }
  }
  return ids;
}

function setLayoutWarnings(next) {
  layoutWarnings = Array.isArray(next) ? next : [];
  // Selections only ever reference warnings the user may still act on.
  const pending = pendingLayoutWarningIds();
  const selectable = new Set(
    layoutWarnings.filter((warning) => warning.selectable && !pending.has(warning.id)).map((warning) => warning.id),
  );
  for (const id of [...selectedWarningIds]) {
    if (!selectable.has(id)) selectedWarningIds.delete(id);
  }
  persistWarningSelection();
  renderWarnings();
}

function persistWarningSelection() {
  saveJsonState(warningSelectionStorageKey, [...selectedWarningIds]);
}

function warningRelativeTime(value) {
  const at = Date.parse(String(value || ""));
  if (!Number.isFinite(at)) return "";
  const seconds = Math.max(0, Math.round((Date.now() - at) / 1000));
  if (seconds < 45) return "just now";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return minutes + "m ago";
  const hours = Math.round(minutes / 60);
  if (hours < 24) return hours + "h ago";
  return Math.round(hours / 24) + "d ago";
}

function createWarningChip(text, extraClass) {
  const chip = document.createElement("span");
  chip.className = "warning-chip" + (extraClass ? " " + extraClass : "");
  chip.textContent = text;
  return chip;
}

function createWarningRow(warning) {
  const row = document.createElement("div");
  row.className = "warning-row" + (warning.outstanding ? " is-outstanding" : "");
  row.dataset.warningId = warning.id;
  const pending = pendingLayoutWarningIds().has(warning.id);
  const selectable = warning.selectable && !pending;
  const unavailableLabel = pending ? "is queued to send" : "is already queued for a fix";
  const statusLabel = pending ? "Queued for send" : warning.status_label;

  const checkbox = document.createElement("input");
  checkbox.type = "checkbox";
  checkbox.className = "warning-select";
  checkbox.checked = selectable && selectedWarningIds.has(warning.id);
  checkbox.disabled = !selectable;
  checkbox.setAttribute(
    "aria-label",
    selectable
      ? "Select " + warning.title + " on " + warning.viewport_label
      : warning.title + " on " + warning.viewport_label + " " + unavailableLabel,
  );
  checkbox.addEventListener("change", () => {
    if (checkbox.checked) selectedWarningIds.add(warning.id);
    else selectedWarningIds.delete(warning.id);
    persistWarningSelection();
    updateWarningSelectionState();
  });
  row.appendChild(checkbox);

  const body = document.createElement("div");
  body.className = "warning-body";

  const title = document.createElement("div");
  title.className = "warning-title";
  title.textContent = warning.title;
  body.appendChild(title);

  const explanation = document.createElement("p");
  explanation.className = "warning-explanation";
  explanation.textContent = warning.explanation;
  body.appendChild(explanation);

  const meta = document.createElement("div");
  meta.className = "warning-meta";
  meta.appendChild(createWarningChip("Severe", "severity"));
  meta.appendChild(createWarningChip(statusLabel, "status-" + warning.status));
  meta.appendChild(createWarningChip(warning.viewport_label + " · " + warning.viewport_width + "px"));
  const seen = warningRelativeTime(warning.last_seen_at);
  if (seen) meta.appendChild(createWarningChip("Seen " + seen));
  body.appendChild(meta);

  const target = document.createElement("code");
  target.className = "warning-target";
  target.textContent = warning.selector || "(whole page)";
  body.appendChild(target);

  const actions = document.createElement("div");
  actions.className = "warning-actions";
  if (warning.selector) {
    const reveal = document.createElement("button");
    reveal.type = "button";
    reveal.className = "warning-action";
    reveal.textContent = "Reveal";
    reveal.setAttribute("aria-label", "Reveal " + warning.title + " in the artifact");
    reveal.addEventListener("click", () => revealWarning(warning));
    actions.appendChild(reveal);
  }
  const dismiss = document.createElement("button");
  dismiss.type = "button";
  dismiss.className = "warning-action";
  dismiss.textContent = "Dismiss";
  dismiss.disabled = !selectable;
  dismiss.setAttribute(
    "aria-label",
    selectable
      ? "Dismiss " + warning.title + " for this artifact revision"
      : warning.title + " cannot be dismissed while " + (pending ? "queued to send" : "a fix is queued"),
  );
  dismiss.addEventListener("click", () => dismissWarning(warning.id));
  actions.appendChild(dismiss);
  body.appendChild(actions);

  row.appendChild(body);
  return row;
}

function renderWarnings() {
  if (!warningsWrap) return;
  const pending = pendingLayoutWarningIds();
  let selectionChanged = false;
  for (const id of [...selectedWarningIds]) {
    if (pending.has(id)) {
      selectedWarningIds.delete(id);
      selectionChanged = true;
    }
  }
  if (selectionChanged) persistWarningSelection();
  const active = activeWarnings();
  const count = active.length;

  warningsWrap.hidden = count === 0 || ended;
  if (warningsWrap.hidden && warningsDrawerOpen) setWarningsDrawerOpen(false);
  warningsCount.textContent = String(count);
  warningsButton.setAttribute(
    "aria-label",
    count === 1 ? "1 unresolved layout issue" : count + " unresolved layout issues",
  );

  const outstanding = active.filter((warning) => warning.outstanding).length;
  warningsSummary.textContent =
    (count === 1 ? "1 unresolved issue" : count + " unresolved issues") +
    (outstanding > 0 ? " · " + outstanding + " already queued for a fix" : "");

  warningsList.replaceChildren();
  if (count === 0) {
    const empty = document.createElement("p");
    empty.className = "warnings-empty";
    empty.textContent = "No unresolved layout issues.";
    warningsList.appendChild(empty);
  } else {
    for (const warning of active) warningsList.appendChild(createWarningRow(warning));
  }
  updateWarningSelectionState();
}

function updateWarningSelectionState() {
  const pending = pendingLayoutWarningIds();
  const selectable = activeWarnings().filter((warning) => warning.selectable && !pending.has(warning.id));
  const selectedCount = selectable.filter((warning) => selectedWarningIds.has(warning.id)).length;
  warningsSelectAll.disabled = selectable.length === 0;
  // Default selection is never "everything": Select all is an explicit action.
  warningsSelectAll.checked = selectable.length > 0 && selectedCount === selectable.length;
  warningsSelectAll.indeterminate = selectedCount > 0 && selectedCount < selectable.length;
  warningsSelected.textContent = selectedCount === 0 ? "None selected" : selectedCount + " selected";
  warningsQueueButton.disabled = selectedCount === 0 || ended || terminalSubmission !== null;
}

function toggleSelectAllWarnings() {
  const pending = pendingLayoutWarningIds();
  const selectable = activeWarnings().filter((warning) => warning.selectable && !pending.has(warning.id));
  const shouldSelect = warningsSelectAll.checked;
  for (const warning of selectable) {
    if (shouldSelect) selectedWarningIds.add(warning.id);
    else selectedWarningIds.delete(warning.id);
  }
  persistWarningSelection();
  renderWarnings();
}

function setWarningsDrawerOpen(open) {
  warningsDrawerOpen = open && !ended;
  warningsDrawer.hidden = !warningsDrawerOpen;
  warningsButton.setAttribute("aria-expanded", String(warningsDrawerOpen));
  if (warningsDrawerOpen) {
    closeMenus();
    warningsSelectAll.focus();
  }
}

function toggleWarningsDrawer() {
  setWarningsDrawerOpen(warningsDrawer.hidden);
}

function closeWarningsDrawer({ restoreFocus = false } = {}) {
  if (!warningsDrawerOpen) return;
  setWarningsDrawerOpen(false);
  if (restoreFocus) warningsButton.focus();
}

function revealWarning(warning) {
  postToFrame({ type: "lavish:revealElement", selector: warning.selector });
}

// ---------------------------------------------------------------------------
// Revision legend
//
// The agent declares what it changed in the artifact HTML itself (a
// `data-lavish-revisions` registry plus `data-lavish-revision` marks); the SDK
// reads it and posts it here. The legend lives entirely in the chrome, so the
// served artifact still matches the file on disk - Folio never paints the
// change indicator into the page. Reveal borrows the same transient marker the
// layout-issues drawer uses, and only when the reader asks for it.

// The payload crosses postMessage from a sandboxed frame rendering author
// content, so it is untrusted here whatever built it. These bound what is
// examined, not what is accepted: capping accepted rows alone would let a
// registry of ten thousand records walk the whole array on the chrome's main
// thread before yielding its handful of rows.
// Server-owned, injected into the session JSON from src/artifact-revisions.js.
// The swatch is presentation the chrome owes the reader, not something the
// artifact gets a say in, so nothing about it is read from the message.
const REVISION_PALETTE = (Array.isArray(sessionData.revisionPalette) ? sessionData.revisionPalette : []).filter(
  (entry) => entry && /^#[0-9a-fA-F]{6}$/.test(String(entry.hex)),
);
const REVISION_LIMITS = {
  // Derived from the server-injected palette (src/artifact-revisions.js) rather than a
  // second hardcoded number, so the two can never drift; falls back to 6 only if the
  // palette itself came through empty.
  entries: REVISION_PALETTE.length > 0 ? REVISION_PALETTE.length : 6,
  rawEntries: 256,
  marks: 200,
  rawMarks: 2000,
  id: 60,
  label: 80,
  summary: 400,
  timestamp: 40,
  excerpt: 120,
  selector: 400,
};
const REVISION_BORDER_STYLES = ["solid", "dashed", "dotted", "double"];

/** @type {any[]} */
let revisionEntries = [];
/** @type {any[]} */
let revisionMarks = [];
/** @type {Map<string, number>} */
const revisionRevealCursor = new Map();
let revisionsDrawerOpen = false;

// Display-only fields. Anything the legend merely shows can be shortened.
function revisionText(value, max) {
  if (typeof value !== "string" && typeof value !== "number") return "";
  const text = String(value).trim();
  return text.length > max ? text.slice(0, max) : text;
}

// Identity fields, mirroring `exactRevisionText` in src/artifact-revisions.js.
// The message is untrusted here, so shortening an id or a selector is worse
// than dropping it: two distinct overlong ids collapse into one legend row, and
// the first 400 characters of a long selector are a different valid selector
// that Reveal would resolve to some other block.
function revisionExact(value, max) {
  if (typeof value !== "string" && typeof value !== "number") return "";
  const text = String(value).trim();
  return text.length > 0 && text.length <= max ? text : "";
}

function revisionPatternFill(pattern) {
  if (pattern === "diagonal") return "repeating-linear-gradient(45deg, currentColor 0 2px, transparent 2px 5px)";
  if (pattern === "dots") return "radial-gradient(currentColor 1px, transparent 1px)";
  return "";
}

// The swatch for a revision's position in the registry. Position is the only
// thing the artifact influences, and it cannot repeat one: ids are deduplicated
// before this runs, so each accepted revision gets a distinct index and
// therefore a distinct swatch.
function revisionPresentation(index) {
  const entry = REVISION_PALETTE.length > 0 ? REVISION_PALETTE[index % REVISION_PALETTE.length] : null;
  return {
    color: entry ? String(entry.hex) : "#0072b2",
    borderStyle: REVISION_BORDER_STYLES.includes(String(entry && entry.borderStyle))
      ? String(entry.borderStyle)
      : "solid",
    pattern: revisionPatternFill(entry && entry.pattern),
  };
}

// Only text crosses from the artifact into the legend, and it crosses as
// textContent. Nothing the message carries reaches a style property.
function normalizeRevisionMessage(msg) {
  const rawRevisions = Array.isArray(msg && msg.revisions) ? msg.revisions : [];
  const revisions = [];
  const byId = new Map();
  let examined = 0;
  for (const raw of rawRevisions) {
    if (examined >= REVISION_LIMITS.rawEntries || revisions.length >= REVISION_LIMITS.entries) break;
    examined += 1;
    if (!raw || typeof raw !== "object") continue;
    const id = revisionExact(raw.id, REVISION_LIMITS.id);
    if (!id || /\s/.test(id) || byId.has(id)) continue;
    const entry = {
      id,
      label: revisionText(raw.label, REVISION_LIMITS.label) || id,
      timestamp: revisionText(raw.timestamp, REVISION_LIMITS.timestamp),
      summary: revisionText(raw.summary, REVISION_LIMITS.summary),
      ...revisionPresentation(revisions.length),
      marks: [],
    };
    byId.set(id, entry);
    revisions.push(entry);
  }

  const rawMarks = Array.isArray(msg && msg.marks) ? msg.marks : [];
  const marks = [];
  examined = 0;
  for (const raw of rawMarks) {
    if (examined >= REVISION_LIMITS.rawMarks || marks.length >= REVISION_LIMITS.marks) break;
    examined += 1;
    if (!raw || typeof raw !== "object") continue;
    const revisionId = revisionExact(raw.revision_id, REVISION_LIMITS.id);
    const selector = revisionExact(raw.selector, REVISION_LIMITS.selector);
    const owner = byId.get(revisionId);
    if (!owner || !selector) continue;
    const mark = {
      revisionId,
      selector,
      tag: revisionText(raw.tag, 40).toLowerCase(),
      excerpt: revisionText(raw.excerpt, REVISION_LIMITS.excerpt),
    };
    owner.marks.push(mark);
    marks.push(mark);
  }

  return { revisions, marks };
}

function resetRevisionLegend() {
  revisionEntries = [];
  revisionMarks = [];
  revisionRevealCursor.clear();
  renderRevisionLegend();
}

function applyRevisionMessage(msg) {
  const normalized = normalizeRevisionMessage(msg);
  revisionEntries = normalized.revisions;
  revisionMarks = normalized.marks;
  for (const id of [...revisionRevealCursor.keys()]) {
    if (!revisionEntries.some((entry) => entry.id === id)) revisionRevealCursor.delete(id);
  }
  renderRevisionLegend();
}

function revisionMarkSummary(entry) {
  if (entry.marks.length === 0) return "no marked blocks";
  return entry.marks.length === 1 ? "1 marked block" : entry.marks.length + " marked blocks";
}

function buildRevisionRow(entry) {
  const row = document.createElement("div");
  row.className = "revision-row";

  const swatch = document.createElement("span");
  swatch.className = "revision-swatch";
  swatch.setAttribute("aria-hidden", "true");
  swatch.style.color = entry.color;
  swatch.style.borderColor = entry.color;
  swatch.style.borderStyle = entry.borderStyle;
  if (entry.pattern) swatch.style.backgroundImage = entry.pattern;
  row.appendChild(swatch);

  const body = document.createElement("div");
  body.className = "revision-body";

  const head = document.createElement("div");
  head.className = "revision-head";
  const label = document.createElement("span");
  label.className = "revision-label";
  label.textContent = entry.label;
  head.appendChild(label);
  if (entry.timestamp) {
    const time = document.createElement("span");
    time.className = "revision-time";
    time.textContent = entry.timestamp;
    head.appendChild(time);
  }
  body.appendChild(head);

  if (entry.summary) {
    const summary = document.createElement("p");
    summary.className = "revision-summary";
    summary.textContent = entry.summary;
    body.appendChild(summary);
  }

  const foot = document.createElement("div");
  foot.className = "revision-foot";
  const count = document.createElement("span");
  count.className = "revision-marks";
  count.textContent = revisionMarkSummary(entry);
  foot.appendChild(count);
  if (entry.marks.length > 0) {
    const reveal = document.createElement("button");
    reveal.type = "button";
    reveal.className = "revision-reveal";
    const position = (revisionRevealCursor.get(entry.id) || 0) % entry.marks.length;
    reveal.textContent = entry.marks.length === 1 ? "Reveal" : "Reveal " + (position + 1) + "/" + entry.marks.length;
    reveal.setAttribute("aria-label", "Reveal the next block changed in " + entry.label);
    // Bound per row rather than delegated from the list: the rows are rebuilt
    // on every render anyway, so there is no listener to accumulate, and the
    // button carries the revision it belongs to without a data attribute round
    // trip through the DOM.
    reveal.onclick = () => revealNextRevisionMark(entry.id);
    foot.appendChild(reveal);
  }
  body.appendChild(foot);

  row.appendChild(body);
  return row;
}

function renderRevisionLegend() {
  if (!revisionsWrap) return;
  const count = revisionEntries.length;
  revisionsWrap.hidden = count === 0 || ended;
  if (revisionsWrap.hidden && revisionsDrawerOpen) setRevisionsDrawerOpen(false);
  revisionsCount.textContent = String(count);
  // The button's name is its visible text ("Revisions 3"): a separate aria-label read the count
  // first and broke WCAG 2.5.3 (label in name), so none is set.
  revisionsSummary.textContent =
    (count === 1 ? "1 revision" : count + " revisions") +
    " · " +
    (revisionMarks.length === 1 ? "1 marked block" : revisionMarks.length + " marked blocks");

  revisionsList.replaceChildren(...revisionEntries.map(buildRevisionRow));
}

function setRevisionsDrawerOpen(open) {
  revisionsDrawerOpen = open && !ended;
  revisionsDrawer.hidden = !revisionsDrawerOpen;
  revisionsButton.setAttribute("aria-expanded", String(revisionsDrawerOpen));
  if (revisionsDrawerOpen) closeMenus();
}

function closeRevisionsDrawer({ restoreFocus = false } = {}) {
  if (!revisionsDrawerOpen) return;
  setRevisionsDrawerOpen(false);
  if (restoreFocus) revisionsButton.focus();
}

// Step through a revision's marked blocks one at a time. The existing reveal
// path flashes one element and clears the previous marker, so a revision that
// touched several blocks is walked rather than lit up all at once.
function revealNextRevisionMark(id) {
  const entry = revisionEntries.find((candidate) => candidate.id === id);
  if (!entry || entry.marks.length === 0) return;
  const position = (revisionRevealCursor.get(id) || 0) % entry.marks.length;
  postToFrame({ type: "lavish:revealElement", selector: entry.marks[position].selector });
  revisionRevealCursor.set(id, (position + 1) % entry.marks.length);
  renderRevisionLegend();
}

async function dismissWarning(id) {
  try {
    const response = await fetch("/api/" + key + "/layout-warnings/dismiss", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id }),
    });
    if (!response.ok) throw new Error("failed to dismiss layout warning");
    const data = await response.json();
    if (Array.isArray(data.warnings)) setLayoutWarnings(data.warnings);
  } catch {
    // Leave the warning in place - a failed dismissal must never look like a resolution.
  }
}

// One queued batch = one ordinary queued prompt. The CLI cannot tell it apart from any other
// feedback, which is exactly the point: no parallel agent protocol.
async function queueSelectedWarningFixes() {
  const preparation = beginFeedbackPreparation();
  if (!preparation) return;
  const ids = [...selectedWarningIds];
  if (ids.length === 0) {
    preparation.finish(true);
    return;
  }
  warningsQueueButton.disabled = true;
  let succeeded = false;
  try {
    const response = await fetch("/api/" + key + "/layout-warnings/queue", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ids }),
    });
    if (!response.ok) throw new Error("failed to queue layout warning fixes");
    const data = await response.json();
    if (data.prompt) {
      if (
        !enqueuePrompt(
          {
            uid: "",
            prompt: data.prompt.prompt,
            selector: "",
            tag: "layout-warnings",
            text: data.prompt.text,
            target: data.prompt.target,
          },
          preparation,
        )
      )
        throw new Error("failed to retain layout warning fixes");
    }
    selectedWarningIds.clear();
    persistWarningSelection();
    if (Array.isArray(data.warnings)) setLayoutWarnings(data.warnings);
    closeWarningsDrawer({ restoreFocus: true });
    clearPreparationFailure("layout-warnings");
    succeeded = true;
  } catch {
    showPersistentSendFailure(
      "Could not prepare the selected layout fixes. Review the current issues and try again.",
      false,
      { kind: "preparation", operation: preparation, preparationType: "layout-warnings" },
    );
    updateWarningSelectionState();
  } finally {
    preparation.finish(succeeded);
  }
}

async function refreshLayoutWarnings() {
  try {
    const response = await fetch("/api/" + key + "/layout-warnings");
    if (!response.ok) return;
    const data = await response.json();
    if (Array.isArray(data.warnings)) setLayoutWarnings(data.warnings);
  } catch {
    // Keep whatever the chrome already has; never clear on a failed refresh.
  }
}

async function endSession(terminal = null) {
  if (ended || (terminalSubmission && terminal !== terminalSubmission)) return;
  const response = await fetch("/api/" + key + "/end", { method: "POST" });
  if (!response.ok) throw new Error("failed to end session");
  markSessionEnded();
}

function markSessionEnded() {
  if (ended) return;
  ended = true;
  pendingAcknowledgements.clear();
  clearSendAcknowledgementWarning();
  terminalSubmission = null;
  persistTerminalReservation(false);
  cancelArtifactLoadRecovery();
  closeMenus();
  closeShareDialog();
  closeWarningsDrawer();
  renderWarnings();
  closeRevisionsDrawer();
  renderRevisionLegend();
  closeWhiteboard();
  annotationSwitch.disabled = true;
  // Annotation goes off in the artifact below, so the switch must not keep showing "on".
  annotationSwitch.setAttribute("aria-pressed", "false");
  moreButton.disabled = true;
  chatInput.disabled = true;
  updateSendState();
  applySheetState();
  if (presenceBanner) presenceBanner.hidden = true;
  if (handoffBanner) handoffBanner.hidden = true;
  if (outdatedBanner) outdatedBanner.hidden = true;
  if (!sendHint.hidden) retireEndWarning();
  // What this tab holds stays readable (and copyable); the ended page takes no further drafts.
  clearTimeout(draftSaveTimer);
  draftSaveTimer = undefined;
  showDraftSaveFailed(false);
  hideArtifactSilentNotice();
  layoutGateManuallyBypassed = true;
  layoutGateFailureSticky = false;
  revealLayoutGate();
  layoutGateEscape?.end?.();
  postToFrame({ type: "lavish:setAnnotationMode", enabled: false });
  endedOverlay.appendChild(endedToggle);
  setEndedReading(false);
  endedOverlay.hidden = false;
  // Threads stay readable; Reply and any open Reply box go.
  for (const noteId of noteBubbles.keys()) renderNoteBubble(noteId);
  renderAgentSession();
}

// Built here, not served: the control exists only once a session has ended. It is one button in
// both states, so keyboard focus stays on it while the card goes and comes back.
const endedToggle = document.createElement("button");
endedToggle.type = "button";
endedToggle.id = "endedToggle";
endedToggle.className = "ended-toggle";
endedToggle.onclick = () => {
  endedDropNotice = false;
  endedToggle.removeAttribute("aria-describedby");
  setEndedReading(!endedReading);
};

// Folio: with the card tucked away the page's own controls work again, and one that queues a
// prompt gets nothing queued. Dropping it silently reads as a broken button. The composer's hints
// are inert once a session has ended, so the ended card comes back with the reason on its status
// line, and focus goes to the one control in reach, described by that line so a screen reader
// says it with the button (a status region shown and filled in the same tick may stay silent).
function showEndedDropNotice() {
  endedDropNotice = true;
  setEndedReading(false);
  endedToggle.setAttribute("aria-describedby", "endedNote");
  endedToggle.focus();
}

function setEndedReading(reading) {
  endedReading = ended && Boolean(reading);
  endedOverlay.classList.toggle("is-reading", endedReading);
  endedToggle.textContent = endedReading ? "Session ended · Show details" : "Read the page";
  endedToggle.setAttribute("aria-expanded", String(!endedReading));
  // Reading only un-inerts the artifact and the conversation; every send control stays off.
  applySheetState();
  render();
}

function copyFilePath() {
  copyText(filePath);
  copyHint.classList.add("copied");
  copyHintText.textContent = "Copied";
  clearTimeout(copyHintTimer);
  copyHintTimer = setTimeout(() => {
    copyHint.classList.remove("copied");
    copyHintText.textContent = "Copy";
  }, 1600);
}

function copyDomSnapshot() {
  closeMenus();
  requestSnapshot("copy");
}

function exportFileName() {
  const base = (filePath.split(/[\\/]/).pop() || "artifact.html").replace(/\.html?$/i, "");
  return (base || "artifact") + ".export.html";
}

function setExportLabel(text) {
  const label = exportArtifactButton.querySelector("span");
  if (label) label.textContent = text;
}

function unresolvedAssetText(count) {
  return count === 1 ? "1 unresolved asset" : `${count} unresolved assets`;
}

function noticeText(count) {
  return count === 1 ? "1 notice" : `${count} notices`;
}

function exportWarningText(unresolvedCount, noticeCount) {
  if (unresolvedCount > 0 && noticeCount > 0) {
    return `${unresolvedAssetText(unresolvedCount)} and ${noticeText(noticeCount)}`;
  }
  if (unresolvedCount > 0) return unresolvedAssetText(unresolvedCount);
  return noticeText(noticeCount);
}

async function exportArtifact() {
  // The bundle inlines local assets server-side, so it can take a moment - keep the menu open
  // and narrate progress in place instead of closing it and leaving the user with no feedback.
  exportArtifactButton.disabled = true;
  setExportLabel("Exporting...");
  try {
    const response = await fetch("/api/" + key + "/export");
    if (!response.ok) throw new Error("export failed");
    const warningCount = Number(response.headers.get("x-lavish-export-warning-count") || "0");
    const noticeCount = Number(response.headers.get("x-lavish-export-notice-count") || "0");
    const blob = await response.blob();
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = exportFileName();
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
    if (warningCount > 0 || noticeCount > 0) {
      setExportLabel(`Exported with ${exportWarningText(warningCount, noticeCount)}`);
    } else {
      setExportLabel("Export standalone HTML");
      closeMenus();
    }
  } catch {
    setExportLabel("Export failed - retry");
  } finally {
    exportArtifactButton.disabled = false;
  }
}

// ONE owner for the whole result panel. Every path that renders an outcome - dialog open, a
// successful publish, a retry after any failure, an indeterminate report, an incomplete 200 -
// routes through here, because a row shown or hidden by one path and reset by another is how a
// retry after a failed publish came to display "Published" with the once-only update_key still
// hidden. Each row is derived from the value it would show, so nothing can be half-rendered.
function renderShareResult({ url = "", siteId = "", password = "", updateKey = "" } = {}) {
  shareUrlInput.value = url;
  shareUrlResult.hidden = !url;
  // A self-hosted backend may not return one, and an empty box with a copy button is worse than
  // no row. Never derive it from the URL: that shape belongs to the backend, not Folio.
  shareSiteIdInput.value = siteId;
  shareSiteIdResult.hidden = !siteId;
  sharePasswordOutput.value = password;
  sharePasswordResult.hidden = !password;
  shareUpdateKeyInput.value = updateKey;
  shareUpdateKeyResult.hidden = !updateKey;
  // The note's own copy tells the user to republish with `--site <site id> --update-key <key>`,
  // so it may only appear when BOTH halves of that credential are on screen. An update key with
  // no usable site id cannot update anything, and the status line says so instead.
  shareUpdateKeyNote.hidden = !(updateKey && siteId);
  shareResult.hidden = !(url || siteId || password || updateKey);
  // Returned so every sentence in the status line is derived from what was actually rendered.
  // Copy stamped from the request instead has promised rows the panel does not contain.
  return { url, siteId, password, updateKey };
}

// Wording shared with the CLI's next_step for the same condition, so the two surfaces cannot
// drift into describing the same dead end differently.
const NO_SITE_ID_WARNING =
  " The host did not return a site id Folio can use, and --site is half the republish credential, so this page can NEVER be republished or unpublished even though its update key is in hand.";

// What the page is gated behind, said only in terms of what the panel can show. A password the
// user typed is never echoed by the server, so pointing at a row that was not rendered is the
// same confidently-wrong sentence this feature exists to avoid.
function publishedVisibilityText(isPublic, rendered, publicText) {
  if (isPublic) return publicText;
  return rendered.password ? "behind the password below" : "behind the password you supplied";
}

// The publish dialog is modal: Tab must not walk into the top bar and review behind its scrim.
function setShareDialogBackdropInert(inert) {
  for (const selector of [".bar", ".layout"]) {
    const region = /** @type {HTMLElement | null} */ (document.querySelector(selector));
    if (region) region.inert = inert;
  }
}

function openShareDialog() {
  closeMenus();
  shareDialog.hidden = false;
  setShareDialogBackdropInert(true);
  shareStatus.textContent = "";
  shareStatus.classList.remove("error");
  renderShareResult();
  shareGenerateInput.checked = false;
  sharePasswordInput.value = "";
  syncSharePasswordInput();
  sharePasswordInput.focus();
}

// A generated password and a typed one are the same field to the server, so the checkbox owns
// the input rather than the two racing to decide what gets published.
function syncSharePasswordInput() {
  const generating = shareGenerateInput.checked;
  sharePasswordInput.disabled = generating;
  sharePasswordInput.placeholder = generating
    ? "Folio will generate one when you publish"
    : "Leave blank for a public page";
  if (generating) sharePasswordInput.value = "";
}

function closeShareDialog() {
  shareDialog.hidden = true;
  setShareDialogBackdropInert(false);
}

async function copyToButton(value, button, label) {
  await copyText(value);
  button.textContent = "Copied";
  setTimeout(() => {
    button.textContent = label;
  }, 1200);
}

function reportIndeterminatePublish(data) {
  const rendered = renderShareResult({ password: data.password || "" });
  shareStatus.classList.add("error");
  const reason = data.error ? data.error + " " : "";
  const visibility = publishedVisibilityText(data.public, rendered, "PUBLIC - anyone with the link could read it");
  shareStatus.textContent =
    reason +
    (shareSelfHosted
      ? "Your share server may or may not have published this page, so treat the outcome as unknown. If it did publish, the page is live "
      : "ht-ml.app may or may not have published this page, so treat the outcome as unknown. If it did publish, the page is live ") +
    visibility +
    ", and its URL and update key were lost with the failed response, so it can never be republished or unpublished. Publishing again creates a SECOND page rather than replacing it." +
    (rendered.password ? " Copy the password now - it is shown once here and Folio does not store it." : "");
}

// An incomplete 200 is NOT an unknown outcome: the host answered, so the page landed. Whatever
// fields did arrive are rendered, because a url with no update_key names a live, public-by-default
// page whose only write credential is gone - and saying "may or may not" there would throw away
// the address Folio is holding.
function reportIncompletePublish(data) {
  const rendered = renderShareResult({
    url: data.url || "",
    siteId: data.site_id || "",
    password: data.password || "",
    updateKey: data.update_key || "",
  });
  shareStatus.classList.add("error");
  const visibility = publishedVisibilityText(data.public, rendered, "PUBLIC - anyone with the link can read it");
  const updateKeyNote = !rendered.updateKey
    ? shareSelfHosted
      ? "No update key came back, and your share server issues one only once, so this page can never be republished or unpublished. "
      : "No update key came back, and ht-ml.app issues one only once and has no delete, so this page can never be republished or unpublished. "
    : rendered.siteId
      ? "Copy the update key below - it is issued once. "
      : "Copy the update key below - it is issued once, though" + NO_SITE_ID_WARNING.slice(1) + " ";
  shareStatus.textContent =
    (shareSelfHosted
      ? "Your share server accepted this publish, so the page IS live and "
      : "ht-ml.app accepted this publish, so the page IS live and ") +
    visibility +
    ", but its response was malformed and Folio could not read the whole result back. " +
    (rendered.url ? "Its address is below. " : "The response carried no URL, so Folio cannot show the address. ") +
    updateKeyNote +
    "Publishing again creates a SECOND page rather than replacing it." +
    (rendered.password ? " Copy the password now - it is shown once here and Folio does not store it." : "");
}

async function publishShare(event) {
  event.preventDefault();
  sharePublishButton.disabled = true;
  shareStatus.classList.remove("error");
  shareStatus.textContent = shareSelfHosted ? "Publishing to your share server..." : "Publishing to ht-ml.app...";
  renderShareResult();
  const generating = shareGenerateInput.checked;
  const password = generating ? "" : sharePasswordInput.value.trim();
  const passwordProtected = generating || Boolean(password);
  try {
    const response = await fetch("/api/" + key + "/share", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        ...(generating ? { generate_password: true } : password ? { password } : {}),
        destination: sessionData.shareDestination,
      }),
    });
    const data = await response.json();
    if (!response.ok) {
      // Only a host rejection proves nothing was published. On anything else the page may already
      // be live, and a password minted for this request is the one thing that could still open it,
      // so it is shown here rather than dying with the failed response.
      if (data.outcome === "published-incomplete") {
        reportIncompletePublish(data);
        return;
      }
      if (data.outcome === "indeterminate") {
        reportIndeterminatePublish(data);
        return;
      }
      throw new Error(data.error || "publish failed");
    }
    const rendered = renderShareResult({
      url: data.url || "",
      siteId: data.site_id || "",
      password: data.password || "",
      updateKey: data.update_key || "",
    });
    const unresolvedAssets = Array.isArray(data.unresolved_local_assets) ? data.unresolved_local_assets : [];
    const notices = Array.isArray(data.notices) ? data.notices : [];
    const warningCount = unresolvedAssets.length;
    const noticeCount = notices.length;
    const noticeSummary = noticeCount ? noticeText(noticeCount) : "";
    shareStatus.textContent =
      warningCount > 0
        ? `Published with ${warningCount === 1 ? "1 unresolved local asset" : `${warningCount} unresolved local assets`}${noticeSummary ? ` and ${noticeSummary}` : ""}.${passwordProtected ? " This page is PASSWORD-PROTECTED; viewers also need the password." : ""}`
        : noticeCount > 0
          ? `Published with ${noticeSummary}.${passwordProtected ? " This page is PASSWORD-PROTECTED; viewers also need the password." : ""}`
          : passwordProtected
            ? "Published. This page is PASSWORD-PROTECTED; viewers also need the password."
            : "Published. Anyone with the link can view this page.";
    if (rendered.updateKey && !rendered.siteId) shareStatus.textContent += NO_SITE_ID_WARNING;
    if (rendered.password) {
      shareStatus.textContent += " Copy the password now - it is shown once here and Folio does not store it.";
    }
    shareUrlInput.focus();
    shareUrlInput.select();
  } catch (error) {
    // Deliberately does NOT clear the panel. It is already cleared before the fetch, so the only
    // thing this could reach is a result the success path already rendered - and wiping that
    // destroys the once-issued update_key of a page that definitely published.
    shareStatus.classList.add("error");
    shareStatus.textContent = error instanceof Error ? error.message : String(error);
  } finally {
    sharePublishButton.disabled = false;
  }
}

function cancelArtifactLoadRecovery() {
  if (artifactLoadRecoveryTimer) clearTimeout(artifactLoadRecoveryTimer);
  artifactLoadRecoveryTimer = undefined;
}

// Retry a begin-load attempt that failed for a recoverable reason. Returns false once the
// backoff is exhausted so the caller can surface the terminal failure. A `superseded` or
// `out-of-order` outcome never lands here: another reviewer or a newer request in this same
// chrome owns the artifact, and retrying would fight it.
function scheduleArtifactLoadRecovery() {
  if (ended) return false;
  const delay = ARTIFACT_LOAD_RECOVERY_DELAYS_MS[artifactLoadRecoveryAttempt];
  if (delay === undefined) return false;
  artifactLoadRecoveryAttempt += 1;
  const sequence = artifactLoadRequestSequence;
  cancelArtifactLoadRecovery();
  artifactLoadRecoveryTimer = setTimeout(() => {
    artifactLoadRecoveryTimer = undefined;
    if (ended || sequence !== artifactLoadRequestSequence) return;
    replaceArtifactFrame({ recoveryRetry: true }).catch(() => {});
  }, delay);
  artifactLoadRecoveryTimer?.unref?.();
  return true;
}

// The backoff budget belongs to the load attempt that started it, not to the page: anything
// asking for a fresh load - a live reload, Reload artifact, a takeover - gets the whole budget
// again, and only the recovery timer's own retries spend it down. A page that carried an
// exhausted counter forward would have no retries left at all for the next outage.
// An ended review keeps the page it is showing. An empty frame still gets its one load, so a page
// opened after the end (F5, the link again) can be read.
function endedWithPageShown() {
  return ended && Boolean(frame.src);
}

async function replaceArtifactFrame({ recoveryRetry = false } = {}) {
  cancelArtifactLoadRecovery();
  if (!recoveryRetry) artifactLoadRecoveryAttempt = 0;
  clearTimeout(artifactSilenceTimer);
  hideArtifactSilentNotice();
  // The iframe is sandboxed, so reload by resetting the iframe URL from chrome.
  if (!artifactSrc) {
    // The next document reports its own registry once it loads; until then the
    // previous revision's legend would point at blocks that may no longer exist.
    // Only clear it here, right before the frame is actually replaced - a preserved
    // load (superseded/out-of-order/exhausted retries below) must leave it intact.
    resetRevisionLegend();
    startLayoutGateCycle();
    const currentSrc = frame.src || "about:blank";
    navigateArtifactFrame(currentSrc + (currentSrc.includes("?") ? "&" : "?") + "lavish_reload=" + Date.now());
    return true;
  }
  const requestSequence = ++artifactLoadRequestSequence;
  const requestId = `lavish-load-${Date.now().toString(36)}-${requestSequence}-${Math.random().toString(36).slice(2)}`;
  const previousToken = artifactLoadToken;
  const preservePreviousLoad = () => {
    if (
      requestSequence === artifactLoadRequestSequence &&
      !ended &&
      previousToken &&
      artifactSpokeToken !== previousToken
    ) {
      // A first load that gets no fresh token falls back to the one embedded in the page, so a
      // superseded chrome still shows the artifact behind its takeover banner.
      if (!frame.src) frame.src = artifactFrameSrcForLoad({ revision: artifactLoadRevision, token: previousToken });
      armArtifactAvailabilityProbe(previousToken);
    }
    return false;
  };
  // Keep whatever is on screen, then try again later. A begin-load can fail for reasons that
  // clear on their own - the shared server is mid-restart, or a handoff no begin-load had yet
  // persisted was lost with that restart and this chrome's one re-handshake landed in the same
  // outage window. Giving up here is what leaves the review permanently unloaded.
  const recoverLater = () => {
    preservePreviousLoad();
    if (requestSequence !== artifactLoadRequestSequence || ended) return false;
    if (scheduleArtifactLoadRecovery()) return false;
    // Out of retries. Only say so when there is nothing on screen to say it over: a chrome that
    // already shows an artifact keeps showing it rather than losing a usable review.
    if (!artifactLoadToken) {
      setLayoutGateFailure(
        "Folio could not load this artifact.",
        "The Folio server did not answer this review's load request. It usually restarted while this page was opening. Check and reload to reconnect.",
        "Check and reload",
        checkServerThenReload(
          "Folio could not load this artifact.",
          "Folio is still not answering. Start it again with your agent, then use Check and reload.",
        ),
      );
    }
    return false;
  };
  let load;
  let transportAttempt = 0;
  let handoffRefreshAttempted = false;
  while (true) {
    if (requestSequence !== artifactLoadRequestSequence || endedWithPageShown()) return false;
    try {
      const response = await fetch("/api/" + key + "/artifact-loads/begin", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          request_id: requestId,
          request_sequence: requestSequence,
          chrome_load_token: chromeLoadToken,
        }),
      });
      const candidate = await response.json().catch(() => ({}));
      if (!response.ok) {
        const status = String(candidate?.status || "");
        if (status === "no-handoff") {
          // One re-handshake per attempt keeps a live reviewer from being ping-ponged; the
          // retry that follows is a whole fresh attempt, so the rule still holds.
          if (handoffRefreshAttempted) return recoverLater();
          handoffRefreshAttempted = true;
          try {
            const refreshed = await refreshChromeLoadHandoff(requestSequence);
            if (!refreshed) return false;
          } catch {
            return recoverLater();
          }
          continue;
        }
        if (status === "superseded") {
          setHandoffSuperseded(true);
          // The takeover banner sits in the conversation panel, which the layout gate overlay
          // covers whenever the gate is enabled. A chrome that never loaded the artifact would
          // otherwise show the checking spinner until the gate's max hold expires and then
          // reveal an empty frame, with the only recovery control hidden the whole time. Say it
          // on the overlay instead. Still no background retry: the reload is the user's to make.
          if (!artifactLoadToken) {
            setLayoutGateFailure(
              "This review is already open in another tab.",
              UNSENT_OWNERSHIP_COPY,
              "Take over here",
            );
          }
          return preservePreviousLoad();
        }
        if (status === "out-of-order") return preservePreviousLoad();
        throw new Error("failed to begin artifact load");
      }
      const candidateRevision = Number(candidate?.artifact_revision);
      const candidateToken = String(candidate?.artifact_load_token || "");
      if (!Number.isSafeInteger(candidateRevision) || candidateRevision < 0 || !candidateToken) {
        throw new Error("invalid artifact load");
      }
      load = { artifact_revision: candidateRevision, artifact_load_token: candidateToken };
      break;
    } catch {
      const delay = ARTIFACT_LOAD_BEGIN_RETRY_DELAYS_MS[transportAttempt++];
      if (delay === undefined) return recoverLater();
      await new Promise((resolve) => window.setTimeout(resolve, delay));
    }
  }
  if (requestSequence !== artifactLoadRequestSequence || endedWithPageShown()) return false;
  const revision = Number(load?.artifact_revision);
  const token = String(load?.artifact_load_token || "");
  if (!Number.isSafeInteger(revision) || revision < 0 || !token) return recoverLater();
  artifactLoadRecoveryAttempt = 0;
  artifactLoadRevision = revision;
  artifactLoadToken = token;
  artifactSpokeToken = "";
  annotationDefaultReceived = false;
  inlineWhiteboardChannels.clear();
  setHandoffSuperseded(false);
  startLayoutGateCycle();
  // The next document reports its own registry once it loads; until then the
  // previous revision's legend would point at blocks that may no longer exist.
  resetRevisionLegend();
  navigateArtifactFrame(artifactFrameSrcForLoad({ revision, token }));
  return true;
}

function resetFrame() {
  if (artifactResetPromise) return artifactResetPromise;
  const hasLiveInlineWhiteboard = [...inlineWhiteboardChannels].some(
    ([index, channel]) => channel.initialized && index !== overlayIndex,
  );
  if (!hasLiveInlineWhiteboard) {
    return replaceArtifactFrame();
  }
  artifactResetPromise = flushInlineWhiteboards()
    .then((flushed) => {
      if (!flushed) return false;
      return replaceArtifactFrame();
    })
    .finally(() => {
      artifactResetPromise = null;
    });
  return artifactResetPromise;
}

// ---------------------------------------------------------------------------
// Whiteboards. The artifact SDK embeds one sandboxed whiteboard frame in place
// of each rendered Mermaid diagram. The chrome owns every server round trip
// and serves all frames concurrently. The overlay hosts the same frame page
// fullscreen when an inline frame asks to maximize - the inline frame is
// suspended while the overlay owns that diagram so two editors never autosave
// one sidecar.
// ---------------------------------------------------------------------------

/** @type {Map<number, { diagramId: string, source: string, sourceHash: string }>} */
const whiteboards = new Map();
/** @type {number | null} */
let overlayIndex = null;
let overlayFrameReady = false;
let overlayChannelId = "";
let overlayOpeningIndex = null;
let nextWhiteboardFlushId = 0;
let artifactResetPromise = null;
let chromeRestartReloadPromise = null;
const whiteboardTeardowns = new Map();
const whiteboardFlushes = new Map();
const whiteboardSaveChains = new Map();
const inlineWhiteboardChannels = new Map();

function whiteboardTheme() {
  return window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

function postToWhiteboardOverlay(message) {
  if (whiteboardFrame.contentWindow && overlayChannelId) {
    whiteboardFrame.contentWindow.postMessage({ ...message, channelId: overlayChannelId }, "*");
  }
}

function postToInlineWhiteboard(index, message) {
  const channel = inlineWhiteboardChannels.get(index);
  if (channel?.window) channel.window.postMessage({ ...message, channelId: channel.channelId }, "*");
}

function postToWhiteboard(index, placement, message) {
  if (placement === "overlay") postToWhiteboardOverlay(message);
  else postToInlineWhiteboard(index, message);
}

async function fetchMermaidSourcesData() {
  const response = await fetch("/api/" + key + "/mermaid-sources");
  if (!response.ok) throw new Error("could not read the artifact's Mermaid sources");
  const data = await response.json();
  return {
    sources: Array.isArray(data.sources) ? data.sources : [],
    librariesVersion: typeof data.libraries_version === "string" ? data.libraries_version : "",
  };
}

async function fetchMermaidSources() {
  return (await fetchMermaidSourcesData()).sources;
}

// Fetched per init so a frame converts with the libraries its source hash was
// computed from; a failed fetch resolves null and the frame converts without
// libraries.
function fetchWhiteboardLibraries() {
  return fetch("/api/whiteboard-libraries")
    .then((response) => (response.ok ? response.json() : null))
    .then((data) =>
      Array.isArray(data?.libraries)
        ? { libraries: data.libraries, version: typeof data.version === "string" ? data.version : "" }
        : null,
    )
    .catch(() => null);
}

async function authenticateWhiteboardChannel(token) {
  const response = await fetch("/api/" + key + "/whiteboard-channel", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ token }),
  });
  return response.ok;
}

function showWhiteboardError(text) {
  whiteboardError.textContent = text;
  whiteboardError.hidden = false;
  whiteboardOverlay.hidden = false;
}

function whiteboardRecord(index) {
  let record = whiteboards.get(index);
  if (!record) {
    record = { diagramId: "", source: "", sourceHash: "" };
    whiteboards.set(index, record);
  }
  return record;
}

async function handleWhiteboardReady(index, mode, isCurrent) {
  try {
    const librariesRequest = fetchWhiteboardLibraries();
    const { sources, librariesVersion } = await fetchMermaidSourcesData();
    const source = sources.find((item) => item.index === index);
    if (!source) throw new Error("this diagram's Mermaid source was not found in the artifact file");
    const savedResponse = await fetch("/api/" + key + "/whiteboard/" + index);
    const saved = savedResponse.ok ? (await savedResponse.json()).whiteboard : null;
    const librariesData = await librariesRequest;
    // A library file that changed between the two requests leaves the frame
    // with libraries that do not match this source hash: treat that like a
    // failed fetch, so the conversion's autosave is held.
    const librariesMatch = Boolean(librariesData) && (!librariesVersion || librariesData.version === librariesVersion);
    const record = whiteboardRecord(index);
    record.source = String(source.source || "");
    record.sourceHash = String(source.hash || "");
    if (!isCurrent()) return false;
    postToWhiteboard(index, mode, {
      type: "lavish-whiteboard:init",
      mode,
      diagramIndex: index,
      diagramId: record.diagramId,
      source: record.source,
      sourceHash: record.sourceHash,
      saved,
      libraries: librariesData ? librariesData.libraries : [],
      librariesUnavailable: !librariesMatch,
      theme: whiteboardTheme(),
    });
    return true;
  } catch (error) {
    if (mode === "overlay") {
      showWhiteboardError("Could not open the whiteboard: " + (error instanceof Error ? error.message : String(error)));
    }
    return false;
  }
}

function showWhiteboardOverlay(index) {
  if (ended) return;
  overlayIndex = index;
  overlayFrameReady = false;
  overlayChannelId = "";
  inlineWhiteboardChannels.delete(index);
  whiteboardError.hidden = true;
  whiteboardOverlay.hidden = false;
  postToFrame({ type: "lavish:suspendWhiteboard", diagramIndex: index });
  // A fresh document per open: the frame boots, posts ready, and receives its
  // init - no stale editor state can leak between opens.
  whiteboardFrame.src =
    "/whiteboard-frame?diagramIndex=" + encodeURIComponent(String(index)) + "&key=" + encodeURIComponent(key);
}

function finishWhiteboardClose(index) {
  whiteboardOverlay.hidden = true;
  whiteboardError.hidden = true;
  whiteboardFrame.src = "about:blank";
  overlayIndex = null;
  overlayFrameReady = false;
  overlayChannelId = "";
  inlineWhiteboardChannels.delete(index);
  if (!ended) postToFrame({ type: "lavish:resumeWhiteboard", diagramIndex: index });
}

function whiteboardTeardownKey(index, placement) {
  return placement + ":" + index;
}

function beginWhiteboardTeardown(index, placement, onComplete) {
  const key = whiteboardTeardownKey(index, placement);
  const pending = whiteboardTeardowns.get(key);
  if (pending) {
    if (onComplete) pending.promise.then(onComplete);
    return pending.promise;
  }
  const flushId = `whiteboard-${++nextWhiteboardFlushId}`;
  let resolve;
  const promise = new Promise((complete) => {
    resolve = complete;
  });
  const teardown = { index, placement, flushId, promise, resolve, onComplete };
  whiteboardTeardowns.set(key, teardown);
  const message = { type: "lavish-whiteboard:prepareTeardown", flushId };
  postToWhiteboard(index, placement, message);
  return promise;
}

function finishWhiteboardTeardown(index, message, placement) {
  const flushId = String(message.flushId || "");
  const key = whiteboardTeardownKey(index, placement);
  const teardown = whiteboardTeardowns.get(key);
  if (!teardown || teardown.index !== index || teardown.placement !== placement || teardown.flushId !== flushId) return;
  whiteboardTeardowns.delete(key);
  teardown.onComplete?.(true);
  teardown.resolve(true);
}

function failWhiteboardTeardown(index, message, placement) {
  const flushId = String(message.flushId || "");
  const key = whiteboardTeardownKey(index, placement);
  const teardown = whiteboardTeardowns.get(key);
  if (!teardown || teardown.index !== index || teardown.placement !== placement || teardown.flushId !== flushId) return;
  whiteboardTeardowns.delete(key);
  teardown.onComplete?.(false);
  teardown.resolve(false);
}

function whiteboardFlushKey(index, placement) {
  return placement + ":" + index;
}

function beginWhiteboardFlush(index, placement) {
  const flushKey = whiteboardFlushKey(index, placement);
  const pending = whiteboardFlushes.get(flushKey);
  if (pending) return pending.promise;
  const flushId = `whiteboard-flush-${++nextWhiteboardFlushId}`;
  let resolve;
  const promise = new Promise((complete) => {
    resolve = complete;
  });
  whiteboardFlushes.set(flushKey, { index, placement, flushId, promise, resolve });
  postToWhiteboard(index, placement, { type: "lavish-whiteboard:flush", flushId });
  return promise;
}

function finishWhiteboardFlush(index, message, placement) {
  const flushId = String(message.flushId || "");
  const flushKey = whiteboardFlushKey(index, placement);
  const flush = whiteboardFlushes.get(flushKey);
  if (!flush || flush.index !== index || flush.placement !== placement || flush.flushId !== flushId) return;
  whiteboardFlushes.delete(flushKey);
  flush.resolve(Boolean(message.ok));
}

async function flushWhiteboardsBeforeChromeReload() {
  const flushes = [];
  for (const [index, channel] of inlineWhiteboardChannels) {
    if (channel.initialized && index !== overlayIndex) flushes.push(beginWhiteboardFlush(index, "inline"));
  }
  if (overlayIndex !== null && overlayFrameReady) flushes.push(beginWhiteboardFlush(overlayIndex, "overlay"));
  if (flushes.length === 0) return;
  let timeout;
  await Promise.race([
    Promise.all(flushes),
    new Promise((resolve) => {
      timeout = setTimeout(resolve, 1500);
    }),
  ]);
  clearTimeout(timeout);
}

async function flushInlineWhiteboards() {
  for (const [index, channel] of [...inlineWhiteboardChannels]) {
    if (!channel.initialized || index === overlayIndex) continue;
    if (!(await beginWhiteboardTeardown(index, "inline"))) return false;
  }
  return true;
}

function openWhiteboardOverlay(index) {
  if (ended || overlayIndex !== null || overlayOpeningIndex !== null) return;
  overlayOpeningIndex = index;
  beginWhiteboardTeardown(index, "inline", (flushed) => {
    if (overlayOpeningIndex !== index) return;
    overlayOpeningIndex = null;
    if (flushed && !ended && overlayIndex === null) showWhiteboardOverlay(index);
  });
}

function closeWhiteboard() {
  const index = overlayIndex;
  if (index === null) return;
  if (!overlayFrameReady) {
    finishWhiteboardClose(index);
    return;
  }
  beginWhiteboardTeardown(index, "overlay", (flushed) => {
    if (flushed && overlayIndex === index) finishWhiteboardClose(index);
  });
}

async function persistWhiteboardScene(index, message) {
  const response = await fetch("/api/" + key + "/whiteboard/" + index, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      source_hash: String(message.sourceHash || ""),
      text_metrics_version: Number(message.textMetricsVersion) || 0,
      scene: message.scene || null,
      baseline: message.baseline || null,
    }),
  });
  if (!response.ok) throw new Error("failed to save whiteboard scene");
}

function saveWhiteboardScene(index, message) {
  const previous = whiteboardSaveChains.get(index) || Promise.resolve();
  const result = previous.catch(() => {}).then(() => persistWhiteboardScene(index, message));
  const tail = result.catch(() => {});
  whiteboardSaveChains.set(index, tail);
  tail.finally(() => {
    if (whiteboardSaveChains.get(index) === tail) whiteboardSaveChains.delete(index);
  });
  return result;
}

function handleWhiteboardSave(index, message, mode) {
  const flushId = String(message.flushId || "");
  saveWhiteboardScene(index, message).then(
    () => {
      if (flushId) postToWhiteboard(index, mode, { type: "lavish-whiteboard:saveResult", flushId, ok: true });
    },
    (error) => {
      if (flushId) {
        postToWhiteboard(index, mode, {
          type: "lavish-whiteboard:saveResult",
          flushId,
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    },
  );
}

function whiteboardSummaryText(summaryLines) {
  return (Array.isArray(summaryLines) ? summaryLines : [])
    .filter((line) => typeof line === "string")
    .slice(0, 50)
    .map((line) => line.slice(0, 300))
    .join("\n");
}

async function queueWhiteboardFeedback(index, message, mode) {
  const preparation = beginFeedbackPreparation();
  if (!preparation) {
    postToWhiteboard(index, mode, {
      type: "lavish-whiteboard:queueResult",
      ok: false,
      error: "Feedback delivery is already ending this review.",
    });
    return;
  }
  const diagramId = whiteboardRecord(index).diagramId;
  let succeeded = false;
  try {
    // Persist the exact reviewed state before queueing, so the paths in the
    // prompt point at what the user actually saw.
    await saveWhiteboardScene(index, message);
    const response = await fetch("/api/" + key + "/whiteboard/" + index + "/feedback-files", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ scene: message.scene || null, pngDataUrl: String(message.pngDataUrl || "") }),
    });
    if (!response.ok) throw new Error("failed to write whiteboard feedback files");
    const files = await response.json();
    const note = String(message.note || "").slice(0, 4000);
    const summary = whiteboardSummaryText(message.summaryLines);
    const promptText =
      (note ? note + "\n\n" : "") +
      "Whiteboard edits to diagram " +
      (index + 1) +
      (diagramId ? " (" + diagramId + ")" : "") +
      ":\n" +
      (summary || "(no summary)") +
      "\n\nEdited scene JSON: " +
      String(files.scene_path || "") +
      (files.preview_path ? "\nPNG preview: " + String(files.preview_path) : "");
    if (
      !enqueuePrompt(
        {
          uid: "",
          prompt: promptText,
          selector: "",
          tag: "whiteboard",
          text: "Whiteboard: diagram " + (index + 1),
          target: {
            type: "excalidraw-scene",
            diagramIndex: index,
            diagramId,
            sourceHash: String(message.sourceHash || ""),
            scenePath: String(files.scene_path || ""),
            previewPath: String(files.preview_path || ""),
            imageFallback: Boolean(message.imageFallback),
            stats: message.stats && typeof message.stats === "object" ? message.stats : {},
          },
          // Re-queueing the same diagram's whiteboard before sending replaces the
          // earlier unsent prompt instead of stacking duplicates.
          [internalQueueKeyField]: "whiteboard:" + index,
        },
        preparation,
      )
    )
      throw new Error("failed to retain whiteboard feedback");
    // Queued from the whiteboard inside the artifact, like any other in-artifact prompt.
    pulseSheetDock();
    postToWhiteboard(index, mode, { type: "lavish-whiteboard:queueResult", ok: true });
    if (mode === "overlay") closeWhiteboard();
    clearPreparationFailure("whiteboard");
    succeeded = true;
  } catch (error) {
    postToWhiteboard(index, mode, {
      type: "lavish-whiteboard:queueResult",
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    });
  } finally {
    preparation.finish(succeeded);
  }
}

// Inline frames live inside the artifact iframe, so a live reload replaces
// them wholesale and they re-init against fresh sources on their own. Only an
// open overlay outlives the reload; tell it when its diagram's source changed
// underneath it so the frame can surface staleness (never silently merge).
async function refreshWhiteboardSource() {
  if (overlayIndex === null) return;
  const index = overlayIndex;
  try {
    const sources = await fetchMermaidSources();
    const source = sources.find((item) => item.index === index);
    const nextHash = source ? String(source.hash || "") : "";
    const record = whiteboardRecord(index);
    if (nextHash !== record.sourceHash) {
      record.source = source ? String(source.source || "") : "";
      record.sourceHash = nextHash;
      postToWhiteboardOverlay({
        type: "lavish-whiteboard:sourceChanged",
        source: record.source,
        sourceHash: record.sourceHash,
      });
    }
  } catch {
    // Best effort - the staleness banner also re-arms on the next open.
  }
}

function validWhiteboardIndex(value) {
  const index = Number(value);
  return Number.isInteger(index) && index >= 0 && index <= 999 ? index : null;
}

function handleAuthenticatedWhiteboardMessage(index, message, mode) {
  if (message.type === "lavish-whiteboard:save") handleWhiteboardSave(index, message, mode);
  if (message.type === "lavish-whiteboard:queueFeedback") queueWhiteboardFeedback(index, message, mode);
  if (message.type === "lavish-whiteboard:maximize" && mode === "inline") openWhiteboardOverlay(index);
  if (message.type === "lavish-whiteboard:close" && mode === "overlay") closeWhiteboard();
  if (message.type === "lavish-whiteboard:teardownReady") finishWhiteboardTeardown(index, message, mode);
  if (message.type === "lavish-whiteboard:teardownFailed") failWhiteboardTeardown(index, message, mode);
  if (message.type === "lavish-whiteboard:flushComplete") finishWhiteboardFlush(index, message, mode);
}

// Inline whiteboard frames are created by the SDK inside the artifact document,
// so a genuine one is always a direct child of the *current* artifact window.
// Descent - not the channel token - is what proves the sender is ours: the
// frame page is framable by any origin, so a token is not a secret an attacker
// cannot obtain. Without this, any window that could postMessage to this chrome
// (a page that framed it, or one holding a window.open handle) could open a
// channel and queue a fabricated prompt. Mirrors the artifact-message handler's
// `event.source !== frame.contentWindow` guard.
function isArtifactChildWindow(source) {
  if (!source) return false;
  try {
    // Reading `parent` on a cross-origin WindowProxy is permitted; the frame's
    // sandbox makes everything else about it opaque.
    return source.parent === frame.contentWindow;
  } catch {
    return false;
  }
}

function handleInlineWhiteboardMessage(event, message) {
  if (ended) return;
  if (!isArtifactChildWindow(event.source)) return;
  const index = validWhiteboardIndex(message.diagramIndex);
  if (index === null) return;
  if (message.type === "lavish-whiteboard:ready") {
    if (inlineWhiteboardChannels.has(index)) return;
    const channelId = String(message.channelToken || "");
    if (!channelId) return;
    authenticateWhiteboardChannel(channelId).then((authenticated) => {
      if (!authenticated || ended || inlineWhiteboardChannels.has(index)) return;
      const channel = { window: event.source, channelId, initialized: false };
      inlineWhiteboardChannels.set(index, channel);
      whiteboardRecord(index).diagramId = String(message.diagramId || "");
      handleWhiteboardReady(index, "inline", () => inlineWhiteboardChannels.get(index) === channel).then(
        (initialized) => {
          if (inlineWhiteboardChannels.get(index) === channel) channel.initialized = initialized;
        },
      );
    });
    return;
  }
  const channel = inlineWhiteboardChannels.get(index);
  if (!channel || channel.window !== event.source || channel.channelId !== message.channelId) return;
  handleAuthenticatedWhiteboardMessage(index, message, "inline");
}

function handleOverlayWhiteboardMessage(event, message) {
  if (event.source !== whiteboardFrame.contentWindow || overlayIndex === null) return;
  const index = validWhiteboardIndex(message.diagramIndex);
  if (index === null || index !== overlayIndex) return;
  if (message.type === "lavish-whiteboard:ready") {
    if (overlayFrameReady || overlayChannelId) return;
    const channelId = String(message.channelToken || "");
    if (!channelId) return;
    overlayChannelId = channelId;
    authenticateWhiteboardChannel(channelId).then(async (authenticated) => {
      const isCurrent = () =>
        overlayIndex === index && overlayChannelId === channelId && event.source === whiteboardFrame.contentWindow;
      if (!authenticated) {
        if (isCurrent()) overlayChannelId = "";
        return;
      }
      if (!isCurrent()) return;
      const initialized = await handleWhiteboardReady(index, "overlay", isCurrent);
      if (initialized && isCurrent()) overlayFrameReady = true;
    });
    return;
  }
  if (!overlayFrameReady || message.channelId !== overlayChannelId) return;
  handleAuthenticatedWhiteboardMessage(index, message, "overlay");
}

window.addEventListener("message", (event) => {
  const message = event.data || {};
  if (event.source === whiteboardFrame.contentWindow) {
    handleOverlayWhiteboardMessage(event, message);
  } else if (event.source !== frame.contentWindow) {
    handleInlineWhiteboardMessage(event, message);
  }
});

function loadFrame() {
  if (artifactSrc) {
    replaceArtifactFrame().catch(() => {});
  }
}

function reloadArtifact() {
  closeMenus();
  resetFrame().then((reloaded) => {
    if (reloaded) refreshWhiteboardSource();
  });
}

async function reloadAfterServerRestart(reason) {
  if (chromeRestartReloadPromise) return chromeRestartReloadPromise;
  chromeRestartReloadPromise = reloadChromeAfterServerRestart(reason);
  return chromeRestartReloadPromise;
}

// Three outcomes, not two: a port that accepts a connection and then says nothing proves neither
// that the server is running nor that it is gone, and a probe that never settles would leave the
// control the user is holding disabled for as long as the browser's own network timeout takes.
async function probeChromeHealth() {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), HEALTH_PROBE_TIMEOUT_MS);
  try {
    const res = await fetch("/health", { cache: "no-store", signal: controller.signal });
    return res.ok ? "running" : "not-running";
  } catch {
    return controller.signal.aborted ? "no-answer" : "not-running";
  } finally {
    clearTimeout(timer);
  }
}

// The replacement server usually binds within a second, but it is a fresh node process competing
// with whatever else the machine is doing, and several `folio-axi` invocations can be racing for
// the same port. Reloading on a fixed short deadline regardless of whether anything is listening
// trades a recoverable page for the browser's connection-error page, which no Folio code can
// recover from. So wait for the port to answer, and if it never does, say so instead.
async function reloadChromeAfterServerRestart(reason = "") {
  let sawOutage = false;
  let healthy = false;
  let settled = false;
  // Keep the pre-outage behavior: a server that never actually went away is reloaded promptly.
  const settleDeadline = Date.now() + CHROME_RESTART_SETTLE_MS;
  const deadline = Date.now() + CHROME_RESTART_WAIT_MS;

  while (Date.now() < deadline) {
    // The bounded probe is what keeps this loop honest: a port that accepts and then says nothing
    // would otherwise hold one iteration open past the deadline, and neither the reload nor the
    // card below would ever happen.
    const outcome = await probeChromeHealth();
    healthy = outcome === "running";
    if (!healthy) sawOutage = true;
    if (healthy && (sawOutage || Date.now() >= settleDeadline)) {
      settled = true;
      break;
    }

    const probeDelay = Date.now() < settleDeadline ? CHROME_RESTART_PROBE_MS : CHROME_RESTART_SLOW_PROBE_MS;
    await new Promise((resolve) => setTimeout(resolve, probeDelay));
  }

  // A loop that ended on the deadline carries whatever the last probe happened to see, and in a
  // hidden tab the browser clamps these timers to seconds or minutes - so a single probe can be
  // the only one that ran. Neither answer may be trusted then: a stale failure claims a running
  // server is gone, and a stale success reloads into a port nothing is listening on.
  if (!settled) healthy = (await probeChromeHealth()) === "running";

  if (!healthy) {
    chromeRestartReloadPromise = null;
    setLayoutGateFailure(
      "Folio is not running.",
      "The Folio server restarted and did not come back. Start it again with your agent, then check and reload this page.",
      "Check and reload",
      checkServerThenReload(
        "Folio is not running.",
        "Folio is still not running. Start it again with your agent, then use Check and reload.",
      ),
      { sticky: true },
    );
    return;
  }

  // Unsent annotation text is the user's writing. A reload replays it, but it is still their
  // call when to interrupt the card they are typing into, so offer the reload instead of taking
  // it. The same applies to a page the user is only reading: the banner never reloads by itself.
  if (hasUnsentDraft()) {
    chromeRestartReloadPromise = null;
    // The line this page shows comes from the same reason its siblings were sent. An event that
    // named none leaves the branch that claims neither.
    setChromeOutdated(true, reason);
    return;
  }

  await flushWhiteboardsBeforeChromeReload();
  location.reload();
}

// The banner is shown at the moment a server goes away, and in the deliberate-stop case nothing
// is coming to replace it, so this button probes before it navigates for the same reason the
// not-running card does: a reload into a dead port lands on the browser's own error page.
async function reloadChromeForOutdatedBanner() {
  if (outdatedReloadInFlight) return;
  outdatedReloadInFlight = true;
  if (outdatedReloadButton) outdatedReloadButton.disabled = true;
  // The banner this click was made on: a later one carries a newer reason, and that line stands.
  const generation = chromeOutdatedGeneration;
  let outcome = "not-running";
  let navigating = false;
  try {
    outcome = await probeChromeHealth();
    if (outcome === "running") {
      navigating = true;
      await flushWhiteboardsBeforeChromeReload();
      location.reload();
    }
  } finally {
    if (!navigating) {
      outdatedReloadInFlight = false;
      if (outdatedReloadButton) outdatedReloadButton.disabled = false;
      if (outdatedText && generation === chromeOutdatedGeneration) {
        outdatedText.textContent =
          outcome === "no-answer"
            ? HEALTH_NO_ANSWER_COPY
            : "Folio is still not running. Start it again, then use Check and reload.";
      }
    }
  }
}

// ---- Tab title and icon from the artifact ----
// The server stamps the tab from the artifact's <head> once, when the chrome is served. A page that
// changes after that (a live dashboard) can ask the chrome to follow it with
// window.lavish.setDocumentMeta. The page is untrusted, so the chrome clamps the title and takes
// only a bounded SVG data: icon, which cannot run script or fetch anything as a tab icon.
const DOCUMENT_TITLE_MAX_CHARS = 120;
const DOCUMENT_ICON_MAX_CHARS = 8192;
const DOCUMENT_ICON_RE = /^data:image\/svg\+xml[;,]/i;
const loadTimeTitle = document.title;
// Folio: keep the project in the tab title when the artifact sets its own title.
function documentTitleSuffix() {
  const name = typeof sessionData.project?.name === "string" ? sessionData.project.name : "";
  return name ? " · " + name + " · Folio" : " · Folio";
}
const loadTimeIconLink = document.querySelector?.('link[rel~="icon"]');
const loadTimeIconHref = loadTimeIconLink ? loadTimeIconLink.getAttribute("href") : null;

function applyDocumentMeta(msg) {
  if (msg.title === null) document.title = loadTimeTitle;
  else if (typeof msg.title === "string") {
    const title = msg.title
      .replace(/\p{Cc}+/gu, " ")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, DOCUMENT_TITLE_MAX_CHARS)
      .trim();
    document.title = title ? title + documentTitleSuffix() : loadTimeTitle;
  }
  if (msg.icon === null) setDocumentIcon(loadTimeIconHref);
  else if (
    typeof msg.icon === "string" &&
    msg.icon.length <= DOCUMENT_ICON_MAX_CHARS &&
    DOCUMENT_ICON_RE.test(msg.icon)
  ) {
    setDocumentIcon(msg.icon);
  }
}

function setDocumentIcon(href) {
  // Replace the element rather than edit its href: some browsers keep showing the old icon
  // otherwise.
  const old = document.querySelector('link[rel~="icon"]');
  const link = document.createElement("link");
  link.setAttribute("rel", "icon");
  if (href) link.setAttribute("href", href);
  if (old) old.replaceWith(link);
  else document.head.appendChild(link);
}

window.addEventListener("message", (event) => {
  if (event.source !== frame.contentWindow) return;

  const msg = event.data || {};
  const messageToken = String(msg.artifact_load_token || "");
  if (messageToken !== artifactLoadToken) {
    // A pass can be stamped by the load that just lost a token race. Ask the current artifact
    // document to run the audit again instead of consuming the only pass for this cycle.
    if (msg.type === "lavish:layoutDiagnostics") postToFrame({ type: "lavish:requestLayoutDiagnostics" });
    return;
  }
  const messageSequence = ++artifactMessageSequence;
  artifactSpokeToken = messageToken;
  clearTimeout(artifactSilenceTimer);
  hideArtifactSilentNotice();
  if (msg.type === "lavish:layoutDiagnostics") {
    const diagnosticSequence = ++layoutDiagnosticSequence;
    const complete = msg.complete !== false;
    // The gate is visual, so the client-side settled pass is the release signal. Reporting the
    // pass is deliberately fire-and-forget: a server restart or a diagnostics 4xx/5xx must not
    // hold a rendered artifact hostage to a network round-trip.
    if (complete) handleLayoutGatePass();
    submitLayoutDiagnostics({
      complete,
      targetPresenceComplete: msg.target_presence_complete === true,
      artifactRevision: msg.artifact_revision,
      artifactLoadToken: msg.artifact_load_token,
      artifactPassSequence: msg.artifact_pass_sequence,
      viewportWidth: msg.viewport_width,
      findings: msg.findings,
    })
      .then((result) => {
        if (messageToken !== artifactLoadToken || diagnosticSequence !== layoutDiagnosticSequence) return;
        if (Array.isArray(result?.warnings)) setLayoutWarnings(result.warnings);
        if (result?.status === "stale") {
          if (messageSequence === artifactMessageSequence) armArtifactAvailabilityProbe(messageToken);
          return;
        }
      })
      .catch(() => {
        // A failed report is still a completed client-side pass. Keep this fallback explicit so a
        // future change cannot accidentally make the network request the gate's release path.
        if (complete && messageToken === artifactLoadToken && diagnosticSequence === layoutDiagnosticSequence) {
          handleLayoutGatePass();
        }
      });
    return;
  }
  if (msg.type === "lavish:revealReady") {
    // Reveal-ready can beat the frame's load event while images are still loading. A reload that
    // has a scroll position, disclosures or a draft to replay waits for that replay, so the page
    // is not shown at the top and then moved. The gate's hold timer and Show anyway still apply.
    const { details, card, fields } = lastReviewState || {};
    const replays = lastScroll.x || lastScroll.y || card || details?.length || fields?.length;
    if (!artifactFrameLoaded && replays) revealHeldForReplay = true;
    else handleLayoutGatePass();
    return;
  }
  // The artifact spoke, so it rendered and ran its SDK - there is nothing fatal to probe for.
  if (msg.type === "lavish:annotationMode" && typeof msg.enabled === "boolean" && !annotationDefaultReceived) {
    annotationDefaultReceived = true;
    if (!annotationOverridden && !ended && !terminalSubmission) annotation = msg.enabled;
    annotationSwitch.setAttribute("aria-pressed", String(annotation && !ended));
    // Reconcile even if frame load replayed the old mode before this report arrived.
    postToFrame({ type: "lavish:setAnnotationMode", enabled: annotation && !ended });
  }
  if (msg.type === "lavish:queuePrompt") {
    if (!enqueuePrompt(msg.prompt) && endedReading) showEndedDropNotice();
    // Queued from inside the artifact, where the closed dock is the only sign it landed.
    pulseSheetDock();
  }
  if (msg.type === "lavish:snapshot") {
    completeSnapshotRequest(msg.snapshot_request_id, msg.snapshot || "");
  }
  if (msg.type === "lavish:documentMeta") applyDocumentMeta(msg);
  if (msg.type === "lavish:scroll") {
    lastScroll = { x: Number(msg.x) || 0, y: Number(msg.y) || 0 };
  }
  if (msg.type === "lavish:reviewState") {
    setReviewState(msg.state && typeof msg.state === "object" ? msg.state : null);
  }
  if (msg.type === "lavish:reviewDraftUnrestorable") {
    discardUnrestorableDraft(String(msg.selector || ""));
  }
  if (msg.type === "lavish:artifactAssetFailure") {
    reportArtifactFailures(
      [{ kind: "artifact-asset-unavailable", detail: String(msg.detail || "a local artifact asset failed to load") }],
      messageToken,
    ).catch(() => {});
  }
  if (msg.type === "lavish:uploadAttachment") uploadAttachment(msg);
  // There is deliberately no attachment-delete message. See removeAttachment's
  // removal note below: the iframe cannot be trusted to decide a delete, and the
  // chrome cannot see every live reference, so reclamation is the sweeper's job.
  if (msg.type === "lavish:sendQueuedPrompts") sendQueued();
  // Folio: a review link only sends; the page stays open for everyone else who has it.
  if (msg.type === "lavish:endSession" && !viaLink) endSession();
  if (msg.type === "lavish:revisions") applyRevisionMessage(msg);
  if (msg.type === "lavish:toggleAnnotationMode") toggleAnnotationMode();
  if (msg.type === "lavish:editQueuedAnchor") editQueuedAnchor(String(msg.selector || ""));
});

// The sandboxed artifact iframe can't reach the loopback server (opaque origin),
// so it hands captured image bytes here and the chrome performs the same-origin
// upload, then reports the server-vetted id back to the card.
async function uploadAttachment(message, reportResult = postToFrame, signal) {
  const localId = String(message.localId || "");
  if (!localId) return;
  // Echoed verbatim on every result so the artifact can tell a reply to ITS upload
  // from one still in flight for a previous document (E1). The chrome never
  // interprets it; it only round-trips it.
  const nonce = message.nonce;
  const bytes = message.bytes;
  let size;
  if (ArrayBuffer.isView(bytes)) {
    size = bytes.byteLength;
  } else {
    try {
      const byteLengthGetter = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, "byteLength")?.get;
      size = byteLengthGetter ? byteLengthGetter.call(bytes) : NaN;
    } catch {
      size = NaN;
    }
  }
  if (!Number.isFinite(size) || size < 0) {
    reportResult({
      type: "lavish:attachmentResult",
      nonce,
      localId,
      ok: false,
      error: "invalid upload payload",
    });
    return;
  }
  // Reject over-cap images before they hit the network: an over-cap upload aborts
  // mid-stream, and the browser can hang or reset instead of surfacing the 413, so
  // the chip would never leave "uploading". Catching it here guarantees the card
  // reaches its error+retry state. The server still enforces the cap authoritatively.
  if (attachmentMaxBytes > 0 && size > attachmentMaxBytes) {
    reportResult({
      type: "lavish:attachmentResult",
      nonce,
      localId,
      ok: false,
      error: "Image is larger than the " + formatByteLimit(attachmentMaxBytes) + " limit",
    });
    return;
  }
  // Confused-deputy guard: rate + cumulative-byte ceiling before touching the network.
  const now = Date.now();
  while (uploadTimestamps.length && now - uploadTimestamps[0] > UPLOAD_RATE_WINDOW_MS) uploadTimestamps.shift();
  if (uploadTimestamps.length >= UPLOAD_RATE_MAX) {
    reportResult({
      type: "lavish:attachmentResult",
      nonce,
      localId,
      ok: false,
      error: "Too many uploads. Wait a moment and retry.",
    });
    return;
  }
  if (uploadedBytesTotal + size > UPLOAD_SESSION_BYTE_QUOTA) {
    reportResult({
      type: "lavish:attachmentResult",
      nonce,
      localId,
      ok: false,
      error: "Upload limit reached for this session (" + formatByteLimit(UPLOAD_SESSION_BYTE_QUOTA) + ").",
    });
    return;
  }
  // In-flight ceiling: refuse rather than pile another large body onto the network
  // while the bound is full. The card keeps its retry affordance, and a settled
  // upload (below) frees a slot for the next.
  if (uploadsInFlight >= UPLOAD_MAX_IN_FLIGHT) {
    reportResult({
      type: "lavish:attachmentResult",
      nonce,
      localId,
      ok: false,
      error: "Too many uploads in flight. Wait a moment and retry.",
    });
    return;
  }
  uploadTimestamps.push(now);
  uploadedBytesTotal += size;
  uploadsInFlight += 1;
  try {
    const response = await fetch("/api/" + key + "/attachments", {
      method: "POST",
      headers: { "content-type": String(message.mime || "application/octet-stream") },
      body: bytes,
      signal,
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || "Upload failed");
    reportResult({
      type: "lavish:attachmentResult",
      nonce,
      localId,
      ok: true,
      id: (data.attachment && data.attachment.id) || "",
    });
  } catch (error) {
    reportResult({
      type: "lavish:attachmentResult",
      nonce,
      localId,
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    });
  } finally {
    uploadsInFlight -= 1;
  }
}

// There is intentionally no eager attachment delete here. Removing a chip used to
// ask the chrome to DELETE the stored file once no queued prompt referenced it,
// but that check is not authoritative: attachments are content-addressed, so two
// tabs (or two cards) can hold the SAME id, and a chip that is ready but not yet
// queued in another tab is invisible from here. The delete was also driven by the
// untrusted iframe, making the chrome a confused deputy - a malicious artifact
// could destroy bytes a live card still needed, which then failed as `not-found`
// on send. Unreferenced files are reclaimed by the server's reference-aware TTL
// sweeper and the disk-cap backstop, which see every session's pending prompts
// at once. Deleting late is cheap; deleting bytes someone still needs is not.

loadFrame();

function toggleAnnotationMode() {
  if (ended || terminalSubmission) return;
  annotationOverridden = true;
  annotation = !annotation;
  annotationSwitch.setAttribute("aria-pressed", String(annotation));
  postToFrame({ type: "lavish:setAnnotationMode", enabled: annotation });
}

annotationSwitch.onclick = toggleAnnotationMode;

sendButton.onclick = () => sendQueued(false);
sendAndEndButton.onclick = () => sendQueued(true);
function setPageInfoOpen(open, remember) {
  document.body?.classList?.toggle("page-info-open", open);
  projectLabel?.setAttribute("aria-expanded", String(open));
  if (!remember) return;
  try {
    localStorage.setItem(PAGE_INFO_STORAGE_KEY, open ? "open" : "closed");
  } catch {
    // Storage can be blocked; the strip still toggles for this page.
  }
}
try {
  if (localStorage.getItem(PAGE_INFO_STORAGE_KEY) === "closed") setPageInfoOpen(false, false);
} catch {
  // Without storage the strip starts open, as served.
}
if (projectLabel) {
  projectLabel.onclick = () => setPageInfoOpen(projectLabel.getAttribute("aria-expanded") !== "true", true);
}

// Same "YYYY-MM-DD HH:MM" in this machine's time as the server renders.
function markPageSaved(savedAt) {
  if (!pageSavedAt || !savedAt) return;
  try {
    const date = new Date(String(savedAt));
    if (Number.isNaN(date.getTime())) return;
    const pad = (n) => String(n).padStart(2, "0");
    const iso = date.toISOString();
    pageSavedAt.setAttribute("datetime", iso);
    pageSavedAt.setAttribute("data-saved-at", iso);
    pageSavedAt.textContent = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
  } catch {
    // The strip keeps its previous time rather than disturb the review.
  }
}

moreButton.onclick = () => {
  closeWarningsDrawer();
  closeRevisionsDrawer();
  toggleMenu(moreButton, moreMenu);
};
warningsButton.onclick = toggleWarningsDrawer;
revisionsButton.onclick = () => {
  closeWarningsDrawer();
  setRevisionsDrawerOpen(revisionsDrawer.hidden);
};
warningsSelectAll.onchange = toggleSelectAllWarnings;
warningsQueueButton.onclick = queueSelectedWarningFixes;
chatAttachButton.onclick = () => chatAttachInput.click();
chatAttachInput.addEventListener("change", () => {
  chatAttachmentController.addFiles(chatAttachInput.files);
  chatAttachmentController.rejectUnsupported(chatAttachInput.files);
  chatAttachInput.value = "";
});
// The one place a paste or drop is turned into a file list, so both surfaces see
// the same payload. Pasted screenshots arrive as items, not files, in some
// browsers; `.files` alone silently attaches nothing there.
function transferredFiles(dataTransfer) {
  const files = Array.from(dataTransfer?.files || []).filter(Boolean);
  if (files.length) return files;
  return Array.from(dataTransfer?.items || [])
    .filter((item) => item && item.kind === "file")
    .map((item) => item.getAsFile())
    .filter(Boolean);
}
// Finder/Explorer file copies put the copied file's name or path in text/plain;
// that placeholder must not land in the message beside the attached image. Real
// captions (any line that is not a pasted file's name) keep the default paste.
// Mirrors planClipboardPaste in artifact-sdk.js, which owns the same rule for
// the annotation card - this file is served raw and cannot import it.
function keepsClipboardText(text, files) {
  const lines = String(text)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (!lines.length) return false;
  const names = files.map((file) => String(file?.name || "")).filter(Boolean);
  if (!names.length) return true;
  return !lines.every((line) =>
    names.some((name) => line === name || line.endsWith("/" + name) || line.endsWith("\\" + name)),
  );
}
chatInput.addEventListener("paste", (event) => {
  const files = transferredFiles(event.clipboardData);
  // Images only: Office and macOS pastes expose stray non-image file flavors
  // beside their text, so unsupported entries raise no chip here (matching the
  // annotation card) - a chip would block sending for a perceived text paste.
  const added = chatAttachmentController.addFiles(files);
  if (added && !keepsClipboardText(event.clipboardData?.getData("text/plain") || "", files)) event.preventDefault();
});
chatComposer.addEventListener("dragover", (event) => {
  if (Array.from(event.dataTransfer?.types || []).includes("Files")) {
    event.preventDefault();
    chatComposer.classList.add("is-dropping");
  }
});
chatComposer.addEventListener("dragleave", (event) => {
  const entering = /** @type {Node | null} */ (event.relatedTarget);
  if (!chatComposer.contains(entering)) chatComposer.classList.remove("is-dropping");
});
chatComposer.addEventListener("drop", (event) => {
  chatComposer.classList.remove("is-dropping");
  if (!Array.from(event.dataTransfer?.types || []).includes("Files")) return;
  event.preventDefault();
  const files = transferredFiles(event.dataTransfer);
  if (!files.length) {
    // A drag advertising Files with nothing enumerable: the default was already
    // consumed, so refuse visibly (like the card) instead of swallowing it.
    chatAttachmentController.rejectUnsupported([{ name: "file", type: "" }]);
    return;
  }
  chatAttachmentController.addFiles(files);
  chatAttachmentController.rejectUnsupported(files);
});
// A file drop that misses the composer must not navigate the chrome away from
// the session (losing chips, uploads, and the live-event connection). Text drags stay
// untouched so dropping text into the textarea keeps working.
document.addEventListener("dragover", (event) => {
  if (Array.from(event.dataTransfer?.types || []).includes("Files")) event.preventDefault();
});
document.addEventListener("drop", (event) => {
  if (Array.from(event.dataTransfer?.types || []).includes("Files")) event.preventDefault();
});
chatAttachments.addEventListener("click", (event) => {
  const target = /** @type {HTMLElement | null} */ (event.target);
  const remove = /** @type {HTMLElement | null} */ (target?.closest?.("[data-chat-attachment-remove]") || null);
  if (remove) chatAttachmentController.remove(String(remove.dataset.chatAttachmentRemove || ""));
  const retry = /** @type {HTMLElement | null} */ (target?.closest?.("[data-chat-attachment-retry]") || null);
  if (retry) chatAttachmentController.retry(String(retry.dataset.chatAttachmentRetry || ""));
});
chatInput.addEventListener("keydown", (event) => {
  if (event.key === "Enter" && !event.shiftKey && !event.isComposing && event.keyCode !== 229) {
    event.preventDefault();
    sendQueued(false);
  }
});
chatInput.addEventListener("input", () => hideSendHint());
copyPathButton.onclick = copyFilePath;
reloadArtifactButton.onclick = reloadArtifact;
if (copyAnswersButton) {
  copyAnswersButton.onclick = () => copyToButton(unreadAnswersText(), copyAnswersButton, "Copy my answers");
}
if (endedCopyAnswers) {
  endedCopyAnswers.onclick = () => copyToButton(unreadAnswersText(), endedCopyAnswers, "Copy my answers");
}
if (artifactSilentCopyLink) {
  artifactSilentCopyLink.onclick = () => copyToButton(location.href, artifactSilentCopyLink, "Copy link");
}
if (artifactSilentDismiss) artifactSilentDismiss.onclick = hideArtifactSilentNotice;
copySnapshotButton.onclick = copyDomSnapshot;
exportArtifactButton.onclick = exportArtifact;
shareArtifactButton.onclick = openShareDialog;
shareCloseButton.onclick = closeShareDialog;
shareCancelButton.onclick = closeShareDialog;
shareForm.addEventListener("submit", publishShare);
shareDialog.addEventListener("click", (event) => {
  if (event.target === shareDialog) closeShareDialog();
});
copyShareUrlButton.onclick = () => copyToButton(shareUrlInput.value, copyShareUrlButton, "Copy URL");
copyUpdateKeyButton.onclick = () => copyToButton(shareUpdateKeyInput.value, copyUpdateKeyButton, "Copy key");
copySharePasswordButton.onclick = () =>
  copyToButton(sharePasswordOutput.value, copySharePasswordButton, "Copy password");
copyShareSiteIdButton.onclick = () => copyToButton(shareSiteIdInput.value, copyShareSiteIdButton, "Copy site ID");
shareGenerateInput.onchange = syncSharePasswordInput;
endButton.onclick = () => {
  closeMenus();
  endSession();
};
handoffTakeoverButton.onclick = () => location.reload();
if (outdatedReloadButton) outdatedReloadButton.onclick = () => reloadChromeForOutdatedBanner();
if (outdatedDismissButton) {
  outdatedDismissButton.onclick = () => {
    // A dismissed unreachable banner stays dismissed until the stream actually recovers; without
    // this the next failed reconnect puts it straight back on screen.
    if (unreachableBannerOwned) {
      unreachableBannerOwned = false;
      unreachableDismissed = true;
    }
    setChromeOutdated(false);
  };
}
document.addEventListener("mousedown", (event) => {
  const target = /** @type {Node} */ (event.target);
  if (!moreMenu.hidden && !moreWrap.contains(target)) setMenuOpen(moreButton, moreMenu, false);
  if (warningsDrawerOpen && !warningsWrap.contains(target)) closeWarningsDrawer();
  if (revisionsDrawerOpen && !revisionsWrap.contains(target)) closeRevisionsDrawer();
});
// A non-modal popover closes when focus leaves it, so keyboard users are never stranded inside a
// panel they cannot see the end of.
warningsWrap.addEventListener("focusout", (event) => {
  const next = /** @type {Node | null} */ (event.relatedTarget);
  if (warningsDrawerOpen && next && !warningsWrap.contains(next)) closeWarningsDrawer();
});
revisionsWrap.addEventListener("focusout", (event) => {
  const next = /** @type {Node | null} */ (event.relatedTarget);
  if (revisionsDrawerOpen && next && !revisionsWrap.contains(next)) closeRevisionsDrawer();
});
whiteboardCloseButton.onclick = closeWhiteboard;
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape") {
    if (!whiteboardOverlay.hidden) {
      closeWhiteboard();
    } else if (!shareDialog.hidden) {
      closeShareDialog();
    } else if (revisionsDrawerOpen) {
      closeRevisionsDrawer({ restoreFocus: true });
    } else if (warningsDrawerOpen) {
      closeWarningsDrawer({ restoreFocus: true });
    } else if (!moreMenu.hidden) {
      closeMenus();
    } else if (sheetOpen && isMobileSheet()) {
      setSheetOpen(false);
    } else {
      closeMenus();
    }
  }
});
// Capture phase so the mode hotkey fires no matter where focus is in the chrome - including
// mid-keystroke in chatInput or an annotation-card textarea - without disturbing normal typing.
document.addEventListener(
  "keydown",
  (event) => {
    if (!isModeToggleHotkeyEvent(event)) return;
    event.preventDefault();
    toggleAnnotationMode();
  },
  true,
);
frame.addEventListener("load", () => {
  artifactFrameLoaded = true;
  syncAnnotationViewport();
  if (artifactSpokeToken !== artifactLoadToken) armArtifactAvailabilityProbe(artifactLoadToken);
  postToFrame({ type: "lavish:setAnnotationMode", enabled: annotation && !ended });
  // Disclosures set scrollable height; restore the viewport-positioned card after scrolling. The
  // details message goes out on every load: it is what lets the SDK start reporting disclosures.
  const { details, card, fields, unqueued } = lastReviewState || {};
  postToFrame({ type: "lavish:restoreReviewState", state: { details: Array.isArray(details) ? details : [] } });
  // Replay the pre-reload scroll position so hot reloads don't jump the artifact to the top.
  postToFrame({ type: "lavish:restoreScroll", x: lastScroll.x, y: lastScroll.y });
  if (card || (Array.isArray(fields) && fields.length)) {
    const state = { card, fields, ...(unqueued ? { unqueued } : {}) };
    postToFrame({ type: "lavish:restoreReviewState", state });
  }
  postQueuedAnchors(true);
  postQueuedQuestions(true);
  if (overlayIndex !== null) {
    inlineWhiteboardChannels.delete(overlayIndex);
    postToFrame({ type: "lavish:suspendWhiteboard", diagramIndex: overlayIndex });
  }
  if (revealHeldForReplay) {
    revealHeldForReplay = false;
    handleLayoutGatePass();
  }
});

initializeLayoutGate();

// WebSockets leave the browser's HTTP connection pool free for sends and artifact loads.
const events = new Map();
let eventReconnectDelayMs = 500;
function connectLiveEvents() {
  const protocol = location.protocol === "https:" ? "wss:" : "ws:";
  const socket = new WebSocket(protocol + "//" + location.host + "/events/" + encodeURIComponent(key));
  socket.addEventListener("open", () => {
    eventReconnectDelayMs = 500;
    const wasUnreachable = liveEventFailures >= LIVE_EVENT_UNREACHABLE_FAILURES;
    liveEventFailures = 0;
    if (wasUnreachable) renderSheetSummary();
    unreachableDismissed = false;
    if (unreachableBannerOwned) {
      unreachableBannerOwned = false;
      setChromeOutdated(false);
    }
    // A draft save that failed while Folio was away is retried as soon as it is back.
    if (draftSaveFailed) saveDraftsNow();
    refreshLayoutWarnings();
  });
  socket.addEventListener("message", (message) => {
    try {
      const { type, data } = JSON.parse(message.data);
      return events.get(type)?.(data || {});
    } catch {
      // Ignore malformed frames; a later event or reconnect can recover the stream.
    }
  });
  socket.addEventListener("close", () => {
    liveEventFailures += 1;
    noteLiveEventsUnreachable();
    if (liveEventFailures === LIVE_EVENT_UNREACHABLE_FAILURES) renderSheetSummary();
    setTimeout(connectLiveEvents, eventReconnectDelayMs);
    eventReconnectDelayMs = Math.min(eventReconnectDelayMs * 2, 5000);
  });
}

// Raise the existing banner once the stream has been down long enough to mean it, and never
// against an ended session or a banner someone else owns. Reconnecting retires it.
function noteLiveEventsUnreachable() {
  if (liveEventFailures < LIVE_EVENT_UNREACHABLE_FAILURES) return;
  if (ended || unreachableDismissed || unreachableBannerOwned) return;
  if (outdatedBanner && !outdatedBanner.hidden) return;
  unreachableBannerOwned = true;
  setChromeOutdated(true, "");
}

events.set("reload", (data) => {
  resetFrame().then((reloaded) => {
    if (reloaded) refreshWhiteboardSource();
  });
  // The server sends the page file's mtime; a sibling-asset reload leaves it unchanged. Display
  // only, after the reload has started, so it can never hold the reload back.
  markPageSaved(data?.saved_at);
});
events.set("chrome-reload", (data) => reloadAfterServerRestart(String(data.reason || "")));
// The replacement server serves a different artifact's review. This page keeps working against
// it; it is only running the previous version of the chrome, which is the user's to act on.
events.set("chrome-outdated", (data) => setChromeOutdated(true, String(data.reason || "")));
events.set("agent-reply", (data) => {
  const entry = {
    ...data,
    role: "agent",
    text: String(data.text || ""),
    ...(data.at ? { at: String(data.at) } : {}),
  };
  if (addChat(entry)) displayedChat.push(entry);
  noteAgentReply(entry.text);
  renderAgentSession();
});
events.set("agent-session", (data) => setOwnerClosed(data.closed === true));
events.set("chat-sync", (data) => {
  rememberChatAckIds(data.ack_ids);
  syncChat(data.chat || [], data.chat_revision);
});
events.set("agent-presence", (data) => setAgentPresence(data.mode === "external-listener" ? "external" : data.state));
events.set("layout-warnings", (data) => setLayoutWarnings(data.warnings || []));
events.set("ended", () => markSessionEnded());
connectLiveEvents();

// Folio: the server keeps no unsent notes for a review link, so this tab saves none there.
draftTabId = viaLink ? "" : loadDraftTabId();
const restoredDraftCount = adoptStoredDrafts();
// Notes the server does not hold yet (a tab opened before drafts were kept) go up at once.
saveDraftsNow();
window.addEventListener("pagehide", flushDraftsOnHide);
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden") flushDraftsOnHide();
});

dockSummaryReady = true;
applySheetState();
applyPanelCollapsed();
settleQueuedFromTranscript(initialChat, false);
render();
if (restoredDraftCount && !draftsReadOnly()) {
  showSendHint(
    restoredDraftCount === 1
      ? "Restored 1 unsent note saved with this review."
      : "Restored " + restoredDraftCount + " unsent notes saved with this review.",
    6000,
    false,
  );
}
setChromeOutdated(false);
setWarningsDrawerOpen(false);
renderWarnings();
initialChat.forEach((item) => addChat(item));
// Answers this tab still holds for a note move from the queue into the note's thread.
if (queued.some((prompt) => threadNoteId(prompt?.reply_to))) render();
retiredDrafts.forEach((text) => renderRetiredDraft(text));
setAgentPresence("waiting");
// The session already ended before this page (re)loaded, so there is no future live `ended` event
// to wait for - start read-only instead of looking live until a Send gets silently refused.
if (sessionData.initialEnded) markSessionEnded();

// Reaching this line is the only proof that this file parsed and ran to completion. The inline
// bootstrap already owns the gate's bounded escape if this script fails; retire only its separate
// boot-failure timer now that the full client has taken over.
const chromeBootWindow = /** @type {Record<string, any>} */ (/** @type {unknown} */ (window));
chromeBootWindow.__lavishChromeReady = true;
chromeBootWindow.__lavishCancelChromeBootFailsafe?.();
