// Event-vocabulary shim for opencode serve 1.18.32 (path A, task grinev-steer).
// Translates the classic (`message.*`/`session.status`/...) and `session.next.*`
// SSE vocabulary that 1.18.32 emits on /global/event into the V2 event vocabulary
// (session.execution.* / session.text.* / session.step.* / session.tool.* /
// session.inbox.*) that dist/opencode/v2/events.js translates for the bot.
// Mounted at the V2 stream ingest point by the fetch wrapper in client.js.
const isRecord = (value) => !!value && typeof value === "object" && !Array.isArray(value);
const asNumber = (value) => (typeof value === "number" && Number.isFinite(value) ? value : undefined);
const msOf = (value, fallback) => {
    if (typeof value === "number" && Number.isFinite(value)) {
        return value;
    }
    if (typeof value === "string") {
        const parsed = Date.parse(value);
        if (Number.isFinite(parsed)) {
            return parsed;
        }
    }
    return fallback;
};
const DEFAULT_TOKENS = { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } };
const toErrorPayload = (error) => {
    if (isRecord(error) && typeof error.message === "string") {
        return error;
    }
    if (isRecord(error) && typeof error.type === "string") {
        return { ...error, message: error.message ?? error.type };
    }
    return { message: typeof error === "string" && error ? error : "Unknown error" };
};
export function createClassicToV2Mapper() {
    const assistantStarted = new Set();
    const assistantEnded = new Set();
    const userMessages = new Map();
    const userEchoed = new Set();
    const partKinds = new Map();
    const toolSeen = new Set();
    const lastStepModel = new Map();
    const make = (baseId, index, type, data, directory, created) => {
        const event = {
            id: `${baseId}:shim${index}`,
            type,
            data,
            created,
        };
        if (typeof directory === "string" && directory) {
            event.location = { directory };
        }
        return event;
    };
    const ensureAssistant = (baseId, out, sessionID, messageID, directory, created) => {
        if (!messageID || assistantStarted.has(messageID)) {
            return;
        }
        assistantStarted.add(messageID);
        const model = lastStepModel.get(sessionID) ?? { providerID: "", id: "" };
        out.push(make(`synth:${baseId}:${messageID}`, out.length, "session.step.started", {
            sessionID,
            assistantMessageID: messageID,
            started: created,
            agent: "",
            model,
        }, directory, created));
    };
    const mapClassicPart = (props, directory, created, baseId) => {
        const part = props.part;
        if (!isRecord(part) || typeof part.type !== "string") {
            return [];
        }
        const sessionID = typeof part.sessionID === "string" ? part.sessionID : props.sessionID ?? "";
        const messageID = typeof part.messageID === "string" ? part.messageID : "";
        const out = [];
        if (part.type === "step-start" || part.type === "step-finish") {
            return out;
        }
        if (part.type === "text" || part.type === "reasoning") {
            partKinds.set(part.id, part.type);
            if (userMessages.has(messageID)) {
                if (!userEchoed.has(messageID) && typeof part.text === "string") {
                    userEchoed.add(messageID);
                    out.push(make(baseId, out.length, "session.inbox.enqueued", {
                        sessionID,
                        inboxID: messageID,
                        item: { type: "user", payload: { text: part.text } },
                    }, directory, created));
                    out.push(make(baseId, out.length, "session.inbox.delivered", {
                        sessionID,
                        inboxID: messageID,
                    }, directory, created));
                }
                return out;
            }
            ensureAssistant(baseId, out, sessionID, messageID, directory, created);
            const kind = part.type === "reasoning" ? "session.reasoning" : "session.text";
            out.push(make(baseId, out.length, `${kind}.ended`, {
                sessionID,
                assistantMessageID: messageID,
                ordinal: String(part.id),
                text: typeof part.text === "string" ? part.text : "",
            }, directory, created));
            return out;
        }
        if (part.type !== "tool" || typeof part.callID !== "string") {
            return out;
        }
        const state = isRecord(part.state) ? part.state : {};
        ensureAssistant(baseId, out, sessionID, messageID, directory, created);
        const id = out.length;
        const call = make(baseId, id, "session.tool.input.started", {
            id: part.callID,
            sessionID,
            assistantMessageID: messageID,
            name: typeof part.tool === "string" ? part.tool : "unknown",
        }, directory, created);
        const input = isRecord(state.input) ? state.input : {};
        const called = make(baseId, id + 1, "session.tool.called", {
            id: part.callID,
            input,
        }, directory, created);
        if (state.status === "pending") {
            if (!toolSeen.has(part.callID)) {
                toolSeen.add(part.callID);
                out.push(call);
            }
            return out;
        }
        if (state.status === "running") {
            if (!toolSeen.has(part.callID)) {
                toolSeen.add(part.callID);
                out.push(call, called);
            }
            else {
                out.push(called);
            }
            if (isRecord(state.metadata)) {
                out.push(make(baseId, id + 2, "session.tool.progress", {
                    id: part.callID,
                    metadata: state.metadata,
                }, directory, created));
            }
            return out;
        }
        if (state.status === "completed") {
            if (!toolSeen.has(part.callID)) {
                toolSeen.add(part.callID);
                out.push(call, called);
            }
            else {
                out.push(called);
            }
            out.push(make(baseId, id + 3, "session.tool.success", {
                id: part.callID,
                ...(isRecord(state.metadata) ? { metadata: state.metadata } : {}),
                content: typeof state.output === "string"
                    ? [{ type: "text", text: state.output }]
                    : Array.isArray(state.content)
                        ? state.content
                        : [],
            }, directory, created));
            toolSeen.delete(part.callID);
            return out;
        }
        if (state.status === "error") {
            if (!toolSeen.has(part.callID)) {
                toolSeen.add(part.callID);
                out.push(call, called);
            }
            else {
                out.push(called);
            }
            out.push(make(baseId, id + 4, "session.tool.failed", {
                id: part.callID,
                error: toErrorPayload(state.error),
            }, directory, created));
            toolSeen.delete(part.callID);
            return out;
        }
        return out;
    };
    const mapClassicMessageUpdated = (props, directory, created, baseId) => {
        const info = props.info;
        if (!isRecord(info) || typeof info.id !== "string") {
            return [];
        }
        const sessionID = typeof props.sessionID === "string" ? props.sessionID : info.sessionID ?? "";
        const out = [];
        if (info.role === "user") {
            userMessages.set(info.id, sessionID);
            return out;
        }
        if (info.role !== "assistant") {
            return out;
        }
        const model = {
            providerID: typeof info.providerID === "string" ? info.providerID : "",
            id: typeof info.modelID === "string" ? info.modelID : "",
        };
        if (asNumber(info.time?.completed) === undefined) {
            if (!assistantStarted.has(info.id)) {
                assistantStarted.add(info.id);
                lastStepModel.set(sessionID, model);
                out.push(make(baseId, out.length, "session.step.started", {
                    sessionID,
                    assistantMessageID: info.id,
                    started: msOf(info.time?.created, created),
                    agent: typeof info.agent === "string" ? info.agent : info.mode ?? "",
                    model,
                }, directory, created));
            }
            return out;
        }
        if (assistantEnded.has(info.id)) {
            return out;
        }
        assistantEnded.add(info.id);
        lastStepModel.set(sessionID, model);
        if (isRecord(info.error)) {
            ensureAssistant(baseId, out, sessionID, info.id, directory, created);
            assistantStarted.delete(info.id);
            out.push(make(baseId, out.length, "session.step.failed", {
                sessionID,
                assistantMessageID: info.id,
                error: toErrorPayload(info.error),
            }, directory, created));
            return out;
        }
        ensureAssistant(baseId, out, sessionID, info.id, directory, created);
        assistantStarted.delete(info.id);
        const finish = typeof info.finish === "string" ? info.finish : "stop";
        out.push(make(baseId, out.length, "session.step.ended", {
            sessionID,
            assistantMessageID: info.id,
            finish,
            cost: asNumber(info.cost) ?? 0,
            tokens: isRecord(info.tokens) ? info.tokens : DEFAULT_TOKENS,
        }, directory, created));
        return out;
    };
    const mapClassicDelta = (props, directory, created, baseId) => {
        const messageID = typeof props.messageID === "string" ? props.messageID : "";
        const partID = typeof props.partID === "string" ? props.partID : "";
        const sessionID = typeof props.sessionID === "string" ? props.sessionID : "";
        if (!messageID || typeof props.delta !== "string" || userMessages.has(messageID)) {
            return [];
        }
        if (props.field !== "text" && props.field !== undefined) {
            return [];
        }
        const out = [];
        ensureAssistant(baseId, out, sessionID, messageID, directory, created);
        const kind = partKinds.get(partID) === "reasoning" ? "session.reasoning" : "session.text";
        out.push(make(baseId, out.length, `${kind}.delta`, {
            sessionID,
            assistantMessageID: messageID,
            ordinal: partID,
            delta: props.delta,
        }, directory, created));
        return out;
    };
    const mapNext = (type, props, directory, created, baseId) => {
        const out = [];
        const push = (t, data) => out.push(make(baseId, out.length, t, data, directory, created));
        const sessionID = typeof props.sessionID === "string" ? props.sessionID : "";
        if (type === "session.next.prompt.admitted") {
            push("session.inbox.enqueued", {
                sessionID,
                inboxID: props.messageID,
                item: { type: "user", payload: { text: props.prompt?.text ?? "" } },
            });
            return out;
        }
        if (type === "session.next.prompted") {
            push("session.inbox.delivered", { sessionID, inboxID: props.messageID });
            return out;
        }
        if (type === "session.next.step.started") {
            const assistantMessageID = props.assistantMessageID;
            if (assistantStarted.has(assistantMessageID)) {
                return out;
            }
            assistantStarted.add(assistantMessageID);
            push("session.execution.started", { sessionID });
            lastStepModel.set(sessionID, isRecord(props.model) ? props.model : { providerID: "", id: "" });
            push("session.step.started", {
                sessionID,
                assistantMessageID,
                started: msOf(props.timestamp, created),
                agent: typeof props.agent === "string" ? props.agent : "",
                model: isRecord(props.model) ? props.model : { providerID: "", id: "" },
                ...(typeof props.snapshot === "string" ? { snapshot: props.snapshot } : {}),
            });
            return out;
        }
        if (type === "session.next.step.ended") {
            const finish = typeof props.finish === "string" ? props.finish : "stop";
            assistantStarted.delete(props.assistantMessageID);
            if (assistantEnded.has(props.assistantMessageID)) {
                return out;
            }
            assistantEnded.add(props.assistantMessageID);
            push("session.step.ended", {
                sessionID,
                assistantMessageID: props.assistantMessageID,
                finish,
                cost: asNumber(props.cost) ?? 0,
                tokens: isRecord(props.tokens) ? props.tokens : DEFAULT_TOKENS,
                ...(typeof props.snapshot === "string" ? { snapshot: props.snapshot } : {}),
            });
            if (finish !== "tool-calls") {
                push("session.execution.succeeded", { sessionID });
            }
            return out;
        }
        if (type === "session.next.step.failed") {
            assistantStarted.delete(props.assistantMessageID);
            push("session.step.failed", {
                sessionID,
                assistantMessageID: props.assistantMessageID,
                error: toErrorPayload(props.error),
            });
            push("session.execution.failed", { sessionID, error: toErrorPayload(props.error) });
            return out;
        }
        if (type.startsWith("session.next.text.") || type.startsWith("session.next.reasoning.")) {
            const kind = type.includes(".text.") ? "session.text" : "session.reasoning";
            const suffix = type.split(".").pop();
            push(`${kind}.${suffix}`, {
                sessionID,
                assistantMessageID: props.assistantMessageID,
                ordinal: String(props.textID ?? props.reasoningID ?? props.ordinal ?? "0"),
                ...(typeof props.text === "string" ? { text: props.text } : {}),
                ...(typeof props.delta === "string" ? { delta: props.delta } : {}),
            });
            return out;
        }
        if (type.startsWith("session.next.tool.input.")) {
            return out;
        }
        if (type === "session.next.tool.called") {
            push("session.tool.input.started", {
                id: props.callID,
                sessionID,
                assistantMessageID: props.assistantMessageID,
                name: typeof props.tool === "string" ? props.tool : "unknown",
            });
            push("session.tool.called", { id: props.callID, input: isRecord(props.input) ? props.input : {} });
            return out;
        }
        if (type === "session.next.tool.success") {
            push("session.tool.success", {
                id: props.callID,
                ...(isRecord(props.structured) ? { metadata: props.structured } : {}),
                content: Array.isArray(props.content) ? props.content : [],
            });
            return out;
        }
        if (type === "session.next.tool.failed") {
            push("session.tool.failed", {
                id: props.callID,
                error: toErrorPayload(props.error),
            });
            return out;
        }
        return out;
    };
    const mapClassic = (type, props, directory, created, baseId) => {
        const out = [];
        const push = (t, data) => out.push(make(baseId, out.length, t, data, directory, created));
        const sessionID = typeof props.sessionID === "string" ? props.sessionID : "";
        switch (type) {
            case "server.connected":
                push("server.connected", {});
                return out;
            case "server.heartbeat":
                return out;
            case "session.status": {
                const status = isRecord(props.status) ? props.status : {};
                if (status.type === "busy") {
                    push("session.execution.started", { sessionID });
                }
                else if (status.type === "idle") {
                    push("session.execution.succeeded", { sessionID });
                }
                else if (status.type === "retry") {
                    push("session.retry.scheduled", {
                        sessionID,
                        attempt: status.attempt,
                        error: toErrorPayload(status.message),
                        at: status.next,
                    });
                }
                return out;
            }
            case "session.idle":
                return out;
            case "session.error":
                push("session.execution.failed", { sessionID, error: toErrorPayload(props.error) });
                return out;
            case "message.updated":
                return mapClassicMessageUpdated(props, directory, created, baseId);
            case "message.part.updated":
                return mapClassicPart(props, directory, created, baseId);
            case "message.part.delta":
                return mapClassicDelta(props, directory, created, baseId);
            case "session.created": {
                const info = isRecord(props.info) ? props.info : {};
                push("session.created", {
                    sessionID,
                    location: { directory: typeof info.directory === "string" ? info.directory : directory ?? "" },
                    projectID: typeof info.projectID === "string" ? info.projectID : "",
                    ...(typeof info.title === "string" ? { title: info.title } : {}),
                    ...(typeof info.parentID === "string" ? { parentID: info.parentID } : {}),
                });
                return out;
            }
            case "session.updated": {
                const info = isRecord(props.info) ? props.info : {};
                if (typeof info.title === "string" && info.title) {
                    push("session.renamed", { sessionID, title: info.title });
                }
                return out;
            }
            case "permission.updated": {
                push("permission.asked", {
                    id: props.id ?? props.requestID,
                    sessionID,
                    action: props.action ?? props.permission,
                    resources: props.resources ?? props.patterns ?? [],
                    metadata: props.metadata ?? {},
                    save: props.save ?? props.always ?? [],
                });
                return out;
            }
            case "permission.replied":
                push("permission.replied", {
                    sessionID,
                    requestID: props.requestID ?? props.id,
                    reply: props.reply ?? "once",
                });
                return out;
            default:
                return out;
        }
    };
    return function map(raw) {
        if (!isRecord(raw)) {
            return [];
        }
        let inner = raw;
        let directory = typeof raw.directory === "string" ? raw.directory : undefined;
        if (isRecord(raw.payload) && typeof raw.payload.type === "string") {
            inner = raw.payload;
            directory = directory ?? (typeof raw.payload.location?.directory === "string" ? raw.payload.location.directory : undefined);
        }
        const type = inner.type;
        if (typeof type !== "string") {
            return [];
        }
        const baseId = typeof inner.id === "string" ? inner.id : `evt${Date.now()}`;
        if (isRecord(inner.data) && !("properties" in inner)) {
            return [inner];
        }
        const props = isRecord(inner.properties) ? inner.properties : {};
        const created = msOf(props.time, Date.now());
        if (type.startsWith("session.next.")) {
            return mapNext(type, props, directory, created, baseId);
        }
        return mapClassic(type, props, directory, created, baseId);
    };
}
/**
 * TransformStream over the /global/event byte stream: unwraps `{directory,project,payload}`
 * frames, maps each through the classic/next -> V2 mapper, and re-emits one `data:` frame
 * per synthetic V2 event. Comment/keepalive blocks pass through unchanged.
 */
