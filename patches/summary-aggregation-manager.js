import { formatPatchFileLine, getPatchFileChanges, normalizePathForDisplay, prepareCodeFile, } from "../formatters/summary-formatter.js";
import { logger } from "../../utils/logger.js";
import { extractErrorMessage } from "../../utils/opencode-error.js";
import { isRecord } from "../../utils/type-guards.js";
import { getCurrentModel, getCurrentProject } from "../stores/settings-store.js";
function isMessagePartDeltaEvent(event) {
    return event.type === "message.part.delta" && isRecord(event.properties);
}
// When a model returns a response without a text block, the upstream provider
// serializes the raw response object into a text part instead of leaving it
// empty. Such a part is internal noise and must never reach the user. The
// trailing quote is part of the marker: the dump is a Python repr, so the first
// key is always single-quoted, which prose does not do.
const UPSTREAM_EMPTY_RESPONSE_MARKER = "Empty response: {'";
// A key that only the serialized response object carries. The model can be
// asked to start a legitimate answer with the marker, so the marker alone is
// not enough to discard text for good.
const UPSTREAM_EMPTY_RESPONSE_KEY = "'stop_reason'";
// Suppression happens in two tiers, because the decision has to be made twice
// under different amounts of information.
//
// While the part is still streaming, the text arrives character by character
// and there is no way to tell the placeholder from an answer that merely opens
// the same way - so anything that still looks like the marker is held back.
// The text is only hidden, never lost, but the cost is not zero: such an answer
// shows no live preview and appears at once when the message completes.
//
// Once the message is complete the full text is known, and discarding it is
// final. At that point the marker alone is not enough: the serialized response
// object must also be there, otherwise the text is a legitimate answer and is
// released.
function isUpstreamEmptyResponseText(text, isFinal) {
    const trimmed = text.trimStart();
    if (!trimmed) {
        return false;
    }
    if (trimmed.length < UPSTREAM_EMPTY_RESPONSE_MARKER.length) {
        return !isFinal && UPSTREAM_EMPTY_RESPONSE_MARKER.startsWith(trimmed);
    }
    if (!trimmed.startsWith(UPSTREAM_EMPTY_RESPONSE_MARKER)) {
        return false;
    }
    return isFinal ? trimmed.includes(UPSTREAM_EMPTY_RESPONSE_KEY) : true;
}
/** The V2 adapter marks the idle of an execution that was interrupted rather than finished. */
function isInterruptedIdle(properties) {
    return "interrupted" in properties && properties.interrupted === true;
}
function extractFirstUpdatedFileFromTitle(title) {
    for (const rawLine of title.split("\n")) {
        const line = rawLine.trim();
        const status = line[0];
        if (line.length >= 3 && line[1] === " " && status !== undefined && /[AMDURC]/.test(status)) {
            return line.slice(2).trim();
        }
    }
    return "";
}
function countDiffChangesFromText(text) {
    let additions = 0;
    let deletions = 0;
    for (const line of text.split("\n")) {
        if (line.startsWith("+") && !line.startsWith("+++")) {
            additions++;
            continue;
        }
        if (line.startsWith("-") && !line.startsWith("---")) {
            deletions++;
        }
    }
    return { additions, deletions };
}
function normalizeSnapshotValue(value) {
    if (Array.isArray(value)) {
        return value.map((item) => normalizeSnapshotValue(item));
    }
    if (isRecord(value)) {
        return Object.fromEntries(Object.entries(value)
            .sort(([left], [right]) => left.localeCompare(right))
            .map(([key, entryValue]) => [key, normalizeSnapshotValue(entryValue)]));
    }
    return value;
}
export class SummaryAggregator {
    currentSessionId = null;
    textMessageStates = new Map();
    thinkingMessageStates = new Map();
    messages = new Map();
    messageCount = 0;
    onCompleteCallback = null;
    onPartialCallback = null;
    onExternalUserInputCallback = null;
    onToolCallback = null;
    onRootToolUpdateCallback = null;
    onToolFileCallback = null;
    onQuestionCallback = null;
    onQuestionErrorCallback = null;
    onQuestionSettledCallback = null;
    onThinkingCallback = null;
    onThinkingFinishedCallback = null;
    onTokensCallback = null;
    onCostCallback = null;
    onSubagentCallback = null;
    onSessionCompactedCallback = null;
    onSessionErrorCallback = null;
    onSessionRetryCallback = null;
    onSessionIdleCallback = null;
    onPermissionCallback = null;
    permissionQueue = Promise.resolve();
    onPermissionRepliedCallback = null;
    onSessionRunEndedCallback = null;
    onSessionDiffCallback = null;
    onFileChangeCallback = null;
    onClearedCallback = null;
    outboundHeld = false;
    deferredOutbound = [];
    processedToolStates = new Set();
    thinkingFiredForMessages = new Set();
    thinkingFinishedForMessages = new Set();
    deliveredExternalUserMessageIds = new Set();
    knownTextPartIds = new Map();
    // Parts OpenCode injected itself, tracked by id because `message.part.delta` events may
    // carry only the id and would otherwise stream their content past the synthetic filter.
    syntheticPartIds = new Map();
    bot = null;
    chatId = null;
    typingTimer = null;
    typingIndicatorEnabled = true;
    partHashes = new Map();
    trackedSessionParents = new Map();
    subagentStates = new Map();
    subagentOrder = [];
    subagentCardIdBySessionId = new Map();
    pendingSubagentCardIdsByParent = new Map();
    pendingChildSessionIdsByParent = new Map();
    fallbackSubagentCardIdsByParent = new Map();
    finishedSubagentSessionIds = new Set();
    acceptsSubagentEvents = false;
    subagentRunStartedAt = 0;
    lastSubagentSnapshot = "";
    // When the current session's running turn began, whoever started it; null between turns.
    liveTurnStartedAt = null;
    /** Counts ends of the current session's turns, so a late status answer can tell one passed. */
    turnEndCount = 0;
    setBotAndChatId(bot, chatId) {
        this.bot = bot;
        this.chatId = chatId;
    }
    setOnComplete(callback) {
        this.onCompleteCallback = callback;
    }
    setOnPartial(callback) {
        this.onPartialCallback = callback;
    }
    setOnExternalUserInput(callback) {
        this.onExternalUserInputCallback = callback;
    }
    setOnTool(callback) {
        this.onToolCallback = callback;
    }
    setOnRootToolUpdate(callback) {
        this.onRootToolUpdateCallback = callback;
    }
    setOnToolFile(callback) {
        this.onToolFileCallback = callback;
    }
    setOnQuestion(callback) {
        this.onQuestionCallback = callback;
    }
    setOnQuestionError(callback) {
        this.onQuestionErrorCallback = callback;
    }
    setOnQuestionSettled(callback) {
        this.onQuestionSettledCallback = callback;
    }
    setOnThinking(callback) {
        this.onThinkingCallback = callback;
    }
    setOnThinkingFinished(callback) {
        this.onThinkingFinishedCallback = callback;
    }
    setOnTokens(callback) {
        this.onTokensCallback = callback;
    }
    setOnCost(callback) {
        this.onCostCallback = callback;
    }
    setOnSubagent(callback) {
        this.onSubagentCallback = callback;
    }
    setOnSessionCompacted(callback) {
        this.onSessionCompactedCallback = callback;
    }
    setOnSessionError(callback) {
        this.onSessionErrorCallback = callback;
    }
    setOnSessionRetry(callback) {
        this.onSessionRetryCallback = callback;
    }
    setOnSessionIdle(callback) {
        this.onSessionIdleCallback = callback;
    }
    setOnPermission(callback) {
        this.onPermissionCallback = callback;
    }
    setOnPermissionReplied(callback) {
        this.onPermissionRepliedCallback = callback;
    }
    setOnSessionRunEnded(callback) {
        this.onSessionRunEndedCallback = callback;
    }
    setOnSessionDiff(callback) {
        this.onSessionDiffCallback = callback;
    }
    setOnFileChange(callback) {
        this.onFileChangeCallback = callback;
    }
    setOnCleared(callback) {
        this.onClearedCallback = callback;
    }
    /** Start of the session's running turn, or null when it is not the current one or is idle. */
    getLiveTurnStartedAt(sessionId) {
        return sessionId === this.currentSessionId ? this.liveTurnStartedAt : null;
    }
    /** Forgets the running turn: after a gap in the event stream its end may have been missed. */
    forgetLiveTurn() {
        this.liveTurnStartedAt = null;
    }
    /** A mark to pass to `startMissedLiveTurn`, taken before the session status is read. */
    getTurnEndMark() {
        return this.turnEndCount;
    }
    /**
     * Starts the current session's turn from now when a busy status the stream missed says it
     * runs, unless a turn already runs or one ended since the mark was taken.
     */
    startMissedLiveTurn(sessionId, mark) {
        if (sessionId !== this.currentSessionId || mark !== this.turnEndCount) {
            return;
        }
        this.liveTurnStartedAt ??= Date.now();
    }
    holdOutbound() {
        this.outboundHeld = true;
    }
    hasDeferredOutbound() {
        return this.deferredOutbound.length > 0;
    }
    async drainOutbound(gapMs) {
        if (!this.outboundHeld) {
            return;
        }
        let first = true;
        for (;;) {
            const task = this.deferredOutbound.shift();
            if (!task) {
                this.outboundHeld = false;
                return;
            }
            if (!first) {
                await new Promise((resolve) => setTimeout(resolve, gapMs));
            }
            first = false;
            try {
                await task();
            }
            catch (err) {
                logger.error("[Aggregator] Error in deferred outbound callback:", err);
            }
        }
    }
    scheduleOutbound(task, immediate) {
        if (this.outboundHeld) {
            this.deferredOutbound.push(task);
            return;
        }
        if (immediate) {
            setImmediate(() => {
                void Promise.resolve(task()).catch((err) => {
                    logger.error("[Aggregator] Error in outbound callback:", err);
                });
            });
            return;
        }
        void task();
    }
    setTypingIndicatorEnabled(enabled) {
        this.typingIndicatorEnabled = enabled;
        if (!enabled) {
            this.stopTypingIndicator();
        }
    }
    startTypingIndicator() {
        if (!this.typingIndicatorEnabled) {
            return;
        }
        if (this.typingTimer) {
            return;
        }
        const sendTyping = () => {
            if (this.bot && this.chatId) {
                this.bot.api.sendChatAction(this.chatId, "typing").catch((err) => {
                    logger.error("Failed to send typing action:", err);
                });
            }
        };
        sendTyping();
        this.typingTimer = setInterval(sendTyping, 4000);
    }
    stopTypingIndicator() {
        if (this.typingTimer) {
            clearInterval(this.typingTimer);
            this.typingTimer = null;
        }
    }
    processEvent(event) {
        const eventType = event.type;
        if (eventType === "server.heartbeat") {
            logger.debug("[Aggregator] Heartbeat received");
            return;
        }
        // Log all question-related events for debugging
        if (event.type.startsWith("question.")) {
            logger.info(`[Aggregator] Question event: ${event.type}`, JSON.stringify(event.properties, null, 2));
        }
        // Log all session-related events for debugging
        if (event.type.startsWith("session.")) {
            logger.debug(`[Aggregator] Session event: ${event.type}`, JSON.stringify(event.properties, null, 2));
        }
        switch (event.type) {
            case "message.part.delta":
                if (!isMessagePartDeltaEvent(event)) {
                    logger.warn(`[Aggregator] message.part.delta with unexpected shape, ignoring`);
                    break;
                }
                this.handleMessagePartDelta(event);
                break;
            case "session.created":
            case "session.updated":
                this.handleSessionCreatedOrUpdated(event);
                break;
            case "message.updated":
                this.handleMessageUpdated(event);
                break;
            case "message.part.updated":
                this.handleMessagePartUpdated(event);
                break;
            case "session.status":
                this.handleSessionStatus(event);
                break;
            case "session.idle":
                this.handleSessionIdle(event);
                break;
            case "session.compacted":
                this.handleSessionCompacted(event);
                break;
            case "session.error":
                this.handleSessionError(event);
                break;
            case "question.asked":
                this.handleQuestionAsked(event);
                break;
            case "question.replied":
                this.handleQuestionSettled(event.properties, "answered");
                break;
            case "question.rejected":
                this.handleQuestionSettled(event.properties, "cancelled");
                break;
            case "session.diff":
                this.handleSessionDiff(event);
                break;
            case "permission.asked":
                this.handlePermissionAsked(event);
                break;
            case "permission.replied":
                this.handlePermissionReplied(event);
                break;
            default:
                logger.debug(`[Aggregator] Unhandled event type: ${event.type}`);
                break;
        }
    }
    setSession(sessionId) {
        if (this.currentSessionId !== sessionId) {
            this.clear();
            this.currentSessionId = sessionId;
            this.trackedSessionParents.set(sessionId, null);
            this.acceptsSubagentEvents = true;
        }
    }
    clear() {
        this.stopTypingIndicator();
        this.currentSessionId = null;
        this.textMessageStates.clear();
        this.thinkingMessageStates.clear();
        this.messages.clear();
        this.partHashes.clear();
        this.knownTextPartIds.clear();
        this.syntheticPartIds.clear();
        this.processedToolStates.clear();
        this.thinkingFiredForMessages.clear();
        this.thinkingFinishedForMessages.clear();
        this.deliveredExternalUserMessageIds.clear();
        this.trackedSessionParents.clear();
        this.subagentStates.clear();
        this.subagentOrder = [];
        this.subagentCardIdBySessionId.clear();
        this.pendingSubagentCardIdsByParent.clear();
        this.pendingChildSessionIdsByParent.clear();
        this.fallbackSubagentCardIdsByParent.clear();
        this.finishedSubagentSessionIds.clear();
        this.acceptsSubagentEvents = false;
        this.subagentRunStartedAt = 0;
        this.lastSubagentSnapshot = "";
        this.liveTurnStartedAt = null;
        this.turnEndCount++;
        this.permissionQueue = Promise.resolve();
        this.messageCount = 0;
        if (this.onClearedCallback) {
            try {
                this.scheduleOutbound(() => {
                    this.onClearedCallback?.();
                }, false);
            }
            catch (err) {
                logger.error("[Aggregator] Error in clear callback:", err);
            }
        }
    }
    isTrackedChildSession(sessionId) {
        return this.trackedSessionParents.has(sessionId) && sessionId !== this.currentSessionId;
    }
    /**
     * Public check: is this session a tracked subagent (child) of the current root session?
     */
    isSubagentSession(sessionId) {
        return this.isTrackedChildSession(sessionId);
    }
    registerRestoredPermissionChild(child, parent) {
        if (this.trackedSessionParents.has(parent) && child !== this.currentSessionId) {
            this.trackedSessionParents.set(child, parent);
        }
    }
    /**
     * The root session a tracked session belongs to, found by walking its parents;
     * an untracked session is its own root.
     */
    getRootSessionId(sessionId) {
        const visited = new Set();
        let rootSessionId = sessionId;
        let parentSessionId = this.trackedSessionParents.get(rootSessionId);
        while (parentSessionId && !visited.has(parentSessionId)) {
            visited.add(rootSessionId);
            rootSessionId = parentSessionId;
            parentSessionId = this.trackedSessionParents.get(rootSessionId);
        }
        return rootSessionId;
    }
    getQueue(map, parentSessionId) {
        const existing = map.get(parentSessionId);
        if (existing) {
            return existing;
        }
        const queue = [];
        map.set(parentSessionId, queue);
        return queue;
    }
    dequeue(map, parentSessionId) {
        const queue = map.get(parentSessionId);
        if (!queue || queue.length === 0) {
            return undefined;
        }
        const value = queue.shift();
        if (queue.length === 0) {
            map.delete(parentSessionId);
        }
        return value;
    }
    removeFromQueue(map, parentSessionId, value) {
        const queue = map.get(parentSessionId);
        if (!queue) {
            return;
        }
        const index = queue.indexOf(value);
        if (index >= 0) {
            queue.splice(index, 1);
        }
        if (queue.length === 0) {
            map.delete(parentSessionId);
        }
    }
    retireSubagent(cardId) {
        const state = this.subagentStates.get(cardId);
        if (!state) {
            return;
        }
        this.subagentStates.delete(cardId);
        this.subagentOrder = this.subagentOrder.filter((currentCardId) => currentCardId !== cardId);
        this.removeFromQueue(this.pendingSubagentCardIdsByParent, state.parentSessionId, cardId);
        this.removeFromQueue(this.fallbackSubagentCardIdsByParent, state.parentSessionId, cardId);
        if (state.sessionId) {
            this.subagentCardIdBySessionId.delete(state.sessionId);
            this.trackedSessionParents.delete(state.sessionId);
            this.removeFromQueue(this.pendingChildSessionIdsByParent, state.parentSessionId, state.sessionId);
            this.finishedSubagentSessionIds.add(state.sessionId);
        }
        this.lastSubagentSnapshot = "";
    }
    isRunningBackgroundSubagent(cardId) {
        const state = this.subagentStates.get(cardId);
        return Boolean(state?.background && (state.status === "pending" || state.status === "running"));
    }
    /** A turn boundary: a background subagent still running keeps its card and its events. */
    retireForegroundSubagents() {
        for (const cardId of [...this.subagentOrder]) {
            if (!this.isRunningBackgroundSubagent(cardId)) {
                this.retireSubagent(cardId);
            }
        }
    }
    /** Stops following background subagents; their cards stay as they were. */
    retireBackgroundSubagents() {
        for (const cardId of [...this.subagentOrder]) {
            if (this.isRunningBackgroundSubagent(cardId)) {
                this.retireSubagent(cardId);
            }
        }
    }
    markBackgroundSubagent(childSessionId) {
        const cardId = this.subagentCardIdBySessionId.get(childSessionId);
        const state = cardId ? this.subagentStates.get(cardId) : undefined;
        if (!state || state.background) {
            return;
        }
        state.background = true;
        this.emitSubagentState();
    }
    emitSubagentState() {
        if (!this.currentSessionId || !this.onSubagentCallback || this.subagentOrder.length === 0) {
            return;
        }
        const subagents = this.subagentOrder
            .map((cardId) => this.subagentStates.get(cardId))
            .filter((state) => Boolean(state))
            .map((state) => ({
            cardId: state.cardId,
            sessionId: state.sessionId,
            parentSessionId: state.parentSessionId,
            agent: state.agent,
            description: state.description,
            prompt: state.prompt,
            command: state.command,
            status: state.status,
            providerID: state.providerID,
            modelID: state.modelID,
            variant: state.variant,
            tokens: { ...state.tokens },
            cost: state.cost,
            currentTool: state.currentTool,
            currentToolInput: state.currentToolInput ? { ...state.currentToolInput } : undefined,
            currentToolTitle: state.currentToolTitle,
            currentToolCallId: state.currentToolCallId,
            currentToolStartedAt: state.currentToolStartedAt,
            terminalMessage: state.terminalMessage,
            background: state.background,
            createdAt: state.createdAt,
            finishedAt: state.finishedAt,
            updatedAt: state.updatedAt,
        }));
        const snapshot = JSON.stringify(subagents.map((subagent) => ({
            cardId: subagent.cardId,
            sessionId: subagent.sessionId,
            parentSessionId: subagent.parentSessionId,
            agent: subagent.agent,
            description: subagent.description,
            prompt: subagent.prompt,
            command: subagent.command,
            status: subagent.status,
            providerID: subagent.providerID,
            modelID: subagent.modelID,
            variant: subagent.variant,
            tokens: subagent.tokens,
            cost: subagent.cost,
            currentTool: subagent.currentTool,
            currentToolInput: normalizeSnapshotValue(subagent.currentToolInput),
            currentToolTitle: subagent.currentToolTitle,
            currentToolCallId: subagent.currentToolCallId,
            currentToolStartedAt: subagent.currentToolStartedAt,
            terminalMessage: subagent.terminalMessage,
            background: subagent.background,
            finishedAt: subagent.finishedAt,
        })));
        if (snapshot === this.lastSubagentSnapshot) {
            return;
        }
        this.lastSubagentSnapshot = snapshot;
        const sessionId = this.currentSessionId;
        this.scheduleOutbound(() => {
            if (sessionId) {
                this.onSubagentCallback?.(sessionId, subagents);
            }
        }, false);
    }
    createSubagentState(parentSessionId, sessionId, cardId = `subagent-${parentSessionId}-${Date.now()}-${this.subagentOrder.length}`) {
        const state = {
            cardId,
            sessionId,
            parentSessionId,
            agent: "",
            description: "",
            prompt: "",
            status: "pending",
            tokens: {
                input: 0,
                output: 0,
                reasoning: 0,
                cacheRead: 0,
                cacheWrite: 0,
            },
            cost: 0,
            terminalMessage: undefined,
            updatedAt: Date.now(),
            hasSubtaskMetadata: false,
            hasTaskToolMetadata: false,
            hasSessionTitleMetadata: false,
            createdAt: Date.now(),
        };
        this.subagentStates.set(cardId, state);
        this.subagentOrder.push(cardId);
        if (sessionId) {
            this.subagentCardIdBySessionId.set(sessionId, cardId);
        }
        return state;
    }
    enrichSubagentFromSubtask(state, details) {
        state.agent = details.agent || state.agent;
        state.description = details.description || details.prompt || state.description;
        state.prompt = details.prompt;
        state.command = details.command;
        state.hasSubtaskMetadata = true;
        state.updatedAt = Date.now();
    }
    enrichSubagentFromTaskTool(state, details) {
        const nextDescription = details.description?.trim() || details.prompt?.trim();
        if (details.agent?.trim()) {
            state.agent = details.agent.trim();
        }
        if (nextDescription) {
            state.description = nextDescription;
        }
        if (details.prompt?.trim()) {
            state.prompt = details.prompt.trim();
        }
        if (details.command?.trim()) {
            state.command = details.command.trim();
        }
        state.hasTaskToolMetadata = true;
        state.updatedAt = Date.now();
    }
    enrichSubagentFromSessionTitle(state, title) {
        const trimmedTitle = title?.trim();
        if (!trimmedTitle) {
            return;
        }
        const match = trimmedTitle.match(/^(.*?)(?:\s+\(@([^\s)]+)\s+subagent\))?$/i);
        const rawDescription = match?.[1]?.trim() || trimmedTitle;
        const rawAgent = match?.[2]?.trim();
        if (rawDescription) {
            state.description = rawDescription;
        }
        if (rawAgent) {
            state.agent = rawAgent.replace(/^@/, "");
        }
        state.hasSessionTitleMetadata = true;
        state.updatedAt = Date.now();
    }
    attachSessionToSubagent(cardId, sessionId) {
        const state = this.subagentStates.get(cardId);
        if (!state) {
            return;
        }
        state.sessionId = sessionId;
        state.updatedAt = Date.now();
        this.subagentCardIdBySessionId.set(sessionId, cardId);
        this.removeFromQueue(this.pendingSubagentCardIdsByParent, state.parentSessionId, cardId);
    }
    findNextSubagentForTaskTool(parentSessionId) {
        for (const cardId of this.subagentOrder) {
            const state = this.subagentStates.get(cardId);
            if (state && state.parentSessionId === parentSessionId && !state.hasTaskToolMetadata) {
                return state;
            }
        }
        return null;
    }
    updateSubagentFromTaskTool(parentSessionId, input) {
        const subagent = this.findNextSubagentForTaskTool(parentSessionId);
        if (!subagent || !input) {
            return;
        }
        const description = typeof input.description === "string" ? input.description : undefined;
        const prompt = typeof input.prompt === "string" ? input.prompt : undefined;
        const agent = typeof input.subagent_type === "string" ? input.subagent_type : undefined;
        const command = typeof input.command === "string" ? input.command : undefined;
        if (!description && !prompt && !agent && !command) {
            return;
        }
        this.enrichSubagentFromTaskTool(subagent, { agent, description, prompt, command });
        this.emitSubagentState();
    }
    getOrCreateSubagentForSession(sessionId) {
        const existingCardId = this.subagentCardIdBySessionId.get(sessionId);
        if (existingCardId) {
            return this.subagentStates.get(existingCardId);
        }
        const parentSessionId = this.trackedSessionParents.get(sessionId) ?? this.currentSessionId ?? sessionId;
        this.removeFromQueue(this.pendingChildSessionIdsByParent, parentSessionId, sessionId);
        const state = this.createSubagentState(parentSessionId, sessionId);
        this.getQueue(this.fallbackSubagentCardIdsByParent, parentSessionId).push(state.cardId);
        return state;
    }
    registerSubtaskPart(parentSessionId, partId, agent, description, prompt, command) {
        if (!this.acceptsSubagentEvents) {
            return;
        }
        const fallbackCardId = this.dequeue(this.fallbackSubagentCardIdsByParent, parentSessionId);
        if (fallbackCardId) {
            const fallbackState = this.subagentStates.get(fallbackCardId);
            if (fallbackState) {
                this.enrichSubagentFromSubtask(fallbackState, { agent, description, prompt, command });
                this.emitSubagentState();
                return;
            }
        }
        const state = this.createSubagentState(parentSessionId, null, `subtask-${parentSessionId}-${partId}`);
        this.enrichSubagentFromSubtask(state, { agent, description, prompt, command });
        const pendingChildSessionId = this.dequeue(this.pendingChildSessionIdsByParent, parentSessionId);
        if (pendingChildSessionId) {
            this.attachSessionToSubagent(state.cardId, pendingChildSessionId);
        }
        else {
            this.getQueue(this.pendingSubagentCardIdsByParent, parentSessionId).push(state.cardId);
        }
        this.emitSubagentState();
    }
    trackChildSession(sessionId, parentSessionId) {
        this.trackedSessionParents.set(sessionId, parentSessionId);
        const pendingCardId = this.dequeue(this.pendingSubagentCardIdsByParent, parentSessionId);
        if (pendingCardId) {
            this.attachSessionToSubagent(pendingCardId, sessionId);
            this.emitSubagentState();
            return;
        }
        this.getQueue(this.pendingChildSessionIdsByParent, parentSessionId).push(sessionId);
    }
    handleSessionCreatedOrUpdated(event) {
        if (!this.currentSessionId) {
            return;
        }
        const { info } = event.properties;
        if (!info.parentID) {
            return;
        }
        if (this.finishedSubagentSessionIds.has(info.id)) {
            return;
        }
        // A background subagent's card outlives the run that started it, so an update of
        // its session arriving in a later run is not a stale discovery.
        const createdAt = info.time?.created;
        if (!this.subagentCardIdBySessionId.has(info.id) &&
            (!this.acceptsSubagentEvents ||
                (this.subagentRunStartedAt > 0 &&
                    typeof createdAt === "number" &&
                    createdAt < this.subagentRunStartedAt))) {
            this.finishedSubagentSessionIds.add(info.id);
            return;
        }
        if (!this.trackedSessionParents.has(info.parentID)) {
            return;
        }
        if (info.id === this.currentSessionId) {
            return;
        }
        if (!this.trackedSessionParents.has(info.id)) {
            this.trackChildSession(info.id, info.parentID);
        }
        const subagent = this.getOrCreateSubagentForSession(info.id);
        this.enrichSubagentFromSessionTitle(subagent, info.title);
        this.emitSubagentState();
    }
    updateSubagentFromAssistantMessage(info) {
        if (this.finishedSubagentSessionIds.has(info.sessionID)) {
            return;
        }
        const subagent = this.getOrCreateSubagentForSession(info.sessionID);
        if (info.agent) {
            subagent.agent = info.agent;
        }
        if (info.providerID) {
            subagent.providerID = info.providerID;
        }
        if (info.modelID) {
            subagent.modelID = info.modelID;
        }
        if (info.variant) {
            subagent.variant = info.variant;
        }
        if (info.tokens) {
            subagent.tokens = {
                input: info.tokens.input,
                output: info.tokens.output,
                reasoning: info.tokens.reasoning,
                cacheRead: info.tokens.cache?.read || 0,
                cacheWrite: info.tokens.cache?.write || 0,
            };
        }
        if (typeof info.cost === "number") {
            subagent.cost = info.cost;
        }
        subagent.updatedAt = Date.now();
        this.emitSubagentState();
    }
    updateSubagentToolState(sessionId, state, tool, callId, input, title) {
        if (this.finishedSubagentSessionIds.has(sessionId)) {
            return;
        }
        const subagent = this.getOrCreateSubagentForSession(sessionId);
        const status = "status" in state ? state.status : undefined;
        if (status === "running") {
            subagent.status = "running";
            subagent.terminalMessage = undefined;
        }
        if (status === "pending" && subagent.status === "pending") {
            subagent.status = "pending";
            subagent.terminalMessage = undefined;
        }
        if (callId && subagent.currentToolCallId !== callId) {
            subagent.currentToolCallId = callId;
            subagent.currentToolStartedAt = Date.now();
        }
        subagent.currentTool = tool;
        subagent.currentToolInput = input ? { ...input } : undefined;
        subagent.currentToolTitle = title;
        subagent.updatedAt = Date.now();
        this.emitSubagentState();
    }
    updateSubagentStepStart(sessionId, snapshot) {
        if (this.finishedSubagentSessionIds.has(sessionId)) {
            return;
        }
        const subagent = this.getOrCreateSubagentForSession(sessionId);
        subagent.status = "running";
        subagent.terminalMessage = undefined;
        subagent.currentTool = undefined;
        subagent.currentToolInput = undefined;
        subagent.currentToolTitle = snapshot?.trim() || subagent.currentToolTitle;
        subagent.updatedAt = Date.now();
        this.emitSubagentState();
    }
    updateSubagentStepFinish(sessionId, tokens, cost, snapshot) {
        if (this.finishedSubagentSessionIds.has(sessionId)) {
            return;
        }
        const subagent = this.getOrCreateSubagentForSession(sessionId);
        subagent.status = "running";
        subagent.terminalMessage = undefined;
        subagent.tokens = {
            input: tokens.input,
            output: tokens.output,
            reasoning: tokens.reasoning,
            cacheRead: tokens.cache.read,
            cacheWrite: tokens.cache.write,
        };
        subagent.cost += cost;
        if (snapshot?.trim()) {
            subagent.currentToolTitle = snapshot.trim();
        }
        subagent.updatedAt = Date.now();
        this.emitSubagentState();
    }
    setSubagentTerminalStatus(sessionId, status, terminalMessage) {
        const cardId = this.subagentCardIdBySessionId.get(sessionId);
        if (!cardId) {
            return;
        }
        const subagent = this.subagentStates.get(cardId);
        if (!subagent) {
            return;
        }
        subagent.status = status;
        subagent.currentTool = undefined;
        subagent.currentToolInput = undefined;
        subagent.currentToolTitle = undefined;
        subagent.currentToolCallId = undefined;
        subagent.currentToolStartedAt = undefined;
        subagent.terminalMessage = terminalMessage?.trim() || undefined;
        // Frozen on purpose: the card is re-rendered on a heartbeat, so a duration
        // derived from the current time would keep growing after the run ended.
        subagent.finishedAt = Date.now();
        subagent.updatedAt = Date.now();
        this.emitSubagentState();
        this.retireSubagent(cardId);
    }
    handleMessageUpdated(event) {
        const { info } = event.properties;
        if (info.sessionID === this.currentSessionId && info.role === "user") {
            this.acceptsSubagentEvents = true;
            this.subagentRunStartedAt =
                typeof info.time?.created === "number" ? info.time.created : Date.now();
        }
        if (this.isTrackedChildSession(info.sessionID)) {
            if (info.role === "assistant") {
                this.updateSubagentFromAssistantMessage(info);
            }
            return;
        }
        if (info.sessionID !== this.currentSessionId) {
            return;
        }
        const messageID = info.id;
        this.messages.set(messageID, { role: info.role });
        if (info.role === "user") {
            this.emitExternalUserInputIfReady(info.sessionID, messageID);
            return;
        }
        if (info.role === "assistant") {
            if (!this.textMessageStates.has(messageID)) {
                this.textMessageStates.set(messageID, {
                    orderedPartIds: [],
                    partTexts: new Map(),
                    optimisticUpdateCount: 0,
                });
                this.messageCount++;
                this.startTypingIndicator();
            }
            const textState = this.getOrCreateTextMessageState(messageID);
            const time = info.time;
            const isCompleted = Boolean(time?.completed);
            const messageText = this.getCombinedMessageText(messageID, isCompleted);
            if (!isCompleted && textState.optimisticUpdateCount === 1) {
                this.emitPartialText(info.sessionID, messageID, messageText);
            }
            // Extract and report tokens for EVERY message.updated with token data
            // (both intermediate and completed). This keeps keyboard context in sync.
            const assistantInfo = info;
            if (this.onTokensCallback && assistantInfo.tokens) {
                const tokens = {
                    input: assistantInfo.tokens.input,
                    output: assistantInfo.tokens.output,
                    reasoning: assistantInfo.tokens.reasoning,
                    cacheRead: assistantInfo.tokens.cache?.read || 0,
                    cacheWrite: assistantInfo.tokens.cache?.write || 0,
                };
                logger.debug(`[Aggregator] Tokens: input=${tokens.input}, output=${tokens.output}, reasoning=${tokens.reasoning}, cacheRead=${tokens.cacheRead}, cacheWrite=${tokens.cacheWrite}, completed=${isCompleted}`);
                // Call synchronously so keyboardManager is updated before onComplete sends the reply
                this.scheduleOutbound(() => this.onTokensCallback?.(info.sessionID, tokens, isCompleted), false);
            }
            if (isCompleted) {
                const finalText = messageText;
                logger.debug(`[Aggregator] Message part completed: messageId=${messageID}, textLength=${finalText.length}, totalParts=${textState.orderedPartIds.length}, session=${this.currentSessionId}`);
                // This is the only trace left once the placeholder is filtered out, so
                // an upstream regression stays visible in the logs.
                const droppedParts = textState.orderedPartIds.filter((partID) => isUpstreamEmptyResponseText(textState.partTexts.get(partID) || "", true));
                if (droppedParts.length > 0) {
                    logger.warn(`[Aggregator] Dropped upstream empty-response placeholder: messageId=${messageID}, parts=${droppedParts.length}, session=${this.currentSessionId}`);
                }
                // Extract and report cost
                if (this.onCostCallback && assistantInfo.cost !== undefined) {
                    logger.debug(`[Aggregator] Cost: $${assistantInfo.cost.toFixed(2)}`);
                    this.scheduleOutbound(() => this.onCostCallback?.(info.sessionID, assistantInfo.cost), false);
                }
                // A failed run finishes as a completed assistant message with NO text and
                // an `error` field (ModelUnavailableError, ProviderAuthError, APIError, ...).
                // Without this branch the bot stays silent while the server logs the error
                // (observed 2026-11-10 22:49/22:53 AWST: ModelUnavailableError -> no chat message).
                if (finalText.length === 0 && assistantInfo.error !== undefined && assistantInfo.error !== null) {
                    const errMessage = extractErrorMessage(assistantInfo.error) ?? "Unknown session error";
                    const where = [assistantInfo.providerID, assistantInfo.modelID].filter(Boolean).join("/");
                    const composed = where ? `[${where}] ${errMessage}` : errMessage;
                    logger.warn(`[Aggregator] Completed assistant message carries an error (no text): session=${info.sessionID}, ${composed}`);
                    const sessionId = this.currentSessionId;
                    this.scheduleOutbound(() => {
                        if (!sessionId) {
                            return;
                        }
                        this.onSessionErrorCallback?.(sessionId, composed);
                    }, true);
                }
                if (this.onCompleteCallback && finalText.length > 0) {
                    const sessionId = this.currentSessionId;
                    this.scheduleOutbound(() => {
                        if (!sessionId) {
                            return;
                        }
                        this.onCompleteCallback?.(sessionId, messageID, finalText, {
                            agent: info.agent,
                            providerID: info.providerID,
                            modelID: info.modelID,
                            createdAt: time?.created,
                            completedAt: time?.completed,
                        });
                    }, false);
                }
                this.cleanupCompletedMessage(messageID);
                logger.debug(`[Aggregator] Message completed cleanup: remaining messages=${this.textMessageStates.size}`);
            }
        }
    }
    handleMessagePartUpdated(event) {
        const { part } = event.properties;
        const isCurrentRootSession = part.sessionID === this.currentSessionId;
        const isTrackedChildSession = this.isTrackedChildSession(part.sessionID);
        if (!isCurrentRootSession && !isTrackedChildSession) {
            return;
        }
        if (part.type === "subtask") {
            this.registerSubtaskPart(part.sessionID, part.id, part.agent, part.description, part.prompt, part.command);
            return;
        }
        if (isTrackedChildSession) {
            if (part.type === "tool") {
                const state = part.state;
                const input = state.input;
                const title = "title" in state ? state.title : undefined;
                this.updateSubagentToolState(part.sessionID, state, part.tool, part.callID, input, title);
            }
            if (part.type === "step-start") {
                this.updateSubagentStepStart(part.sessionID, part.snapshot);
            }
            if (part.type === "step-finish") {
                this.updateSubagentStepFinish(part.sessionID, part.tokens, part.cost, part.snapshot);
            }
            return;
        }
        const messageID = part.messageID;
        const messageInfo = this.messages.get(messageID);
        // OpenCode injects synthetic text parts of its own: expanded file attachments,
        // MCP resource dumps, plan-mode hints. They are context for the model, never content
        // for the user - rendering them would echo a whole attached file back into the chat.
        if (part.type === "text" && "synthetic" in part && part.synthetic === true) {
            this.registerSyntheticPart(messageID, part.id);
            return;
        }
        if (part.type === "text") {
            this.registerKnownTextPart(messageID, part.id);
            this.registerTextPart(messageID, part.id);
        }
        if (part.type === "reasoning") {
            this.registerThinkingPart(messageID, part.id, this.extractReasoningTitle(part));
        }
        const deltaFromUpdated = "delta" in event.properties ? event.properties.delta : undefined;
        if (part.type === "text" &&
            typeof deltaFromUpdated === "string" &&
            deltaFromUpdated.length > 0) {
            this.emitThinkingFinishedOnce(part.sessionID, messageID);
            this.applyTextDelta(part.sessionID, messageID, part.id, deltaFromUpdated, part.text);
            return;
        }
        if (part.type === "reasoning" &&
            typeof deltaFromUpdated === "string" &&
            deltaFromUpdated.length > 0) {
            const partText = "text" in part && typeof part.text === "string" ? part.text : undefined;
            this.applyThinkingDelta(part.sessionID, messageID, part.id, deltaFromUpdated, partText, this.extractReasoningTitle(part));
            return;
        }
        if (part.type === "reasoning") {
            // Fire the thinking callback on every reasoning update. The first update
            // preserves the old lightweight indicator behavior for callers that do
            // not display full reasoning content.
            const isFirstUpdate = !this.thinkingFiredForMessages.has(messageID);
            if (isFirstUpdate) {
                this.thinkingFiredForMessages.add(messageID);
            }
            const partText = "text" in part && typeof part.text === "string" ? part.text : "";
            const wasUpdated = this.setThinkingPartSnapshot(messageID, part.id, partText, this.extractReasoningTitle(part));
            if (isFirstUpdate || wasUpdated) {
                this.emitThinkingUpdate(part.sessionID, messageID, isFirstUpdate);
            }
        }
        else if (part.type === "text" && "text" in part && part.text) {
            const wasUpdated = messageInfo && messageInfo.role === "assistant"
                ? this.setTextPartSnapshot(messageID, part.id, part.text)
                : this.setOptimisticTextSnapshot(messageID, part.id, part.text);
            if (!wasUpdated) {
                return;
            }
            this.emitThinkingFinishedOnce(part.sessionID, messageID);
            const fullText = this.getCombinedMessageText(messageID);
            if (messageInfo && messageInfo.role === "assistant") {
                this.startTypingIndicator();
                this.emitPartialText(part.sessionID, messageID, fullText);
            }
            else if (messageInfo && messageInfo.role === "user") {
                this.emitExternalUserInputIfReady(part.sessionID, messageID);
            }
            else {
                const state = this.getOrCreateTextMessageState(messageID);
                state.optimisticUpdateCount++;
                if (state.optimisticUpdateCount >= 2) {
                    this.emitPartialText(part.sessionID, messageID, fullText);
                }
            }
        }
        else if (part.type === "tool") {
            const state = part.state;
            const input = state.input;
            const title = "title" in state ? state.title : undefined;
            if (part.tool === "task") {
                this.updateSubagentFromTaskTool(part.sessionID, input);
                const childSessionId = "metadata" in state && state.metadata ? state.metadata.sessionId : undefined;
                if ("status" in state &&
                    state.status === "running" &&
                    input?.background === true &&
                    typeof childSessionId === "string") {
                    this.markBackgroundSubagent(childSessionId);
                }
            }
            logger.debug(`[Aggregator] Tool event: callID=${part.callID}, tool=${part.tool}, status=${"status" in state ? state.status : "unknown"}`);
            if (this.onRootToolUpdateCallback) {
                const callback = this.onRootToolUpdateCallback;
                this.scheduleOutbound(() => callback({
                    sessionId: part.sessionID,
                    messageId: messageID,
                    callId: part.callID,
                    tool: part.tool,
                    state: part.state,
                    input,
                    title,
                    metadata: "metadata" in state ? state.metadata : undefined,
                    hasFileAttachment: false,
                }), false);
            }
            if (part.tool === "question") {
                logger.debug(`[Aggregator] Question tool part update:`, JSON.stringify(part, null, 2));
                // If the question tool fails, clear the active poll
                // so the agent can recreate it with corrected data
                if ("status" in state && state.status === "error") {
                    logger.info(`[Aggregator] Question tool failed with error, clearing active poll. callID=${part.callID}`);
                    if (this.onQuestionErrorCallback) {
                        const sessionId = part.sessionID;
                        this.scheduleOutbound(() => {
                            this.onQuestionErrorCallback?.(sessionId);
                        }, true);
                    }
                    return;
                }
                // NOTE: Questions are now handled via "question.asked" event, not via tool part updates.
                // This ensures we have access to the requestID needed for question.reply().
            }
            if ("status" in state && state.status === "completed") {
                logger.debug(`[Aggregator] Tool completed: callID=${part.callID}, tool=${part.tool}`, JSON.stringify(state, null, 2));
                const completedKey = `completed-${part.callID}`;
                if (!this.processedToolStates.has(completedKey)) {
                    this.processedToolStates.add(completedKey);
                    const preparedFiles = this.prepareToolFiles(part.tool, input, title, state.metadata);
                    const hasFileAttachment = preparedFiles.some((file) => file.fileData);
                    const toolData = {
                        sessionId: part.sessionID,
                        messageId: messageID,
                        callId: part.callID,
                        tool: part.tool,
                        state: part.state,
                        input,
                        title,
                        metadata: state.metadata,
                        hasFileAttachment,
                    };
                    logger.debug(`[Aggregator] Sending tool notification to Telegram: tool=${part.tool}, title=${title || "N/A"}`);
                    if (this.onToolCallback) {
                        const callback = this.onToolCallback;
                        this.scheduleOutbound(() => callback(toolData), false);
                    }
                    if (hasFileAttachment && this.onToolFileCallback) {
                        logger.debug(`[Aggregator] Sending ${part.tool} files: ${preparedFiles
                            .map(({ fileData }) => fileData ? `${fileData.filename} (${fileData.buffer.length} bytes)` : "text line")
                            .join(", ")}`);
                        const callback = this.onToolFileCallback;
                        const files = preparedFiles.map(({ fileData, line }) => ({
                            fileData,
                            ...(line !== undefined ? { line } : {}),
                        }));
                        this.scheduleOutbound(() => callback({
                            ...toolData,
                            hasFileAttachment: true,
                            files,
                        }), false);
                    }
                    if (this.onFileChangeCallback) {
                        const callback = this.onFileChangeCallback;
                        for (const { fileChange } of preparedFiles) {
                            if (fileChange) {
                                this.scheduleOutbound(() => callback(part.sessionID, fileChange), false);
                            }
                        }
                    }
                }
            }
        }
    }
    handleMessagePartDelta(event) {
        const part = event.properties.part;
        const sessionID = part?.sessionID || event.properties.sessionID;
        const messageID = part?.messageID || event.properties.messageID;
        const partID = part?.id || event.properties.partID || "text";
        const partType = part?.type || event.properties.type;
        const delta = event.properties.delta;
        if (!sessionID || !messageID || typeof delta !== "string" || delta.length === 0) {
            return;
        }
        // Same filter as in handleMessagePartUpdated, applied to the streaming path: a delta
        // event often carries only the part id, so the flag is looked up in the registry too.
        const isSynthetic = part?.synthetic === true ||
            (this.syntheticPartIds.get(messageID)?.has(partID) ?? false);
        if (isSynthetic) {
            this.registerSyntheticPart(messageID, partID);
            return;
        }
        if (partType === "reasoning" || (!partType && this.isKnownThinkingPart(messageID, partID))) {
            const title = part ? this.extractReasoningTitle(part) : undefined;
            this.applyThinkingDelta(sessionID, messageID, partID, delta, part?.text, title);
            return;
        }
        if (partType && partType !== "text") {
            return;
        }
        if (partType === "text") {
            this.registerKnownTextPart(messageID, partID);
            this.registerTextPart(messageID, partID);
        }
        else {
            const knownTextIds = this.knownTextPartIds.get(messageID);
            const isKnownTextPart = knownTextIds?.has(partID) ?? false;
            const thinkingFired = this.thinkingFiredForMessages.has(messageID);
            if (thinkingFired && !isKnownTextPart) {
                return;
            }
            if (!thinkingFired && !isKnownTextPart) {
                this.registerKnownTextPart(messageID, partID);
                this.registerTextPart(messageID, partID);
            }
        }
        this.emitThinkingFinishedOnce(sessionID, messageID);
        this.applyTextDelta(sessionID, messageID, partID, delta, part?.text);
    }
    applyTextDelta(sessionID, messageID, partID, delta, fullTextHint) {
        if (sessionID !== this.currentSessionId) {
            return;
        }
        this.registerTextPart(messageID, partID);
        const state = this.getOrCreateTextMessageState(messageID);
        const previous = state.partTexts.get(partID) || "";
        let accumulated = `${previous}${delta}`;
        if (typeof fullTextHint === "string" && fullTextHint.length > accumulated.length) {
            accumulated = fullTextHint;
        }
        state.partTexts.set(partID, accumulated);
        const combined = this.getCombinedMessageText(messageID);
        if (!combined.trim()) {
            return;
        }
        const messageInfo = this.messages.get(messageID);
        if (messageInfo?.role === "user") {
            this.emitExternalUserInputIfReady(sessionID, messageID);
            return;
        }
        this.startTypingIndicator();
        this.emitPartialText(sessionID, messageID, combined);
    }
    extractReasoningTitle(part) {
        if (!isRecord(part)) {
            return undefined;
        }
        for (const key of ["title", "heading", "summary", "name"]) {
            const value = part[key];
            if (typeof value === "string" && value.trim()) {
                return value;
            }
        }
        const metadata = part.metadata;
        if (isRecord(metadata)) {
            for (const key of ["title", "heading", "summary", "name"]) {
                const value = metadata[key];
                if (typeof value === "string" && value.trim()) {
                    return value;
                }
            }
        }
        return undefined;
    }
    getOrCreateThinkingMessageState(messageID) {
        let state = this.thinkingMessageStates.get(messageID);
        if (!state) {
            state = {
                orderedPartIds: [],
                sections: new Map(),
            };
            this.thinkingMessageStates.set(messageID, state);
        }
        return state;
    }
    isKnownThinkingPart(messageID, partID) {
        return this.thinkingMessageStates.get(messageID)?.sections.has(partID) ?? false;
    }
    registerThinkingPart(messageID, partID, title) {
        const state = this.getOrCreateThinkingMessageState(messageID);
        if (!state.orderedPartIds.includes(partID)) {
            state.orderedPartIds.push(partID);
        }
        const existing = state.sections.get(partID);
        if (!existing) {
            const section = { id: partID, text: "" };
            if (title) {
                section.title = title;
            }
            state.sections.set(partID, section);
            return;
        }
        if (title && existing.title !== title) {
            existing.title = title;
        }
    }
    setThinkingPartSnapshot(messageID, partID, text, title) {
        this.registerThinkingPart(messageID, partID, title);
        const state = this.getOrCreateThinkingMessageState(messageID);
        const existing = state.sections.get(partID);
        const nextTitle = title ?? existing?.title;
        if (existing && existing.text === text && existing.title === nextTitle) {
            return false;
        }
        const next = { id: partID, text };
        if (nextTitle) {
            next.title = nextTitle;
        }
        state.sections.set(partID, next);
        return true;
    }
    applyThinkingDelta(sessionID, messageID, partID, delta, fullTextHint, title) {
        if (sessionID !== this.currentSessionId) {
            return;
        }
        this.registerThinkingPart(messageID, partID, title);
        const state = this.getOrCreateThinkingMessageState(messageID);
        const existing = state.sections.get(partID);
        const previous = existing?.text ?? "";
        let accumulated = `${previous}${delta}`;
        if (typeof fullTextHint === "string" && fullTextHint.length > accumulated.length) {
            accumulated = fullTextHint;
        }
        this.setThinkingPartSnapshot(messageID, partID, accumulated, title ?? existing?.title);
        this.emitThinkingUpdate(sessionID, messageID, false);
    }
    getThinkingSections(messageID) {
        const state = this.thinkingMessageStates.get(messageID);
        if (!state) {
            return [];
        }
        return state.orderedPartIds
            .map((partID) => state.sections.get(partID))
            .filter((section) => Boolean(section))
            .map((section) => ({ ...section }));
    }
    emitThinkingUpdate(sessionId, messageId, isFirstUpdate) {
        if (!this.onThinkingCallback) {
            return;
        }
        const sections = this.getThinkingSections(messageId);
        if (sections.length === 0) {
            return;
        }
        const callback = this.onThinkingCallback;
        this.scheduleOutbound(() => {
            callback({ sessionId, messageId, sections, isFirstUpdate });
        }, true);
    }
    emitThinkingFinishedOnce(sessionId, messageId) {
        if (!this.onThinkingFinishedCallback ||
            !this.thinkingFiredForMessages.has(messageId) ||
            this.thinkingFinishedForMessages.has(messageId)) {
            return;
        }
        this.thinkingFinishedForMessages.add(messageId);
        const callback = this.onThinkingFinishedCallback;
        this.scheduleOutbound(() => {
            callback(sessionId, messageId);
        }, true);
    }
    emitExternalUserInputIfReady(sessionId, messageId) {
        if (sessionId !== this.currentSessionId || this.deliveredExternalUserMessageIds.has(messageId)) {
            return;
        }
        const messageInfo = this.messages.get(messageId);
        if (!messageInfo || messageInfo.role !== "user") {
            return;
        }
        const messageText = this.getCombinedMessageText(messageId).trim();
        if (!messageText) {
            return;
        }
        this.deliveredExternalUserMessageIds.add(messageId);
        this.cleanupCompletedMessage(messageId);
        if (!this.onExternalUserInputCallback) {
            return;
        }
        const callback = this.onExternalUserInputCallback;
        this.scheduleOutbound(() => {
            return Promise.resolve(callback(sessionId, messageId, messageText)).catch((err) => {
                logger.error("[Aggregator] Error in external user input callback:", err);
            });
        }, true);
    }
    cleanupCompletedMessage(messageId) {
        this.textMessageStates.delete(messageId);
        this.thinkingMessageStates.delete(messageId);
        this.messages.delete(messageId);
        this.partHashes.delete(messageId);
        this.knownTextPartIds.delete(messageId);
        this.syntheticPartIds.delete(messageId);
        this.thinkingFiredForMessages.delete(messageId);
        this.thinkingFinishedForMessages.delete(messageId);
        if (this.textMessageStates.size === 0) {
            logger.debug("[Aggregator] No more active messages, stopping typing indicator");
            this.stopTypingIndicator();
        }
    }
    emitPartialText(sessionId, messageId, messageText) {
        if (!this.onPartialCallback || !messageText.trim()) {
            return;
        }
        const callback = this.onPartialCallback;
        this.scheduleOutbound(() => {
            try {
                callback(sessionId, messageId, messageText);
            }
            catch (err) {
                logger.error("[Aggregator] Error in partial callback:", err);
            }
        }, false);
    }
    getOrCreateTextMessageState(messageID) {
        const existing = this.textMessageStates.get(messageID);
        if (existing) {
            return existing;
        }
        const state = {
            orderedPartIds: [],
            partTexts: new Map(),
            optimisticUpdateCount: 0,
        };
        this.textMessageStates.set(messageID, state);
        return state;
    }
    registerKnownTextPart(messageID, partID) {
        if (!this.knownTextPartIds.has(messageID)) {
            this.knownTextPartIds.set(messageID, new Set());
        }
        this.knownTextPartIds.get(messageID).add(partID);
    }
    registerSyntheticPart(messageID, partID) {
        if (!this.syntheticPartIds.has(messageID)) {
            this.syntheticPartIds.set(messageID, new Set());
        }
        this.syntheticPartIds.get(messageID).add(partID);
    }
    registerTextPart(messageID, partID) {
        const state = this.getOrCreateTextMessageState(messageID);
        if (!state.orderedPartIds.includes(partID)) {
            state.orderedPartIds.push(partID);
        }
    }
    setTextPartSnapshot(messageID, partID, text) {
        const normalized = text;
        const partHash = this.hashString(`${partID}\n${normalized}`);
        if (!this.partHashes.has(messageID)) {
            this.partHashes.set(messageID, new Set());
        }
        const hashes = this.partHashes.get(messageID);
        if (hashes.has(partHash)) {
            return false;
        }
        hashes.add(partHash);
        this.registerTextPart(messageID, partID);
        const state = this.getOrCreateTextMessageState(messageID);
        state.partTexts.set(partID, normalized);
        return true;
    }
    setOptimisticTextSnapshot(messageID, partID, text) {
        const wasUpdated = this.setTextPartSnapshot(messageID, partID, text);
        if (!wasUpdated) {
            return false;
        }
        const state = this.getOrCreateTextMessageState(messageID);
        state.orderedPartIds = [partID];
        state.partTexts = new Map([[partID, text]]);
        return true;
    }
    getCombinedMessageText(messageID, isFinal = false) {
        const state = this.textMessageStates.get(messageID);
        if (!state) {
            return "";
        }
        const texts = state.orderedPartIds.map((partID) => state.partTexts.get(partID) || "");
        // The placeholder is produced for model responses only, so user text is
        // never filtered - it must reach the bot verbatim.
        if (this.messages.get(messageID)?.role === "user") {
            return texts.join("");
        }
        return texts.filter((text) => !isUpstreamEmptyResponseText(text, isFinal)).join("");
    }
    prepareToolFiles(tool, input, title, metadata) {
        if (tool === "write" && input) {
            const filePath = typeof input.filePath === "string" ? normalizePathForDisplay(input.filePath) : "";
            const content = typeof input.content === "string" ? input.content : "";
            const hasContent = typeof input.content === "string";
            if (!filePath || !hasContent) {
                return [];
            }
            return [
                {
                    fileData: prepareCodeFile(content, filePath, "write"),
                    fileChange: {
                        file: filePath,
                        additions: content.split("\n").length,
                        deletions: 0,
                    },
                },
            ];
        }
        if (tool === "edit" && metadata) {
            const filediff = isRecord(metadata.filediff) ? metadata.filediff : undefined;
            const filePath = typeof filediff?.file === "string" && filediff.file
                ? normalizePathForDisplay(filediff.file)
                : "";
            const diffText = typeof metadata.diff === "string" ? metadata.diff : "";
            if (!filePath || !diffText) {
                return [];
            }
            return [
                {
                    fileData: prepareCodeFile(diffText, filePath, "edit"),
                    fileChange: {
                        file: filePath,
                        additions: typeof filediff?.additions === "number" ? filediff.additions : 0,
                        deletions: typeof filediff?.deletions === "number" ? filediff.deletions : 0,
                    },
                },
            ];
        }
        if (tool === "apply_patch") {
            const changes = getPatchFileChanges(metadata);
            if (changes.length > 0) {
                return changes.map((change) => ({
                    fileData: change.diff ? prepareCodeFile(change.diff, change.path, "edit") : null,
                    fileChange: {
                        file: change.path,
                        additions: change.additions,
                        deletions: change.deletions,
                    },
                    line: formatPatchFileLine(change),
                }));
            }
            const filediff = isRecord(metadata?.filediff) ? metadata.filediff : undefined;
            const filePathFromInput = input && typeof input.filePath === "string"
                ? normalizePathForDisplay(input.filePath)
                : input && typeof input.path === "string"
                    ? normalizePathForDisplay(input.path)
                    : "";
            const filePathFromTitle = title ? extractFirstUpdatedFileFromTitle(title) : "";
            const filePath = (typeof filediff?.file === "string" && filediff.file && normalizePathForDisplay(filediff.file)) ||
                filePathFromInput ||
                normalizePathForDisplay(filePathFromTitle);
            const diffText = typeof metadata?.diff === "string"
                ? metadata.diff
                : input && typeof input.patchText === "string"
                    ? input.patchText
                    : "";
            if (!filePath) {
                return [];
            }
            const fileChange = filediff
                ? {
                    file: filePath,
                    additions: typeof filediff.additions === "number" ? filediff.additions : 0,
                    deletions: typeof filediff.deletions === "number" ? filediff.deletions : 0,
                }
                : diffText
                    ? (() => {
                        const changes = countDiffChangesFromText(diffText);
                        return {
                            file: filePath,
                            additions: changes.additions,
                            deletions: changes.deletions,
                        };
                    })()
                    : null;
            const fileData = diffText ? prepareCodeFile(diffText, filePath, "edit") : null;
            return fileData || fileChange ? [{ fileData, fileChange }] : [];
        }
        return [];
    }
    hashString(str) {
        let hash = 0;
        for (let i = 0; i < str.length; i++) {
            const char = str.charCodeAt(i);
            hash = (hash << 5) - hash + char;
            hash = hash & hash;
        }
        return hash.toString(36);
    }
    handleSessionStatus(event) {
        const { sessionID, status } = event.properties;
        if (sessionID !== this.currentSessionId) {
            return;
        }
        if (status?.type === "busy") {
            this.liveTurnStartedAt ??= Date.now();
            return;
        }
        if (status?.type !== "retry" || !this.onSessionRetryCallback) {
            return;
        }
        const callback = this.onSessionRetryCallback;
        const message = status.message?.trim() || "Unknown retry error";
        logger.warn(`[Aggregator] Session retry: session=${sessionID}, attempt=${status.attempt ?? "n/a"}, message=${message}`);
        this.scheduleOutbound(() => {
            callback({
                sessionId: sessionID,
                attempt: status.attempt,
                message,
                next: status.next,
            });
        }, true);
    }
    handleSessionIdle(event) {
        const { sessionID } = event.properties;
        if (this.isTrackedChildSession(sessionID)) {
            logger.info(`[Aggregator] Subagent session became idle: ${sessionID}`);
            this.setSubagentTerminalStatus(sessionID, "completed");
            this.emitSessionRunEnded(sessionID);
            return;
        }
        if (sessionID !== this.currentSessionId) {
            return;
        }
        logger.info(`[Aggregator] Session became idle: ${sessionID}`);
        this.emitSessionRunEnded(sessionID);
        this.liveTurnStartedAt = null;
        this.turnEndCount++;
        this.acceptsSubagentEvents = false;
        this.retireForegroundSubagents();
        // Stop typing indicator when session goes idle
        this.stopTypingIndicator();
        if (this.onSessionIdleCallback) {
            const callback = this.onSessionIdleCallback;
            const idleInfo = { interrupted: isInterruptedIdle(event.properties) };
            // Returned, so a drain of held work waits for the run to be closed in the chat.
            this.scheduleOutbound(() => callback(sessionID, idleInfo), true);
        }
    }
    handleSessionCompacted(event) {
        const properties = event.properties;
        const { sessionID } = properties;
        if (sessionID !== this.currentSessionId) {
            return;
        }
        logger.info(`[Aggregator] Session compacted: ${sessionID}`);
        // Reload context from history after compaction
        if (this.onSessionCompactedCallback) {
            const callback = this.onSessionCompactedCallback;
            this.scheduleOutbound(() => {
                const project = getCurrentProject();
                if (project && callback) {
                    callback(sessionID, project.worktree);
                }
            }, true);
        }
    }
    handleSessionError(event) {
        const { sessionID, error } = event.properties;
        // The serve error envelope often carries no session/model detail: a bad model id
        // arrives as {name:"UnknownError", data:{message:"Unknown error"}} (verified live
        // 2026-11-11 00:12:55 AWST). Attach the model the session is pinned to so the chat
        // message is actionable instead of "Unknown error".
        const rawMessage = extractErrorMessage(error) ?? "Unknown session error";
        let message = rawMessage;
        if (rawMessage === "Unknown error" || rawMessage === "Unknown session error") {
            let where = null;
            try {
                const stored = getCurrentModel();
                if (stored?.providerID) {
                    where = `${stored.providerID}/${stored.modelID ?? "?"}`;
                }
            }
            catch {
                // settings unavailable — keep the bare message
            }
            message = where
                ? `${rawMessage} (model ${where} — server gave no cause; try /mode to switch provider)`
                : `${rawMessage} (server gave no cause; try /mode to switch provider)`;
        }
        if (error !== undefined && !isRecord(error)) {
            logger.warn(`[Aggregator] session.error with unexpected error shape`, error);
        }
        if (sessionID && this.isTrackedChildSession(sessionID)) {
            logger.warn(`[Aggregator] Subagent session error: ${sessionID}: ${message}`);
            this.setSubagentTerminalStatus(sessionID, "error", message);
            this.emitSessionRunEnded(sessionID);
            return;
        }
        if (!sessionID || sessionID !== this.currentSessionId) {
            return;
        }
        logger.warn(`[Aggregator] Session error: ${sessionID}: ${message}`);
        this.emitSessionRunEnded(sessionID);
        this.liveTurnStartedAt = null;
        this.turnEndCount++;
        this.acceptsSubagentEvents = false;
        this.retireForegroundSubagents();
        this.stopTypingIndicator();
        if (this.onSessionErrorCallback) {
            const callback = this.onSessionErrorCallback;
            this.scheduleOutbound(() => {
                callback(sessionID, message);
            }, true);
        }
    }
    handleQuestionAsked(event) {
        const { id, sessionID, questions } = event.properties;
        const isTrackedChild = this.isTrackedChildSession(sessionID);
        if (sessionID !== this.currentSessionId && !isTrackedChild) {
            logger.debug(`[Aggregator] Ignoring question.asked for different session: ${sessionID} (current: ${this.currentSessionId})`);
            return;
        }
        logger.info(`[Aggregator] Question asked: requestID=${id}, questions=${questions.length}, subagent=${isTrackedChild}`);
        if (this.onQuestionCallback) {
            const callback = this.onQuestionCallback;
            this.scheduleOutbound(async () => {
                try {
                    await callback(questions, id, sessionID);
                }
                catch (err) {
                    logger.error("[Aggregator] Error in question callback:", err);
                }
            }, true);
        }
    }
    handleQuestionSettled(properties, outcome) {
        const { sessionID, requestID } = properties;
        if (sessionID !== this.currentSessionId && !this.isTrackedChildSession(sessionID)) {
            logger.debug(`[Aggregator] Ignoring settled question for different session: ${sessionID} (current: ${this.currentSessionId})`);
            return;
        }
        logger.info(`[Aggregator] Question settled: requestID=${requestID}, outcome=${outcome}`);
        if (this.onQuestionSettledCallback) {
            const callback = this.onQuestionSettledCallback;
            this.scheduleOutbound(async () => {
                try {
                    await callback(sessionID, requestID, outcome);
                }
                catch (err) {
                    logger.error("[Aggregator] Error in question settled callback:", err);
                }
            }, true);
        }
    }
    emitSessionRunEnded(sessionID) {
        if (!this.onSessionRunEndedCallback) {
            return;
        }
        const callback = this.onSessionRunEndedCallback;
        this.scheduleOutbound(async () => {
            try {
                await callback(sessionID);
            }
            catch (err) {
                logger.error("[Aggregator] Error in session run ended callback:", err);
            }
        }, true);
    }
    handleSessionDiff(event) {
        const properties = event.properties;
        if (properties.sessionID !== this.currentSessionId) {
            return;
        }
        logger.debug(`[Aggregator] Session diff: ${properties.diff.length} files changed`);
        if (this.onSessionDiffCallback) {
            const diffs = properties.diff.map((d) => ({
                file: d.file ?? "",
                additions: d.additions,
                deletions: d.deletions,
            }));
            const callback = this.onSessionDiffCallback;
            this.scheduleOutbound(() => {
                callback(properties.sessionID, diffs);
            }, true);
        }
    }
    handlePermissionAsked(event) {
        const request = event.properties;
        const isCurrent = request.sessionID === this.currentSessionId;
        const isTrackedChild = this.isTrackedChildSession(request.sessionID);
        if (!isCurrent && !isTrackedChild) {
            logger.debug(`[Aggregator] Ignoring permission.asked for different session: ${request.sessionID} (current: ${this.currentSessionId})`);
            return;
        }
        logger.info(`[Aggregator] Permission asked: requestID=${request.id}, type=${request.permission}, patterns=${request.patterns.length}, subagent=${isTrackedChild}`);
        if (this.onPermissionCallback) {
            const callback = this.onPermissionCallback;
            const run = () => {
                this.permissionQueue = this.permissionQueue.then(() => callback(request)).catch((err) => {
                    logger.error("[Aggregator] Error in permission callback:", err);
                });
                return this.permissionQueue;
            };
            this.scheduleOutbound(run, false);
        }
    }
    handlePermissionReplied(event) {
        const { sessionID, requestID } = event.properties;
        // An older server may leave the decision out; the prompt then ends without naming it.
        const reply = event.properties.reply ?? null;
        const isCurrent = sessionID === this.currentSessionId;
        const isTrackedChild = this.isTrackedChildSession(sessionID);
        if (!isCurrent && !isTrackedChild) {
            logger.debug(`[Aggregator] Ignoring permission.replied for different session: ${sessionID} (current: ${this.currentSessionId})`);
            return;
        }
        logger.info(`[Aggregator] Permission replied: requestID=${requestID}, reply=${reply ?? "unknown"}`);
        if (this.onPermissionRepliedCallback) {
            const callback = this.onPermissionRepliedCallback;
            this.scheduleOutbound(async () => {
                try {
                    await callback(sessionID, requestID, reply);
                }
                catch (err) {
                    logger.error("[Aggregator] Error in permission replied callback:", err);
                }
            }, true);
        }
    }
}
