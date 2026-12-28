import { normalizeAgentCwd } from "./project-info.js";
import crypto from "node:crypto";
import { readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import {
  applyDiagnosticPass,
  dismissLayoutWarning as dismissWarningRecord,
  hasOutstandingRepairRequest,
  isSelectableLayoutWarning,
  layoutWarningPromptPayload,
  markObsoleteViewportWarnings,
  normalizeLayoutWarningsTarget,
  normalizeStoredWarnings,
  queueLayoutWarnings as queueWarningRecords,
  serializeLayoutWarnings,
} from "./layout-warnings.js";
import { AsyncMutex } from "./async-mutex.js";
import {
  boundStoredChat,
  chatEntryForPrompt,
  collectChatAckIds,
  confirmDelivery,
  findNoteRoot,
  markPreReceipt,
  normalizeNoteId,
  normalizePromptId,
  noteQuote,
  reserveDelivery,
  stampDelivered,
  stampDone,
  stampWorking,
  unstampDelivery,
} from "./chat-messages.js";
import { normalizeMermaidNodeTarget } from "./mermaid-node.js";
import {
  applyDraftWrite,
  draftAttachmentIds,
  hasServableDrafts,
  pruneSentDrafts,
  storedDraftSeq,
} from "./review-drafts.js";
import { EXCALIDRAW_SCENE_TARGET_TYPE, normalizeExcalidrawSceneTarget } from "./whiteboard-core.js";

export const LAYOUT_WARNINGS_TARGET_TYPE = "layout-warnings";
const MAX_ARTIFACT_FAILURES = 20;
// How long a just-delivered attachment stays referenced after `takeFeedback`
// hands its path to the agent. The sweeper's reference set is built from PENDING
// prompts, which delivery clears - so without this window an attachment that is
// TTL-expired or disk-cap-eligible becomes sweepable at the exact moment the agent
// starts reading it. It is a bounded read window, not a second lifetime: the TTL
// and the disk cap must still be able to reclaim delivered bytes eventually.
export const ATTACHMENT_DELIVERY_GRACE_MS = 60 * 60 * 1000; // 1 hour

// A whole POST /prompts batch is one user's queued annotations, so its total image
// count is small in every real use. Bounding it is what keeps the resolver work
// below O(payload size) while the store's global lock is held. It bounds ONE
// request; prompts accumulate across requests until a poll drains them, so it says
// nothing about how much a single delivery carries.
export const MAX_REQUEST_ATTACHMENT_REFS = 256;

// Bounds only the retained HISTORY of earlier deliveries - state.json is rewritten
// wholesale on every store operation, so the list cannot grow forever.
//
// It deliberately does NOT bound the current delivery. The invariant is structural,
// not numeric: whatever `takeFeedback` just handed the agent is retained in full,
// however large, and this cap only decides how much older history rides along. Any
// number chosen here would be wrong, because pending prompts accumulate across an
// unbounded number of accepted requests - so a single poll can legitimately deliver
// far more than any one request may queue. Trimming the current delivery to fit a
// constant is what reopens the hole this retention exists to close.
export const MAX_DELIVERED_ATTACHMENTS = 256;

export class SessionStore {
  constructor(file) {
    this.file = file;
    // One mutex serializes every state.json read-modify-write and the server's
    // attachment disk lifecycle sections through runExclusive.
    this.lock = new AsyncMutex();
    // Hot copies of `session.artifact_load`, which is the durable record. A process that did not
    // issue the load reads it back through `#activeArtifactLoad` the first time it is asked for.
    this.artifactLoads = new Map();
    this.chromeLoadContexts = new Map();
  }

  // The one reader of the active load. It exists because the load outlives the process that
  // issued it: an upgrade restart replaces the server under a reviewer who never asked for it,
  // and a load this store merely forgot is not a load that ended. Whether a token is still
  // current is decided by `beginArtifactLoad` alone - nothing else may retire one.
  #activeArtifactLoad(session) {
    const cached = this.artifactLoads.get(session.key);
    if (cached) return cached;
    const restored = restoreArtifactLoad(session.artifact_load);
    if (!restored) return undefined;
    this.artifactLoads.set(session.key, restored);
    // The handoff that owns this load is part of the same record. Restoring the load without it
    // would hand the review to whichever tab re-handshakes first, so a restart would decide the
    // single-reviewer question that only an explicit takeover is allowed to decide. A handoff
    // this process has already issued is newer than the record and always wins.
    if (!this.chromeLoadContexts.has(session.key)) {
      this.chromeLoadContexts.set(session.key, restored.handoffToken);
    }
    return restored;
  }

  async listSessions() {
    return this.runExclusive(async () => {
      const state = await this.readState();
      return Object.values(state.sessions).sort((a, b) => a.file.localeCompare(b.file));
    });
  }

  async findByFile(file) {
    const absolute = await canonicalFile(file);
    return this.runExclusive(async () => {
      const state = await this.readState();
      return state.sessions[sessionKey(absolute)] || null;
    });
  }

  async findByKey(key) {
    return this.runExclusive(async () => {
      const state = await this.readState();
      return state.sessions[key] || null;
    });
  }

  async upsertSession(file, url, { ownerSessionId = "", agentCwd = "" } = {}) {
    // `canonicalFile` (a realpath) does not touch state, so resolve it before
    // taking the lock and keep only the read-modify-write inside the critical
    // section.
    const absolute = await canonicalFile(file);
    return this.lock.runExclusive(() => this.#upsertSessionLocked(absolute, url, ownerSessionId, agentCwd));
  }

  async #upsertSessionLocked(absolute, url, ownerSessionId = "", agentCwd = "") {
    const key = sessionKey(absolute);
    const state = await this.readState();
    const existing = state.sessions[key] || {};
    const existingPrompts = existing.prompts || [];
    const existingStatus = existing.status === "ended" ? "open" : existing.status || "open";
    const session = {
      key,
      file: absolute,
      url,
      status: existingStatus === "feedback" && existingPrompts.length === 0 ? "open" : existingStatus,
      pending_prompts: existing.pending_prompts || 0,
      prompts: existingPrompts,
      // The warning inbox is durable review state, not deliverable feedback: reopening a session
      // must never silently drop unresolved warnings the user has not triaged yet.
      layout_warnings: normalizeStoredWarnings(existing.layout_warnings),
      artifact_revision: normalizeRevision(existing.artifact_revision),
      // The reviewer's open tab is holding this token, so reopening the artifact must not retire
      // it: only a newer `beginArtifactLoad` retires a load.
      artifact_load: normalizeStoredArtifactLoad(existing.artifact_load),
      artifact_failures: Array.isArray(existing.artifact_failures) ? existing.artifact_failures : [],
      // Carried across a reopen on purpose: this list is what keeps a just-delivered
      // attachment out of the sweeper's reach, and re-opening the artifact during the
      // grace window would otherwise erase that protection while the agent is still
      // reading the path. Every field this constructor omits is silently dropped, so
      // any new session field must be added here too.
      delivered_attachments: Array.isArray(existing.delivered_attachments) ? existing.delivered_attachments : [],
      dom_snapshot: existing.dom_snapshot || "",
      chat: existing.chat || [],
      chat_revision: normalizeRevision(existing.chat_revision),
      // Compact prompt_id acks for bubbles evicted by the stored-chat byte bound. Reopening
      // must keep them: they are the settlement/dedup source once the visible entry is gone.
      chat_ack_ids: Array.isArray(existing.chat_ack_ids) ? existing.chat_ack_ids : [],
      // The reviewer's unsent notes (src/review-drafts.js). Reopening must keep them: restoring
      // them in the reopened review is the point of storing them.
      ...(existing.drafts && typeof existing.drafts === "object" ? { drafts: existing.drafts } : {}),
      // Counts the takes that stamped or reserved chat entries (docs/delivery-acks.md). Reset on reopen
      // and a later restore could un-stamp an older take's entries, so it is carried like chat.
      delivery_seq: normalizeRevision(existing.delivery_seq),
      // The last take of the rounds that have ended. Reopening starts a new round: a note an ended
      // round left at Seen stays Seen, because a later round's edit or reply is not about it.
      closed_delivery_seq: normalizeRevision(
        existing.status === "ended" ? existing.delivery_seq : existing.closed_delivery_seq,
      ),
      // Folio: the last note id minted (`n<seq>`). Carried so a reopened page never reuses an id
      // the agent may still answer with `--to`.
      note_seq: normalizeRevision(existing.note_seq),
      // Folio: the agent session that opened the page owns its feedback. Opening is an explicit
      // act, so a different agent session that opens the same file takes ownership over.
      ...(normalizeOwnerSessionId(ownerSessionId) || existing.owner_session_id
        ? { owner_session_id: normalizeOwnerSessionId(ownerSessionId) || existing.owner_session_id }
        : {}),
      // Folio: a batch handed to an acking poll stays here until the agent acks it, so a poll
      // that dies after the server wrote the response still gets it again next time.
      ...(isUnackedDelivery(existing.unacked_delivery) ? { unacked_delivery: existing.unacked_delivery } : {}),
      // Folio: the folder the opening agent session works in names the project of a page that
      // sits outside any project (a scratchpad). The latest opener's folder wins, like ownership.
      ...(normalizeAgentCwd(agentCwd) || normalizeAgentCwd(existing.agent_cwd)
        ? { agent_cwd: normalizeAgentCwd(agentCwd) || normalizeAgentCwd(existing.agent_cwd) }
        : {}),
      updated_at: new Date().toISOString(),
    };
    state.sessions[key] = session;
    await this.writeState(state);
    return session;
  }

  // `options.resolveAttachment(key, id) => Promise<metadata|null>` is the trust
  // boundary for image attachments: a prompt only ever carries the client's
  // claimed `id` (and display `name`); every authoritative field (absolute path,
  // mime, byte size, dimensions) is re-derived from disk here, so a crafted
  // `/prompts` POST cannot point an attachment at an arbitrary file. Without a
  // resolver, unresolved attachments are dropped rather than trusted.
  async queuePrompts(key, payload, options = {}) {
    // The whole read -> resolve -> write path runs under the store's single lock so
    // it is atomic against a concurrent poll's `takeFeedback` / `recordLayoutWarnings`
    // (E1) AND against the sweeper's reference snapshot + delete and upload finalize,
    // which the server runs under the same lock via `runExclusive` (D5).
    return this.lock.runExclusive(() => this.#queuePromptsLocked(key, payload, options));
  }

  async #queuePromptsLocked(key, payload, options) {
    const state = await this.readState();
    const session = state.sessions[key];
    if (!session) {
      return null;
    }
    const prompts = Array.isArray(payload.prompts) ? payload.prompts : [];
    const shouldEndSession = Boolean(payload.endSession || payload.end_session);
    // `options.restore` re-queues a batch `takeFeedback` already removed (a poll whose client
    // disconnected before its response was written). Those prompts were accepted once already, so
    // restoring replays them verbatim: no layout-warning plan or conflict check to re-run and no
    // chat messages to re-append. Restored prompts are prepended to newer prompts, while newer
    // snapshots and failures are preserved. Attachments are still re-derived through the resolver,
    // because restore re-enters the same trust boundary.
    const restoring = options.restore === true;
    const alreadyEnded = session.status === "ended";
    // A session already ended by someone else (an agent's `folio-axi end`, or the user in
    // another tab) must not accept a further batch as if it were queued for delivery: no agent
    // will ever poll it again, so a 200 here would be a promise the server cannot keep. This
    // applies even to a batch that also requests `endSession` - a redundant end of an
    // already-ended session is still a late batch nobody will read. Only `restore` is exempt,
    // because it never originated a new POST: it replays a batch `takeFeedback` already
    // accepted and removed, and its payload never sets `endSession`. A batch that ends a session
    // that is not yet ended is unaffected, because `alreadyEnded` is false for that call.
    if (alreadyEnded && !restoring) {
      return { ended: true, ended_by: session.ended_by };
    }
    let normalized = prompts.map(normalizePrompt);
    if (!restoring) {
      const acknowledgedIds = new Set(
        [
          ...(session.chat || []).map((entry) => normalizePromptId(entry?.prompt_id)),
          ...(session.chat_ack_ids || []).map((id) => normalizePromptId(id)),
        ].filter(Boolean),
      );
      normalized = normalized.filter(({ prompt }) => {
        const promptId = normalizePromptId(prompt.prompt_id);
        if (!promptId) return true;
        if (acknowledgedIds.has(promptId)) return false;
        acknowledgedIds.add(promptId);
        return true;
      });
    }
    const normalizedPrompts = normalized.map((entry) => entry.prompt);
    // Resolve every attachment BEFORE mutating anything. If any prompt's images
    // can't be fully honored - malformed, an unknown id, or over the per-prompt
    // count/byte cap - reject the WHOLE batch and persist nothing (C4). Silently
    // truncating here while returning success would drop images the user attached,
    // and the chrome would clear its queue believing they were delivered.
    const rejected = boundAttachmentRefs(normalized, options);
    if (!rejected.length) {
      for (const prompt of normalizedPrompts) {
        const { resolved, rejected: promptRejected } = await resolvePromptAttachments(prompt.attachments, key, options);
        if (promptRejected.length) rejected.push(...promptRejected);
        if (resolved.length > 0) prompt.attachments = resolved;
        else delete prompt.attachments;
      }
    }
    // Nothing reached an agent, so the Seen stamps that take wrote come off again - only that
    // take's: a note queued in the window is unstamped already and is delivered by the next take.
    // This holds whether or not the batch can be put back: a refused restore loses the prompts, and
    // a note left Seen would then claim a delivery that never happened.
    const deliverySeq = restoring ? normalizeRevision(payload.delivery_seq) : 0;
    const unstamped = deliverySeq > 0 && unstampDelivery(session.chat, deliverySeq);
    if (unstamped) session.chat_revision = normalizeRevision(session.chat_revision) + 1;
    if (rejected.length) {
      if (unstamped) await this.writeState(state);
      return {
        rejected: rejected.slice(0, MAX_REPORTED_ATTACHMENT_REJECTIONS),
        caps: {
          maxPerPrompt: Number.isFinite(options.maxPerPrompt) ? options.maxPerPrompt : null,
          maxPromptBytes: Number.isFinite(options.maxPromptBytes) ? options.maxPromptBytes : null,
        },
      };
    }

    const revision = normalizeRevision(session.artifact_revision);
    const at = new Date().toISOString();
    let warnings = normalizeStoredWarnings(session.layout_warnings);
    let acceptedPrompts;
    if (restoring) {
      acceptedPrompts = normalizedPrompts;
    } else {
      const layoutPlans = [];
      const conflicts = new Set();
      for (const prompt of normalizedPrompts) {
        const warningIds = layoutWarningPromptIds(prompt);
        if (warningIds === null) {
          layoutPlans.push({
            prompt,
            warningIds: null,
            expectedRevision: null,
            conflicts: [],
            queueIds: [],
            hadKnownWarning: false,
          });
          continue;
        }
        const plan = planLayoutWarningPrompt(warnings, prompt, revision);
        for (const id of plan.conflicts) conflicts.add(id);
        layoutPlans.push({ prompt, ...plan });
      }
      if (conflicts.size > 0) {
        return {
          conflict: true,
          session,
          warning_ids: [...conflicts],
          warnings: serializeLayoutWarnings(warnings),
        };
      }
      acceptedPrompts = [];
      for (const plan of layoutPlans) {
        if (plan.warningIds === null) {
          acceptedPrompts.push(plan.prompt);
          continue;
        }
        const result = queueWarningRecords(warnings, plan.queueIds, { revision, at });
        warnings = result.warnings;
        if (result.queued.length > 0 || !plan.hadKnownWarning) acceptedPrompts.push(plan.prompt);
      }
    }
    session.layout_warnings = warnings;
    // Every accepted prompt with something to display joins the transcript, not only composer
    // messages: the notes a reviewer sends are the half of the conversation the panel used to
    // lose on send. Folio: each such note gets the page's next note id, on its transcript entry and
    // on the prompt the agent receives, and a thread answer is tied to its note's thread here.
    const userMessages = [];
    if (!restoring) {
      let noteSeq = lastNoteNumber(session);
      for (const prompt of acceptedPrompts) {
        // Only a restore keeps a note id it was handed: the server numbers new notes itself. The same
        // goes for the mark of a prompt that came through the page's review link.
        delete prompt.note;
        if (options.viaLink === true) prompt.via = "link";
        else delete prompt.via;
        resolveThreadAnswer(prompt, session.chat);
        const entry = chatEntryForPrompt(prompt, at);
        if (!entry) continue;
        noteSeq += 1;
        session.note_seq = noteSeq;
        prompt.note = "n" + noteSeq;
        entry.note_id = prompt.note;
        userMessages.push(entry);
      }
    }
    const existingPrompts = Array.isArray(session.prompts) ? session.prompts : [];
    const storedPrompts = restoring ? acceptedPrompts.map(noteFieldsFirst) : acceptedPrompts.map(agentFacingPrompt);
    session.prompts = restoring ? [...storedPrompts, ...existingPrompts] : [...existingPrompts, ...storedPrompts];
    // A sent note is no longer a draft, in any tab's stored record. Done here, under the same
    // lock as the accept, because the tab that queued it may close before it writes its emptied
    // queue - and a stale record would bring the note back in the next tab as unsent.
    if (!restoring)
      pruneSentDrafts(
        session,
        prompts.map((prompt) => prompt?.prompt_id),
      );
    session.chat = [...(session.chat || []), ...userMessages];
    applyTranscriptBound(session);
    if (userMessages.length > 0) session.chat_revision = normalizeRevision(session.chat_revision) + 1;
    if (restoring) {
      const restoredFailures = Array.isArray(payload.artifact_failures)
        ? JSON.parse(JSON.stringify(payload.artifact_failures))
        : [];
      const existingFailures = Array.isArray(session.artifact_failures) ? session.artifact_failures : [];
      session.artifact_failures = mergeArtifactFailures(restoredFailures, existingFailures).failures;
    }
    session.pending_prompts = session.prompts.length;
    const restoredSnapshot = String(payload.domSnapshot || payload.dom_snapshot || "");
    if (!restoring || (existingPrompts.length === 0 && !session.dom_snapshot)) {
      session.dom_snapshot = restoredSnapshot;
    }
    session.status =
      shouldEndSession || alreadyEnded
        ? "ended"
        : session.prompts.length > 0 ||
            (restoring && Array.isArray(session.artifact_failures) && session.artifact_failures.length > 0)
          ? "feedback"
          : "open";
    if (shouldEndSession) session.ended_by = "user";
    session.updated_at = new Date().toISOString();
    await this.writeState(state);
    return { ...session, fresh_feedback: !restoring && acceptedPrompts.length > 0 };
  }

  // One tab's unsent notes and open-card text, mirrored from the chrome as they change
  // (src/review-drafts.js). Returns null for an unknown session and `{ ended: true }` for an ended
  // one; state.json is rewritten only when the stored drafts actually changed (`changed` is false
  // only for a write whose seq is not above the stored one). `updated_at` is left
  // alone: a draft is not something the agent or the page index needs to see.
  async saveDrafts(key, payload) {
    return this.runExclusive(async () => {
      const state = await this.readState();
      const session = state.sessions[key];
      if (!session) return null;
      if (session.status === "ended") return { ended: true, ended_by: session.ended_by };
      const changed = applyDraftWrite(session, payload);
      if (changed) await this.writeState(state);
      // A write that was not newer is reported with the stored seq, so the chrome can go above it.
      return { changed, seq: storedDraftSeq(session, payload?.tab) };
    });
  }

  async issueReviewerHandoff(key) {
    return this.runExclusive(async () => {
      const state = await this.readState();
      const session = state.sessions[key];
      if (!session) {
        return null;
      }
      const chromeLoadToken = crypto.randomBytes(24).toString("base64url");
      this.chromeLoadContexts.set(key, chromeLoadToken);
      const activeLoad = this.#activeArtifactLoad(session);
      return {
        session,
        chrome_load_token: chromeLoadToken,
        artifact_revision: activeLoad?.artifactRevision ?? normalizeRevision(session.artifact_revision),
        artifact_load_token: activeLoad?.artifactLoadToken || "",
        artifact_load_sequence: activeLoad?.requestSequence || 0,
      };
    });
  }

  /** @returns {Promise<any>} */
  async beginArtifactLoad(key, { requestId = "", requestSequence = 0, handoffToken = "" } = {}) {
    return this.runExclusive(async () => {
      const state = await this.readState();
      const session = state.sessions[key];
      if (!session) {
        return null;
      }
      const normalizedRequestId = String(requestId || "");
      const parsedRequestSequence = Number(requestSequence);
      const normalizedRequestSequence =
        Number.isSafeInteger(parsedRequestSequence) && parsedRequestSequence > 0 ? parsedRequestSequence : 0;
      const normalizedHandoffToken = String(handoffToken || "");
      // Read the load first: restoring it is also what re-establishes the handoff that owns it,
      // so a reviewer whose server was replaced is not answered `no-handoff` for holding a
      // capability that is still the current one.
      const activeLoad = this.#activeArtifactLoad(session);
      const activeHandoffToken = this.chromeLoadContexts.get(key) || "";
      const staleResult = (status) => ({
        session,
        stale: status,
        artifact_revision: activeLoad?.artifactRevision ?? normalizeRevision(session.artifact_revision),
        artifact_load_token: activeLoad?.artifactLoadToken || "",
      });
      if (!activeHandoffToken || !normalizedHandoffToken) {
        return staleResult("no-handoff");
      }
      if (normalizedHandoffToken !== activeHandoffToken) {
        return staleResult("superseded");
      }
      if (
        normalizedRequestId &&
        activeLoad?.requestId === normalizedRequestId &&
        activeLoad.handoffToken === normalizedHandoffToken
      ) {
        return {
          session,
          artifact_revision: activeLoad.artifactRevision,
          artifact_load_token: activeLoad.artifactLoadToken,
        };
      }
      if (
        normalizedRequestSequence > 0 &&
        activeLoad?.handoffToken === normalizedHandoffToken &&
        activeLoad.requestSequence > normalizedRequestSequence
      ) {
        return staleResult("out-of-order");
      }
      const artifactRevision = normalizeRevision(session.artifact_revision) + 1;
      const artifactLoadToken = crypto.randomBytes(24).toString("base64url");
      const load = {
        artifactRevision,
        artifactLoadToken,
        lastPassSequence: 0,
        requestId: normalizedRequestId,
        requestSequence: normalizedRequestSequence,
        handoffToken: normalizedHandoffToken,
      };
      this.artifactLoads.set(key, load);
      session.artifact_load = serializeArtifactLoad(load);
      session.artifact_revision = artifactRevision;
      session.updated_at = new Date().toISOString();
      await this.writeState(state);
      return { session, artifact_revision: artifactRevision, artifact_load_token: artifactLoadToken };
    });
  }

  async verifyArtifactLoad(key, artifactLoadToken, artifactRevision) {
    return this.runExclusive(async () => {
      const state = await this.readState();
      const session = state.sessions[key];
      if (!session) {
        return null;
      }
      const load = this.#activeArtifactLoad(session);
      const revision = parseRevisionValue(artifactRevision);
      const valid = Boolean(
        load &&
        String(artifactLoadToken || "") &&
        String(artifactLoadToken) === load.artifactLoadToken &&
        revision === load.artifactRevision,
      );
      return {
        session,
        valid,
        artifact_revision: load?.artifactRevision ?? normalizeRevision(session.artifact_revision),
        artifact_load_token: load?.artifactLoadToken || "",
      };
    });
  }

  // Fold one browser diagnostic pass into the passive warning inbox. This deliberately does NOT
  // touch session status or queue feedback: detection alone must never wake an agent.
  /**
   * @param {{ viewportClasses?: string[] }} [options]
   */
  async recordLayoutDiagnostics(key, payload, options = {}) {
    return this.runExclusive(async () => {
      const viewportClasses = options.viewportClasses;
      const state = await this.readState();
      const session = state.sessions[key];
      if (!session) {
        return null;
      }
      const revision = normalizeRevision(session.artifact_revision);
      const load = this.#activeArtifactLoad(session);
      const artifactLoadToken = String(payload?.artifact_load_token || payload?.artifactLoadToken || "");
      const reportedRevision = parseDiagnosticRevision(payload);
      const passSequence = parsePassSequence(payload);
      if (
        !load ||
        artifactLoadToken !== load.artifactLoadToken ||
        !reportedRevision.present ||
        reportedRevision.value !== load.artifactRevision ||
        !passSequence.present ||
        passSequence.value <= load.lastPassSequence
      ) {
        return {
          session,
          changed: false,
          stale: true,
          warnings: serializeLayoutWarnings(session.layout_warnings),
        };
      }
      load.lastPassSequence = passSequence.value;
      const at = new Date().toISOString();
      const pass = applyDiagnosticPass(session.layout_warnings, {
        complete: payload.complete !== false,
        targetPresenceComplete: payload.target_presence_complete === true || payload.targetPresenceComplete === true,
        viewportWidth: payload.viewport_width ?? payload.viewportWidth,
        findings: payload.findings || payload.layout_warnings || payload.layoutWarnings || [],
        revision,
        at,
      });
      let warnings = pass.warnings;
      let changed = pass.changed;
      if (viewportClasses) {
        const obsolete = markObsoleteViewportWarnings(warnings, viewportClasses, { at, revision });
        warnings = obsolete.warnings;
        changed = changed || obsolete.changed;
      }
      if (!changed) {
        return { session, changed: false, warnings: serializeLayoutWarnings(warnings) };
      }
      session.layout_warnings = warnings;
      // Ride along with a write this pass was already making. The pass fence is deliberately NOT
      // worth a write of its own: a repeat pass that changes no warning must not rewrite
      // state.json, and a fence restored one pass behind only re-admits a pass whose findings
      // `applyDiagnosticPass` already treats as the same answer.
      session.artifact_load = serializeArtifactLoad(load);
      session.updated_at = at;
      await this.writeState(state);
      return { session, changed: true, warnings: serializeLayoutWarnings(warnings) };
    });
  }

  // Prepare the user's explicit triage action. The ordinary prompt queue commits it when sent.
  async prepareLayoutWarningFixes(key, ids) {
    return this.runExclusive(async () => {
      const state = await this.readState();
      const session = state.sessions[key];
      if (!session) {
        return null;
      }
      const revision = normalizeRevision(session.artifact_revision);
      const at = new Date().toISOString();
      const result = queueWarningRecords(session.layout_warnings, ids, { revision, at });
      if (!result.queued.length) {
        return { session, queued: [], prompt: null, warnings: serializeLayoutWarnings(session.layout_warnings) };
      }
      return {
        session,
        queued: result.queued,
        prompt: layoutWarningPromptPayload(result.queued),
        warnings: serializeLayoutWarnings(session.layout_warnings),
      };
    });
  }

  async dismissLayoutWarning(key, id) {
    return this.runExclusive(async () => {
      const state = await this.readState();
      const session = state.sessions[key];
      if (!session) {
        return null;
      }
      const revision = normalizeRevision(session.artifact_revision);
      const result = dismissWarningRecord(session.layout_warnings, id, { revision });
      if (!result.changed) {
        return { session, changed: false, warnings: serializeLayoutWarnings(session.layout_warnings) };
      }
      session.layout_warnings = result.warnings;
      session.updated_at = new Date().toISOString();
      await this.writeState(state);
      return { session, changed: true, warnings: serializeLayoutWarnings(result.warnings) };
    });
  }

  // The narrow fatal path: failures that make the review itself unusable (the artifact cannot be
  // served, or one of its own local assets cannot be loaded). These are NOT layout findings and
  // do not enter the passive inbox - they still reach the agent immediately, because there is no
  // usable review for the user to triage from.
  async recordArtifactFailures(key, payload) {
    return this.runExclusive(async () => {
      const state = await this.readState();
      const session = state.sessions[key];
      if (!session) {
        return null;
      }
      const load = this.#activeArtifactLoad(session);
      const artifactLoadToken = String(payload?.artifact_load_token || payload?.artifactLoadToken || "");
      const reportedRevision = parseDiagnosticRevision(payload);
      if (
        !load ||
        artifactLoadToken !== load.artifactLoadToken ||
        !reportedRevision.present ||
        reportedRevision.value !== load.artifactRevision
      ) {
        return { session, changed: false, stale: true };
      }
      const normalized = normalizeArtifactFailures(payload?.failures);
      const previous = Array.isArray(session.artifact_failures) ? session.artifact_failures : [];
      const { failures, changed } = mergeArtifactFailures(previous, normalized);
      if (!changed) {
        return { session, changed: false };
      }
      session.artifact_failures = failures;
      if (session.status !== "ended") session.status = "feedback";
      session.updated_at = new Date().toISOString();
      await this.writeState(state);
      return { session, changed: true };
    });
  }

  async listLayoutWarnings(key) {
    return this.runExclusive(async () => {
      const state = await this.readState();
      const session = state.sessions[key];
      if (!session) return null;
      return {
        warnings: serializeLayoutWarnings(session.layout_warnings),
        revision: normalizeRevision(session.artifact_revision),
      };
    });
  }

  async hasOutstandingLayoutRepairs(key) {
    return this.runExclusive(async () => {
      const state = await this.readState();
      const session = state.sessions[key];
      if (!session) return false;
      return normalizeStoredWarnings(session.layout_warnings).some(hasOutstandingRepairRequest);
    });
  }

  /**
   * Folio: `freshOnly` (the wake hook) never hands out a batch another taker has not acked: it
   * waits for that ack instead. `inFlightMs` (the other hooks) skips a batch handed out less than
   * that long ago, whose taker is about to ack it, so two takers never both deliver it.
   * `wake` (the wake hook) counts its hand-outs on the batch (`wake_handouts`); with
   * `maxWakeHandouts`, a batch it already handed out that often, never acked, is not handed to it
   * again, so a batch nobody acks cannot keep waking the session.
   * @returns {Promise<any>}
   */
  async takeFeedback(
    key,
    { ackable = false, freshOnly = false, inFlightMs = 0, wake = false, maxWakeHandouts = 0 } = {},
  ) {
    return this.runExclusive(async () => {
      const state = await this.readState();
      const session = state.sessions[key];
      if (!session) {
        return { status: "missing" };
      }
      // Folio: an earlier batch nobody acked is handed out again, ahead of anything newer.
      const unacked = ackable && isUnackedDelivery(session.unacked_delivery) ? session.unacked_delivery : null;
      if (unacked) {
        // Folio: only a batch an agent actually received is a redelivery. A take whose poll closed
        // before the response was written is marked `unsent` and goes out now as a first delivery.
        const neverSent = unacked.unsent === true;
        const handedAt = Date.parse(unacked.handed_at || unacked.at || "");
        const inFlight = !neverSent && Number.isFinite(handedAt) && Date.now() - handedAt < inFlightMs;
        if (freshOnly || inFlight) return { status: "waiting" };
        const wakeHandouts = Number(unacked.wake_handouts) || 0;
        if (wake && maxWakeHandouts > 0 && !neverSent && wakeHandouts >= maxWakeHandouts) {
          return { status: "waiting" };
        }
        retainDeliveredAttachments(session, unacked.prompts, Date.now());
        if (neverSent) {
          delete unacked.unsent;
        }
        if (wake) unacked.wake_handouts = wakeHandouts + 1;
        // Every hand-out restarts the in-flight window, so the state is always written.
        unacked.handed_at = new Date().toISOString();
        recordHandout(session, unacked, unacked.handed_at);
        await this.writeState(state);
        const pending = (session.prompts || []).length > 0 || (session.artifact_failures || []).length > 0;
        const result = {
          status: "feedback",
          prompts: unacked.prompts,
          dom_snapshot: unacked.dom_snapshot || "",
          ...(unacked.artifact_failures?.length ? { artifact_failures: unacked.artifact_failures } : {}),
          ...(session.status === "ended" && !pending ? { session_ended: true, ended_by: session.ended_by } : {}),
          delivery_id: unacked.id,
          ...(neverSent ? {} : { redelivered: true }),
        };
        return result;
      }
      const freshPrompts = session.prompts || [];
      // Prompts queued before the session ended (a browser send-and-end) must still reach the
      // agent, so deliver them before reporting the ended state; the next poll then sees ended.
      const prompts = freshPrompts;
      // Layout warnings stay passive until the user queues them. Only fatal artifact
      // failures can reach the agent without explicit user action.
      const freshFailures = Array.isArray(session.artifact_failures) ? session.artifact_failures : [];
      const artifactFailures = freshFailures;
      const alreadyEnded = session.status === "ended";
      if (prompts.length === 0 && artifactFailures.length === 0) {
        return alreadyEnded ? { status: "ended", ended_by: session.ended_by } : { status: "waiting" };
      }
      // Seen (docs/delivery-acks.md): this take drains every pending prompt and `queuePrompts`
      // shares this lock, so the user entries with no stamp are exactly this batch. The sequence
      // rides on the result so a closed-poll restore can undo only this take's stamps. An ackable
      // take only reserves the entries: the matching ack stamps them Seen.
      const deliverySeq = normalizeRevision(session.delivery_seq) + 1;
      const domSnapshot = session.dom_snapshot || "";
      const deliveryId = ackable ? crypto.randomBytes(8).toString("hex") : "";
      const result = {
        status: "feedback",
        dom_snapshot: domSnapshot,
        prompts,
        ...(artifactFailures.length > 0 ? { artifact_failures: artifactFailures } : {}),
        ...(alreadyEnded ? { session_ended: true, ended_by: session.ended_by } : {}),
        ...(freshPrompts.length > 0 && !deliveryId ? { delivery_seq: deliverySeq } : {}),
        ...(deliveryId ? { delivery_id: deliveryId } : {}),
      };
      if (deliveryId) {
        const takenAt = new Date().toISOString();
        session.unacked_delivery = {
          id: deliveryId,
          seq: freshPrompts.length > 0 ? deliverySeq : 0,
          at: takenAt,
          handed_at: takenAt,
          prompts,
          artifact_failures: artifactFailures,
          dom_snapshot: domSnapshot,
          ...(wake ? { wake_handouts: 1 } : {}),
        };
      }
      recordHandout(session, deliveryId ? session.unacked_delivery : null, new Date().toISOString());
      // Delivery clears pending prompts, so retain the attachment ids for a bounded
      // grace window while the polling agent opens the absolute paths it received.
      const deliveredNow = Date.now();
      retainDeliveredAttachments(session, prompts, deliveredNow);
      if (freshPrompts.length > 0) {
        session.delivery_seq = deliverySeq;
        if (deliveryId) {
          reserveDelivery(session.chat, deliverySeq);
        } else if (stampDelivered(session.chat, deliverySeq, new Date(deliveredNow).toISOString())) {
          session.chat_revision = normalizeRevision(session.chat_revision) + 1;
        }
      }
      session.prompts = [];
      session.artifact_failures = [];
      session.pending_prompts = 0;
      session.dom_snapshot = "";
      if (!alreadyEnded) {
        session.status = "open";
      }
      session.updated_at = new Date().toISOString();
      await this.writeState(state);
      return result;
    });
  }

  // Folio: the poll that took this batch closed before it got the response.
  async markDeliveryUnsent(key, deliveryId) {
    return this.runExclusive(async () => {
      const state = await this.readState();
      const session = state.sessions[key];
      const delivery = session?.unacked_delivery;
      if (!delivery || delivery.id !== deliveryId) return false;
      delivery.unsent = true;
      // It never reached the agent session, so it does not count as handed to it (Folio A1).
      if (typeof delivery.prior_handout_at === "string" && delivery.prior_handout_at) {
        session.last_handout_at = delivery.prior_handout_at;
      } else {
        delete session.last_handout_at;
      }
      await this.writeState(state);
      return true;
    });
  }

  // Folio: the agent has the batch. Only the delivery it names is cleared, so a late ack of an
  // older delivery never drops a newer one.
  async ackDelivery(key, deliveryId) {
    return this.runExclusive(async () => {
      const state = await this.readState();
      const session = state.sessions[key];
      if (!session) return { status: "missing" };
      const unacked = isUnackedDelivery(session.unacked_delivery) ? session.unacked_delivery : null;
      if (!unacked || unacked.id !== String(deliveryId || "")) return { status: "stale" };
      delete session.unacked_delivery;
      const at = new Date().toISOString();
      if (confirmDelivery(session.chat, normalizeRevision(unacked.seq), at)) {
        session.chat_revision = normalizeRevision(session.chat_revision) + 1;
      }
      session.updated_at = at;
      await this.writeState(state);
      return { status: "acked" };
    });
  }

  async setOwnerSession(key, ownerSessionId) {
    const owner = normalizeOwnerSessionId(ownerSessionId);
    if (!owner) return null;
    return this.runExclusive(async () => {
      const state = await this.readState();
      const session = state.sessions[key];
      if (!session) return null;
      if (session.owner_session_id === owner) return session;
      session.owner_session_id = owner;
      delete session.owner_closed_at;
      session.updated_at = new Date().toISOString();
      await this.writeState(state);
      return session;
    });
  }

  // Folio: the SessionEnd hook reports that an agent session is gone, so its pages can say that
  // nobody is going to read what is sent. `updated_at` is left alone: this is not page activity,
  // and it must not keep an ended page from being pruned. Returns the sessions that changed.
  async setOwnerSessionClosed(ownerSessionId, closed) {
    const owner = normalizeOwnerSessionId(ownerSessionId);
    if (!owner) return [];
    return this.runExclusive(async () => {
      const state = await this.readState();
      const changed = [];
      for (const session of Object.values(state.sessions)) {
        if (session?.owner_session_id !== owner || Boolean(session.owner_closed_at) === Boolean(closed)) continue;
        if (closed) session.owner_closed_at = new Date().toISOString();
        else delete session.owner_closed_at;
        changed.push(session);
      }
      if (changed.length > 0) await this.writeState(state);
      return changed;
    });
  }

  // The owner is back on this page (it polled or opened it). Returns null when nothing changed.
  async clearOwnerClosed(key) {
    return this.runExclusive(async () => {
      const state = await this.readState();
      const session = state.sessions[key];
      if (!session?.owner_closed_at) return null;
      delete session.owner_closed_at;
      await this.writeState(state);
      return session;
    });
  }

  // Folio (#373): a page whose HTML file was deleted can no longer be found through realpath.
  // Match the stored canonical path instead; Windows paths compare case-insensitively.
  async findByStoredFile(file) {
    const wanted = comparablePath(await canonicalMissingPath(String(file || "")));
    return this.runExclusive(async () => {
      const state = await this.readState();
      return Object.values(state.sessions).find((session) => comparablePath(session?.file || "") === wanted) || null;
    });
  }

  // Folio: ended sessions used to stay in state.json forever. Drop the ones that ended long ago
  // and have nothing left to deliver.
  async pruneEndedSessions(maxAgeMs, now = Date.now()) {
    return this.runExclusive(async () => {
      const state = await this.readState();
      const removed = [];
      for (const [key, session] of Object.entries(state.sessions)) {
        if (session?.status !== "ended") continue;
        if (Array.isArray(session.prompts) && session.prompts.length > 0) continue;
        if (isUnackedDelivery(session.unacked_delivery)) continue;
        if (Array.isArray(session.artifact_failures) && session.artifact_failures.length > 0) continue;
        // A page the server ended as stale keeps its old `updated_at`; its window starts at `ended_at`.
        const stamps = [session.updated_at, session.ended_at]
          .map((value) => Date.parse(value || ""))
          .filter((value) => Number.isFinite(value));
        if (stamps.length === 0 || now - Math.max(...stamps) < maxAgeMs) continue;
        delete state.sessions[key];
        removed.push(key);
      }
      if (removed.length > 0) await this.writeState(state);
      return removed;
    });
  }

  // Folio: an open page nobody came back to used to stay open, and in state.json, for ever. End the
  // ones untouched for `maxAgeMs` that have nothing waiting and that `isBusy` does not vouch for (a
  // live poll or browser, which only the server knows). They end as agent-ended, so a plain open
  // brings the page and its conversation back, and `ended_reason` records that nobody chose this.
  // `updated_at` is left alone - it still says when the page was last used - so
  // `pruneEndedSessions` counts the retention window from `ended_at`.
  /**
   * @param {number} maxAgeMs
   * @param {{ now?: number, isBusy?: (key: string) => boolean }} [options]
   */
  async endStaleSessions(maxAgeMs, { now = Date.now(), isBusy = () => false } = {}) {
    return this.runExclusive(async () => {
      const state = await this.readState();
      const ended = [];
      for (const session of Object.values(state.sessions)) {
        if (!session || session.status === "ended") continue;
        if (Array.isArray(session.prompts) && session.prompts.length > 0) continue;
        if (isUnackedDelivery(session.unacked_delivery)) continue;
        if (Array.isArray(session.artifact_failures) && session.artifact_failures.length > 0) continue;
        // The reviewer's unsent notes are waiting too: ending the page would freeze them unsent.
        if (hasServableDrafts(session)) continue;
        const updated = Date.parse(session.updated_at || "");
        if (!Number.isFinite(updated) || now - updated < maxAgeMs) continue;
        if (isBusy(session.key)) continue;
        session.status = "ended";
        session.ended_by = "agent";
        session.ended_reason = "stale";
        session.ended_at = new Date(now).toISOString();
        ended.push(session);
      }
      if (ended.length > 0) await this.writeState(state);
      return ended;
    });
  }

  // `endedBy` distinguishes a human ending review from the browser chrome ("user") from an
  // agent explicitly closing the loop via `folio-axi end` ("agent"). Only a user-initiated end
  // blocks a plain reopen - see `SessionStore` callers in server.js.
  async endSession(key, endedBy = "agent") {
    return this.runExclusive(async () => {
      const state = await this.readState();
      const session = state.sessions[key];
      if (!session) {
        return null;
      }
      const existingEndedBy = session.status === "ended" ? session.ended_by : undefined;
      const nextEndedBy = endedBy === "user" || existingEndedBy === "user" ? "user" : "agent";
      session.status = "ended";
      session.ended_by = nextEndedBy;
      // Someone chose this end, whatever `endStaleSessions` recorded before.
      delete session.ended_reason;
      delete session.ended_at;
      session.updated_at = new Date().toISOString();
      await this.writeState(state);
      return session;
    });
  }

  // Folio: brings back a page that `folio-axi end` or `endStaleSessions` ended, for someone opening
  // its review link. Returns null, writing nothing, for a page that is open or that the reviewer ended.
  // Unlike `upsertSession` no agent did this, so `owner_closed_at` stays as it is.
  async reopenAgentEnded(key) {
    return this.runExclusive(async () => {
      const state = await this.readState();
      const session = state.sessions[key];
      if (session?.status !== "ended" || session.ended_by === "user") return null;
      session.status = "open";
      delete session.ended_by;
      delete session.ended_reason;
      delete session.ended_at;
      session.closed_delivery_seq = normalizeRevision(session.delivery_seq);
      session.updated_at = new Date().toISOString();
      await this.writeState(state);
      return session;
    });
  }

  // Folio: `replyTo` aims the reply at one note's thread. A note that is not in the transcript is
  // refused with `{ note_not_found: true }` and nothing is written.
  async addAgentReply(key, text, { requireOpen = false, replyTo = "" } = {}) {
    return this.runExclusive(async () => {
      const state = await this.readState();
      const session = state.sessions[key];
      if (!session) {
        return null;
      }
      if (requireOpen && session.status === "ended") return session;
      const root = replyTo ? findNoteRoot(session.chat, replyTo) : "";
      if (replyTo && !root) return { note_not_found: true, status: session.status };
      const at = new Date().toISOString();
      // Done (docs/delivery-acks.md): the reply answers what the agent has seen. Stamped in the same
      // write as the reply, with the reply's own time, and never on an entry no poll has delivered.
      // A reply aimed at one note answers only that note's thread.
      stampDone(session.chat, at, normalizeRevision(session.closed_delivery_seq), root);
      session.chat = [
        ...(session.chat || []),
        { role: "agent", text: String(text || ""), at, ...(root ? { reply_to: root } : {}) },
      ];
      // Folio: a reply proves an agent is on this page, whatever SessionEnd said earlier.
      delete session.owner_closed_at;
      applyTranscriptBound(session);
      session.chat_revision = normalizeRevision(session.chat_revision) + 1;
      session.updated_at = at;
      await this.writeState(state);
      return session;
    });
  }

  // Working (docs/delivery-acks.md): the artifact changed after a delivery, so the agent is acting on
  // what it was handed. Returns the session when a stamp landed and null when there was nothing to
  // stamp, in which case state.json is not rewritten - the watcher fires on every save.
  async markWorking(key) {
    return this.runExclusive(async () => {
      const state = await this.readState();
      const session = state.sessions[key];
      if (!session) return null;
      const at = new Date().toISOString();
      if (!stampWorking(session.chat, at, normalizeRevision(session.closed_delivery_seq))) return null;
      session.chat_revision = normalizeRevision(session.chat_revision) + 1;
      session.updated_at = at;
      await this.writeState(state);
      return session;
    });
  }

  /**
   * @template T
   * @param {() => Promise<T>} operation
   * @returns {Promise<T>}
   */
  runExclusive(operation) {
    return this.lock.runExclusive(operation);
  }

  // `key/id` strings for every attachment still referenced by a pending prompt,
  // across all sessions. The attachment sweeper and delete use this so they never
  // reap a file that belongs to a queued-but-undelivered prompt. Delivered prompts
  // are cleared from `prompts` by takeFeedback, so their attachments become
  // sweep-eligible. This is a pure read and must NOT take `this.lock`: the server
  // calls it from inside `runExclusive`, so self-locking would deadlock; running it
  // there keeps its snapshot atomic with the subsequent disk delete.
  // Every attachment the sweeper must not touch: those still queued on a pending
  // prompt or on a note the reviewer has not sent yet (Folio's server drafts), plus
  // those handed to the agent within the delivery grace window.
  async referencedAttachmentIds({ now = Date.now() } = {}) {
    const state = await this.readState();
    const referenced = new Set();
    for (const session of Object.values(state.sessions)) {
      for (const prompt of [...(session.prompts || []), ...(session.unacked_delivery?.prompts || [])]) {
        for (const attachment of prompt.attachments || []) {
          if (attachment && attachment.id) referenced.add(`${session.key}/${attachment.id}`);
        }
      }
      for (const id of draftAttachmentIds(session)) referenced.add(`${session.key}/${id}`);
      for (const delivered of session.delivered_attachments || []) {
        if (!delivered || !delivered.id) continue;
        if (now - Number(delivered.at) <= ATTACHMENT_DELIVERY_GRACE_MS) {
          referenced.add(`${session.key}/${delivered.id}`);
        }
      }
    }
    return referenced;
  }

  async readState() {
    try {
      const raw = await readFile(this.file, "utf8");
      const parsed = JSON.parse(raw);
      const state = { sessions: parsed.sessions || {} };
      let changed = false;
      for (const session of Object.values(state.sessions)) {
        if (!session || typeof session !== "object") continue;
        // A session the receipt code has never written has no `delivery_seq` key at all. Its user
        // entries predate receipts, so they are marked out of the stamping rule once, here, on the
        // one load path every operation shares (docs/delivery-acks.md). Persisted at once: the
        // marker must exist before the first take, which may run without any upsert.
        if (!("delivery_seq" in session)) {
          session.delivery_seq = 0;
          markPreReceipt(session.chat);
          changed = true;
        }
        if (!applyTranscriptBound(session)) continue;
        session.chat_revision = normalizeRevision(session.chat_revision) + 1;
        changed = true;
      }
      if (changed) await this.writeState(state);
      return state;
    } catch (error) {
      if (error && error.code === "ENOENT") {
        return { sessions: {} };
      }
      throw error;
    }
  }

  // Folio: write a sibling temp file and rename it over state.json, so a crash mid-write never
  // leaves a truncated file. Windows can refuse the rename for a moment while another process
  // (an antivirus scan, a reader) holds the target open.
  async writeState(state) {
    const body = `${serializeState(state)}\n`;
    const temp = `${this.file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
    await writeFile(temp, body, { mode: 0o600 });
    for (let attempt = 0; ; attempt++) {
      try {
        await rename(temp, this.file);
        return;
      } catch (error) {
        const retryable = ["EPERM", "EACCES", "EBUSY"].includes(error?.code);
        if (retryable && attempt < 20) {
          await new Promise((resolve) => setTimeout(resolve, 100));
          continue;
        }
        await rm(temp, { force: true }).catch(() => {});
        throw error;
      }
    }
  }
}

// Browser text can arrive with a lone UTF-16 surrogate (half an emoji). JSON.stringify writes it as
// an unpaired escape that Node accepts but strict JSON readers of state.json reject. Object keys
// (e.g. an annotation target) can carry one too.
function wellFormedStrings(_key, value) {
  if (typeof value === "string") return value.toWellFormed();
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k.toWellFormed(), v]));
  }
  return value;
}

// Folio: JSON.stringify writes a lone surrogate, and nothing else, as a \ud8xx to \udfxx escape, so
// almost every write is done after one pass; the replacer walks the state only when one is there.
function serializeState(state) {
  const body = JSON.stringify(state, null, 2);
  return /\\ud[89a-f]/.test(body) ? JSON.stringify(state, wellFormedStrings, 2) : body;
}

export async function canonicalFile(file) {
  const absolute = path.resolve(file);
  return realpath(absolute);
}

export async function canonicalDirectory(directory) {
  const absolute = path.resolve(directory);
  return realpath(absolute).catch(() => absolute);
}

export async function canonicalMissingPath(file) {
  let parent = path.resolve(file);
  const suffix = [];
  while (true) {
    try {
      return path.join(await realpath(parent), ...suffix);
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
      const next = path.dirname(parent);
      // Nothing resolves, not even the root: a drive or share that is gone. The absolute path is
      // then as canonical as it gets, and matches the path stored when the page was open.
      if (next === parent) return path.resolve(file);
      suffix.unshift(path.basename(parent));
      parent = next;
    }
  }
}

export function sessionKey(file) {
  return crypto.createHash("sha256").update(file).digest("hex").slice(0, 16);
}

export function normalizeOwnerSessionId(value) {
  const owner = String(value || "").trim();
  return /^[A-Za-z0-9._:-]{1,128}$/.test(owner) ? owner : "";
}

function retainDeliveredAttachments(session, prompts, deliveredNow) {
  const deliveredIds = new Set();
  for (const prompt of prompts) {
    for (const attachment of prompt.attachments || []) {
      if (attachment?.id) deliveredIds.add(attachment.id);
    }
  }
  const carried = (session.delivered_attachments || [])
    .filter(
      (entry) =>
        entry &&
        entry.id &&
        !deliveredIds.has(entry.id) &&
        deliveredNow - Number(entry.at) <= ATTACHMENT_DELIVERY_GRACE_MS,
    )
    .map((entry) => ({ id: entry.id, at: Number(entry.at) }))
    .sort((a, b) => a.at - b.at);
  const current = [...deliveredIds].map((id) => ({ id, at: deliveredNow }));
  const historyRoom = Math.max(0, MAX_DELIVERED_ATTACHMENTS - current.length);
  session.delivered_attachments = [...(historyRoom ? carried.slice(-historyRoom) : []), ...current];
  return deliveredIds.size > 0;
}

function isUnackedDelivery(value) {
  return Boolean(value && typeof value === "object" && typeof value.id === "string" && Array.isArray(value.prompts));
}

// Folio A1: when feedback was last handed to the page's agent session (`last_handout_at`). A wake
// hook's wait started before that goes quiet: the session is running a turn. The batch keeps the
// value it replaced, so a hand-out whose response was never written can be taken back.
function recordHandout(session, delivery, at) {
  if (delivery) delivery.prior_handout_at = typeof session.last_handout_at === "string" ? session.last_handout_at : "";
  session.last_handout_at = at;
}

function comparablePath(file) {
  return process.platform === "win32" ? file.toLowerCase() : file;
}

function applyTranscriptBound(session) {
  const originalChat = Array.isArray(session.chat) ? session.chat : [];
  const { chat, evicted } = boundStoredChat(session.chat);
  const chatChanged =
    !Array.isArray(session.chat) ||
    chat.length !== originalChat.length ||
    chat.some((entry, index) => entry !== originalChat[index]);
  session.chat = chat;
  if (evicted.length === 0) return chatChanged;
  const existingAckCount = Array.isArray(session.chat_ack_ids) ? session.chat_ack_ids.length : 0;
  session.chat_ack_ids = collectChatAckIds(evicted, session.chat_ack_ids);
  return chatChanged || session.chat_ack_ids.length !== existingAckCount;
}

// Returns `{ prompt, malformed }`: `malformed` is non-empty when the payload's
// `attachments` field exists but cannot be honored as written, which fails the
// whole batch rather than being normalized away (C4, see queuePrompts).
function normalizePrompt(prompt) {
  const normalized = {
    uid: String(prompt.uid || ""),
    prompt: String(prompt.prompt || ""),
    selector: String(prompt.selector || ""),
    tag: String(prompt.tag || ""),
    text: String(prompt.text || ""),
  };
  const promptId = normalizePromptId(prompt.prompt_id);
  if (promptId) normalized.prompt_id = promptId;
  const target = normalizeTarget(prompt.target);
  if (target) normalized.target = target;
  const { refs, malformed } = normalizeAttachmentRefs(prompt.attachments);
  if (refs.length > 0) normalized.attachments = refs;
  // Folio: the thread a reviewer's answer was written in, checked against the transcript by
  // `resolveThreadAnswer`. `note` survives only for a restore; a new note is numbered on accept.
  const replyTo = normalizeNoteId(prompt.reply_to);
  if (replyTo) normalized.reply_to = replyTo;
  const note = normalizeNoteId(prompt.note);
  if (note) normalized.note = note;
  // Folio: like `note`, kept only for a restore; the server marks a new prompt itself.
  if (prompt.via === "link") normalized.via = "link";
  return { prompt: normalized, malformed };
}

// Folio: the highest note number this page has handed out. `note_seq` is the counter, but an older
// Folio rewrites a session without fields it does not know, so the ids already in the transcript and
// in the prompts waiting for (or held for) the agent count too: an id is never handed out twice.
function lastNoteNumber(session) {
  let highest = normalizeRevision(session.note_seq);
  const consider = (value) => {
    const id = normalizeNoteId(value);
    if (id) highest = Math.max(highest, Number(id.slice(1)));
  };
  for (const entry of Array.isArray(session.chat) ? session.chat : []) consider(entry?.note_id);
  for (const prompt of Array.isArray(session.prompts) ? session.prompts : []) consider(prompt?.note);
  const held = session.unacked_delivery?.prompts;
  for (const prompt of Array.isArray(held) ? held : []) consider(prompt?.note);
  return highest;
}

// Folio: a reviewer's answer inside a thread names the note it answers. Resolved to the thread's
// note (threads are one level deep), it quotes that note in `text` and points at the note's element,
// so the agent can tell what it is about without the page. A note no longer in the transcript
// leaves a plain reply with no thread.
function resolveThreadAnswer(prompt, chat) {
  if (!prompt.reply_to) return;
  const root = findNoteRoot(chat, prompt.reply_to);
  if (!root) {
    delete prompt.reply_to;
    return;
  }
  const note = chat.find((entry) => entry?.role === "user" && entry.note_id === root);
  prompt.reply_to = root;
  prompt.tag = "reply";
  prompt.text = noteQuote(note);
  prompt.selector = String(note?.anchor?.selector || "");
  delete prompt.target;
}

// Settlement identity is transcript-owned. The agent-facing prompt list must not carry it:
// poll output stays the reviewer's words, and a restore replay never re-appends chat. Folio: the
// note id, and the thread a reply belongs to, lead the prompt so the agent sees what to answer.
function agentFacingPrompt(prompt) {
  if (!prompt || typeof prompt !== "object") return prompt;
  const rest = { ...prompt };
  delete rest.prompt_id;
  return noteFieldsFirst(rest);
}

// The same order for a restored batch: its prompts come back through `normalizePrompt`, which puts
// the note id and thread last, and poll prints fields in stored order.
function noteFieldsFirst(prompt) {
  if (!prompt || typeof prompt !== "object") return prompt;
  const rest = { ...prompt };
  delete rest.note;
  delete rest.reply_to;
  return {
    ...(prompt.note ? { note: prompt.note } : {}),
    ...(prompt.reply_to ? { reply_to: prompt.reply_to } : {}),
    ...rest,
  };
}

function layoutWarningPromptIds(prompt) {
  if (prompt?.tag !== "layout-warnings" || prompt.target?.type !== LAYOUT_WARNINGS_TARGET_TYPE) return null;
  return Array.isArray(prompt.target.warnings)
    ? prompt.target.warnings.map((warning) => String(warning?.id || "")).filter(Boolean)
    : [];
}

// Client-supplied attachment refs are stripped to just the fields the client is
// allowed to influence: the content-hash `id` and a display-only `name`. Path,
// mime, size, and dimensions are never taken from the payload (see queuePrompts).
//
// Anything that cannot be read as a ref is reported as `malformed` rather than
// skipped: dropping it here would let the POST succeed while the images the user
// attached never arrive, and the chrome would clear its queue believing they were
// delivered. An ABSENT field is not malformed - it just means no images.
function normalizeAttachmentRefs(value) {
  if (value === undefined) return { refs: [], malformed: [] };
  if (!Array.isArray(value)) return { refs: [], malformed: [{ id: "", name: "", reason: "malformed" }] };
  const refs = [];
  const malformed = [];
  for (const item of value) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      malformed.push({ id: "", name: "", reason: "malformed" });
      continue;
    }
    const name = item.name === undefined || item.name === null ? "" : String(item.name).slice(0, 200);
    const id = String(item.id || "");
    if (!id) {
      malformed.push({ id: "", name, reason: "malformed" });
      continue;
    }
    refs.push(name ? { id, name } : { id });
  }
  return { refs, malformed };
}

// Rejections are reported back to the chrome, so the list must not itself become
// a payload amplifier for a crafted batch.
const MAX_REPORTED_ATTACHMENT_REJECTIONS = 4;

// The cheap gate that must run BEFORE `resolvePromptAttachments` touches the
// filesystem: every check here is pure arithmetic over the parsed payload.
//
// The per-prompt cap inside the resolver counts RESOLVED refs, which a crafted
// batch never advances - thousands of well-formed ids for files that don't exist
// each cost a sequential `stat` and the count stays at zero. Because the whole
// path runs under the store's single mutex (E1/D5), that stalls polling and every
// state mutation. Counting the RAW refs first bounds the work a caller can buy.
function boundAttachmentRefs(normalized, options) {
  const maxPerPrompt = Number.isFinite(options.maxPerPrompt) ? options.maxPerPrompt : Infinity;
  const malformed = normalized.flatMap((entry) => entry.malformed);
  if (malformed.length) return malformed;

  // Per-prompt first: it is the more specific diagnosis, and the chrome turns it
  // into actionable wording ("more than N images on one annotation"). A single
  // crafted prompt trips both caps, and that message is the useful one.
  const rejected = [];
  for (const { prompt } of normalized) {
    const refs = prompt.attachments || [];
    // One rejection per over-cap prompt, not one per crafted ref.
    if (refs.length > maxPerPrompt) {
      rejected.push({ id: refs[0]?.id || "", name: refs[0]?.name || "", reason: "too-many" });
    }
  }
  if (rejected.length) return rejected;

  // The request-wide bound guards ONE untrusted POST. A restore is not a request: it re-queues a
  // batch this store already accepted across an unbounded number of earlier POSTs, so measuring it
  // against a single request's budget rejects the whole batch and loses feedback for good - the
  // exact loss restore exists to prevent. The per-prompt cap above and the resolver's own work
  // still apply, and the ref count is bounded by what was already admitted.
  if (options.restore !== true) {
    let requestRefs = 0;
    for (const { prompt } of normalized) requestRefs += prompt.attachments?.length || 0;
    if (requestRefs > MAX_REQUEST_ATTACHMENT_REFS) {
      return [{ id: "", name: "", reason: "too-many-in-request" }];
    }
  }
  return rejected;
}

// Replace each client ref with server-vetted metadata, enforcing the per-prompt
// count and total-byte caps. Returns `{ resolved, rejected }`: every ref that
// can't be honored (unknown id, over the count cap, or over the total-byte cap)
// is reported in `rejected` with a machine-readable `reason` rather than silently
// dropped, so the caller can fail the batch atomically (C4). The display `name` is
// the only client value carried through (it never touches a filesystem path).
async function resolvePromptAttachments(refs, key, options = {}) {
  const { resolveAttachment, maxPerPrompt = Infinity, maxPromptBytes = Infinity } = options;
  if (!Array.isArray(refs) || refs.length === 0 || typeof resolveAttachment !== "function") {
    return { resolved: [], rejected: [] };
  }
  const resolved = [];
  const rejected = [];
  let totalBytes = 0;
  for (const ref of refs) {
    if (resolved.length >= maxPerPrompt) {
      rejected.push({ id: ref.id, name: ref.name || "", reason: "too-many" });
      continue;
    }
    const metadata = await resolveAttachment(key, ref.id);
    if (!metadata) {
      rejected.push({ id: ref.id, name: ref.name || "", reason: "not-found" });
      continue;
    }
    const bytes = Number(metadata.bytes) || 0;
    if (totalBytes + bytes > maxPromptBytes) {
      rejected.push({ id: ref.id, name: ref.name || "", reason: "prompt-bytes-exceeded" });
      continue;
    }
    totalBytes += bytes;
    resolved.push(ref.name ? { ...metadata, name: ref.name } : metadata);
  }
  return { resolved, rejected };
}

function planLayoutWarningPrompt(warnings, prompt, revision) {
  const warningIds = layoutWarningPromptIds(prompt);
  const hasRevision = Object.hasOwn(prompt.target || {}, "artifact_revision");
  const expectedRevision = hasRevision ? parseRevisionValue(prompt.target.artifact_revision) : null;
  const conflicts = [];
  const queueIds = [];
  let hadKnownWarning = false;

  for (const id of warningIds) {
    const warning = warnings.find((candidate) => candidate.id === id);
    if (!warning) continue;
    hadKnownWarning = true;
    const duplicate =
      warning.status === "queued" &&
      Boolean(warning.queued_at) &&
      expectedRevision !== null &&
      warning.queued_revision === expectedRevision;
    if (duplicate) continue;
    if (hasRevision && (expectedRevision === null || expectedRevision !== revision)) {
      conflicts.push(id);
      continue;
    }
    if (isSelectableLayoutWarning(warning)) queueIds.push(id);
    else if (hasRevision) conflicts.push(id);
  }

  return { warningIds, expectedRevision, conflicts, queueIds, hadKnownWarning };
}

// The active artifact load, in the shape state.json carries it. Snake-cased like every other
// stored field, and complete: the fences a begin is judged against (`request_id`,
// `request_sequence`, `handoff_token`) belong to the same epoch as the token, so a process that
// restored the token without them would answer a reviewer's retry with a new epoch, or let a
// begin the previous process already overtook win.
function serializeArtifactLoad(load) {
  return {
    artifact_load_token: load.artifactLoadToken,
    artifact_revision: load.artifactRevision,
    last_pass_sequence: load.lastPassSequence,
    request_id: load.requestId,
    request_sequence: load.requestSequence,
    handoff_token: load.handoffToken,
  };
}

// Every key `serializeArtifactLoad` writes. A record this code wrote always carries all six, so a
// record missing one was not written by this code and cannot be read as a whole.
const STORED_ARTIFACT_LOAD_FIELDS = [
  "artifact_load_token",
  "artifact_revision",
  "last_pass_sequence",
  "request_id",
  "request_sequence",
  "handoff_token",
];

// All of the epoch or none of it. Restoring a partial record would honor the token while some
// fence it travels with defaulted away: without `handoff_token` the load answers 200 to everyone
// while its own reviewer's next begin is told `no-handoff`, and without `request_sequence` a begin
// the previous process already overtook wins. So an older or hand-edited state.json degrades to
// the pre-persistence behaviour - one re-handshake and a fresh epoch - rather than admitting a
// load the store can only partly describe. Presence and type are what is checked, not value:
// `request_id` is legitimately "" and both sequence fences are legitimately 0 on a just-begun
// load. The revision is not: `beginArtifactLoad` only mints positive ones, so 0 is a value this
// code never wrote and a load restored with it would be served at a revision that never existed.
// The two tokens are additionally required non-empty, which rejects nothing this code wrote
// (`beginArtifactLoad` only mints non-empty ones) and is load-bearing for `artifact_load_token`:
// diagnostics compare their own token against it, so an empty restored token would be matched by
// a token-less pass.
function restoreArtifactLoad(stored) {
  if (!stored || typeof stored !== "object" || Array.isArray(stored)) return null;
  if (STORED_ARTIFACT_LOAD_FIELDS.some((field) => !Object.hasOwn(stored, field))) return null;
  const artifactLoadToken = stored.artifact_load_token;
  const handoffToken = stored.handoff_token;
  const requestId = stored.request_id;
  if (typeof artifactLoadToken !== "string" || !artifactLoadToken) return null;
  if (typeof handoffToken !== "string" || !handoffToken) return null;
  if (typeof requestId !== "string") return null;
  const artifactRevision = parseSequenceValue(stored.artifact_revision);
  if (artifactRevision === 0) return null;
  const lastPassSequence = parseSequenceValue(stored.last_pass_sequence);
  const requestSequence = parseSequenceValue(stored.request_sequence);
  if (artifactRevision === null || lastPassSequence === null || requestSequence === null) return null;
  return { artifactRevision, artifactLoadToken, lastPassSequence, requestId, requestSequence, handoffToken };
}

function normalizeStoredArtifactLoad(stored) {
  const restored = restoreArtifactLoad(stored);
  return restored ? serializeArtifactLoad(restored) : null;
}

// Null rather than 0 for anything unreadable: 0 is a real sequence, so coercing to it would turn a
// corrupt fence into an open one.
function parseSequenceValue(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function normalizeRevision(value) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? Math.trunc(number) : 0;
}

function parseRevisionValue(value) {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? Math.trunc(number) : null;
}

function parseDiagnosticRevision(payload) {
  const source = payload && typeof payload === "object" ? payload : {};
  const present = Object.hasOwn(source, "artifact_revision") || Object.hasOwn(source, "artifactRevision");
  if (!present) return { present: false, value: null };
  return { present: true, value: parseRevisionValue(source.artifact_revision ?? source.artifactRevision) };
}

function parsePassSequence(payload) {
  const source = payload && typeof payload === "object" ? payload : {};
  const present = Object.hasOwn(source, "artifact_pass_sequence") || Object.hasOwn(source, "artifactPassSequence");
  const value = Number(source.artifact_pass_sequence ?? source.artifactPassSequence);
  return { present, value: Number.isSafeInteger(value) && value > 0 ? value : null };
}

const ARTIFACT_FAILURE_KINDS = new Set(["artifact-unavailable", "artifact-asset-unavailable"]);

// The single merge policy for `session.artifact_failures`, shared by both writers that add to it
// (a fresh report and a closed-poll restore), which is why `earlier` is always the chronologically
// older side. A repeat of a failure already on file is not a second failure, and the list stays
// bounded because state.json is rewritten wholesale.
//
// Which END the bound trims is one policy for both writers, and it is load-bearing that a restore
// does not get its own: the bound keeps the NEWEST entries, so no write can evict an observation
// made after it. A restore that trimmed the newest end instead would delete failures recorded
// inside its own disconnect window - never delivered either, and describing the artifact the
// reviewer is looking at now - and nothing else holds them, because the restore REPLACES this list.
// At the bound the restore's own overflow is dropped, which `restoreClosedFeedback` reports through
// its incomplete-restore log rather than losing silently.
function mergeArtifactFailures(earlier, later) {
  const merged = Array.isArray(earlier) ? [...earlier] : [];
  let changed = false;
  for (const failure of Array.isArray(later) ? later : []) {
    if (merged.some((item) => item.kind === failure.kind && item.detail === failure.detail)) continue;
    merged.push(failure);
    changed = true;
  }
  return { failures: merged.slice(-MAX_ARTIFACT_FAILURES), changed };
}

function normalizeArtifactFailures(failures) {
  if (!Array.isArray(failures)) return [];
  return failures
    .filter((failure) => failure && typeof failure === "object" && !Array.isArray(failure))
    .map((failure) => ({
      kind: String(failure.kind || ""),
      detail: String(failure.detail || "").slice(0, 300),
      severity: "fatal",
    }))
    .filter((failure) => ARTIFACT_FAILURE_KINDS.has(failure.kind))
    .slice(0, MAX_ARTIFACT_FAILURES);
}

function normalizeTarget(target) {
  if (!target || typeof target !== "object" || Array.isArray(target)) return null;
  if (target.type === "mermaid-node") return normalizeMermaidNodeTarget(target);
  if (target.type === EXCALIDRAW_SCENE_TARGET_TYPE) return normalizeExcalidrawSceneTarget(target);
  if (target.type === LAYOUT_WARNINGS_TARGET_TYPE) return normalizeLayoutWarningsTarget(target);
  // text-range and any other/legacy target shapes pass through unchanged.
  return JSON.parse(JSON.stringify(target));
}