export function createV2ShimTransform(mapper) {
    const encoder = new TextEncoder();
    const decoder = new TextDecoder();
    let buffer = "";
    return new TransformStream({
        transform(chunk, controller) {
            buffer += decoder.decode(chunk, { stream: true });
            let boundary;
            while ((boundary = buffer.indexOf("\n\n")) >= 0) {
                const block = buffer.slice(0, boundary);
                buffer = buffer.slice(boundary + 2);
                controller.enqueue(encoder.encode(remapBlock(block, mapper)));
            }
            if (buffer.length > 32 * 1024 * 1024) {
                buffer = "";
            }
        },
        flush(controller) {
            const rest = buffer;
            buffer = "";
            if (rest.trim()) {
                controller.enqueue(encoder.encode(remapBlock(rest, mapper)));
            }
        },
    });
}
function remapBlock(block, mapper) {
    if (!block.includes("data:")) {
        return `${block}\n\n`;
    }
    const data = block
        .split("\n")
        .flatMap((line) => (line.startsWith("data:") ? [line.slice(5).trimStart()] : []))
        .join("\n");
    if (!data) {
        return `${block}\n\n`;
    }
    let raw;
    try {
        raw = JSON.parse(data);
    }
    catch {
        return "";
    }
    let events;
    try {
        events = mapper(raw);
    }
    catch {
        return "";
    }
    if (events.length === 0) {
        return "";
    }
    return events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("");
}
