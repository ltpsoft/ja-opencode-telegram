import { OpenCode } from "@opencode/client";
import { Service } from "@opencode/client/service";
import { createClassicToV2Mapper, createV2ShimTransform } from "./shim.js";
import { createV2EventTranslator } from "./events.js";
import { toFormAnswer, toV1Agent, toV1Commands, toV1FileDiff, toV1GlobalSession, toV1McpStatus, toV1Message, toV1Permission, toV1Project, toV1Providers, toV1Question, toV1Session, toV2PromptInput, } from "./mappers.js";
const HEARTBEAT_INTERVAL_MS = 10_000;
const MESSAGE_PAGE_SIZE = 200;
const MAX_MESSAGE_PAGES = 50;
const COMPLETION_POLL_INTERVAL_MS = 250;
const COMPLETION_POLL_ATTEMPTS = 40;
const SERVER_IDENTITY_TIMEOUT_MS = 2_000;
function isNotFound(error) {
    // Declared answers are named after their tag (SessionNotFoundError, ...); an undeclared
    // 404 arrives as a ClientError carrying the status.
    if (error.name.endsWith("NotFoundError")) {
        return true;
    }
    const { reason, cause } = error;
    return (error.name === "ClientError" &&
        reason === "UnexpectedStatus" &&
        cause?.status === 404);
}
/** Reports V2 "not found" answers in the V1 error shape the bot already recognises. */
function toV1Error(error) {
    if (error instanceof Error && isNotFound(error)) {
        return { name: "NotFoundError", data: { message: error.message } };
    }
    return error;
}
async function run(operation) {
    try {
        return { data: await operation(), error: undefined };
    }
    catch (error) {
        return { data: undefined, error: toV1Error(error) };
    }
}
function location(directory) {
    return directory ? { location: { directory } } : {};
}
function parseModelRef(model) {
    if (!model) {
        return undefined;
    }
    const separator = model.indexOf("/");
    if (separator <= 0) {
        return undefined;
    }
    return { providerID: model.slice(0, separator), id: model.slice(separator + 1) };
}
async function fetchDefaultModelFromConfig(baseUrl) {
    // Server 1.18.x answers the SDK's model.default endpoint with the web UI (text/html);
    // fall back to GET /config -> {model: "provider/id"} for the same information.
    try {
        const res = await fetch(`${baseUrl}/config`);
        if (!res.ok) {
            return { data: undefined };
        }
        const cfg = await res.json();
        return { data: parseModelRef(typeof cfg.model === "string" ? cfg.model : undefined) };
    }
    catch {
        return { data: undefined };
    }
}
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/**
 * The OpenCode V2 server behind the client surface the bot already speaks: the methods the
 * bot calls, with V1 request and result shapes, and the V2 event stream translated into V1
 * events. Only that surface is implemented, plus the typed V2-only operations in
 * `V2ClientExtension`; everything else is absent.
 */
export function createV2OpencodeClient(options) {
    const client = OpenCode.make({
        baseUrl: options.baseUrl,
        ...(options.headers ? { headers: options.headers } : {}),
        // opencode serve 1.18.x wants POST /api/session/{id}/prompt with
        // { prompt: {text,files,agents}, delivery, ... }; @opencode/client@2.0.21
        // sends the flat {text,files,delivery} shape and gets 400 "Missing key at
        // [prompt]". Rewrite just that request so prompts are admitted.
        fetch: async (url, init) => {
            try {
                const href = typeof url === 'string' ? url
                    : url && typeof url === 'object' && typeof url.href === 'string' ? url.href
                        : '';
                const method = (init?.method ?? 'GET').toUpperCase();
                if (method === 'POST'
                    && /\/api\/session\/[^/]+\/prompt$/.test(href)
                    && typeof init?.body === 'string') {
                    const body = JSON.parse(init.body);
                    if (body && typeof body === 'object'
                        && !('prompt' in body) && typeof body.text === 'string') {
                        const prompt = { text: body.text };
                        if (body.files !== undefined) prompt.files = body.files;
                        if (body.agents !== undefined) prompt.agents = body.agents;
                        const next = { ...body, prompt };
                        delete next.text;
                        delete next.files;
                        delete next.agents;
                        init = { ...init, body: JSON.stringify(next) };
                    }
                }
            }
            catch {
                // never break a request over the rewrite — send it unchanged
            }
            // opencode serve 1.18.32 has no session.execution.* events (the V2 translator's
            // vocabulary). GET /api/event only carries durable message.part.updated frames.
            // /global/event is the union of every project's stream — classic message.*/
            // session.* for project "global" plus session.next.* for the others — wrapped
            // as {directory, project, payload}. Redirect there and reshape each frame into
            // V2 event vocabulary at the stream ingest point (see shim.js).
            try {
                const href2 = typeof url === 'string' ? url
                    : url && typeof url === 'object' && typeof url.href === 'string' ? url.href
                        : '';
                const method2 = (init?.method ?? 'GET').toUpperCase();
                if (method2 === 'GET' && /\/api\/event(\?.*)?$/.test(href2)) {
                    const upstream = await fetch(href2.replace('/api/event', '/global/event'), init);
                    if (upstream.ok && upstream.body && typeof upstream.body.pipeThrough === 'function') {
                        const mapper = createClassicToV2Mapper();
                        return new Response(
                            upstream.body.pipeThrough(createV2ShimTransform(mapper)),
                            {
                                status: upstream.status,
                                statusText: upstream.statusText,
                                headers: upstream.headers,
                            },
                        );
                    }
                    return upstream;
                }
            }
            catch {
                // never break a request over the redirect — fall through unchanged
            }
            return fetch(url, init);
        },
    });
    // Replies to V2 forms and permissions need the session and, for forms, the fields;
    // both are learned from the lists and the event stream.
    const forms = new Map();
    const permissionSessions = new Map();
    const rememberForm = (form) => {
        forms.set(form.id, form);
    };
    // The process behind the last stream connection: a different one on the next connection
    // means the server restarted in between.
    let lastServerPid = null;
    /** Whether the server restarted since the previous connection; undefined when unknown. */
    async function readServerRestart() {
        let timer;
        try {
            const info = await Promise.race([
                client.server.info(),
                new Promise((resolve) => {
                    timer = setTimeout(() => resolve(null), SERVER_IDENTITY_TIMEOUT_MS);
                }),
            ]);
            if (!info) {
                // The server behind this connection is unknown: the next answer cannot be compared.
                lastServerPid = null;
                return undefined;
            }
            const previousPid = lastServerPid;
            lastServerPid = info.pid;
            return previousPid === null ? undefined : previousPid !== info.pid;
        }
        catch {
            lastServerPid = null;
            return undefined;
        }
        finally {
            clearTimeout(timer);
        }
    }
    async function applySelection(sessionID, agent, model, variant) {
        if (!agent && !model) {
            return;
        }
        const session = await client.session.get({ sessionID });
        if (agent && session.agent !== agent) {
            await client.session.switchAgent({ sessionID, agent });
        }
        if (model &&
            (session.model?.id !== model.id ||
                session.model.providerID !== model.providerID ||
                (variant !== undefined && session.model.variant !== variant))) {
            await client.session.switchModel({
                sessionID,
                model: { ...model, ...(variant ? { variant } : {}) },
            });
        }
    }
    async function admitPrompt(params) {
        await applySelection(params.sessionID, params.agent, params.model ? { providerID: params.model.providerID, id: params.model.modelID } : undefined, params.variant);
        const { text, files } = toV2PromptInput(params.parts);
        return client.session.prompt({
            sessionID: params.sessionID,
            text: params.system ? `${params.system}\n\n${text}` : text,
            ...(files.length > 0 ? { files } : {}),
            delivery: params.delivery ?? "queue",
        });
    }
    async function listMessages(sessionID, limit) {
        if (limit !== undefined) {
            // Other entry kinds (idle markers, model switches) share the page, so over-fetch.
            const page = await client.message.list({ sessionID, limit: limit * 3, order: "desc" });
            return [...page.data].reverse();
        }
        const all = [];
        let cursor;
        for (let page = 0; page < MAX_MESSAGE_PAGES; page++) {
            // A cursor carries its own order; the server refuses both together.
            const result = await client.message.list({
                sessionID,
                limit: MESSAGE_PAGE_SIZE,
                ...(cursor ? { cursor } : { order: "asc" }),
            });
            all.push(...result.data);
            const next = result.cursor.next;
            if (!next || result.data.length === 0) {
                break;
            }
            cursor = next;
        }
        return all;
    }
    async function sessionMessages(sessionID, limit) {
        const [session, messages] = await Promise.all([
            client.session.get({ sessionID }),
            listMessages(sessionID, limit),
        ]);
        const mapped = messages
            .map((message) => toV1Message(message, sessionID, session.location.directory))
            .filter((message) => message !== null);
        return limit !== undefined ? mapped.slice(-limit) : mapped;
    }
    async function lastAssistantMessage(sessionID) {
        for (let attempt = 0; attempt < COMPLETION_POLL_ATTEMPTS; attempt++) {
            const messages = await sessionMessages(sessionID, 10);
            const last = [...messages].reverse().find((message) => message.info.role === "assistant");
            if (last && last.info.role === "assistant" && last.info.time.completed) {
                return last;
            }
            await delay(COMPLETION_POLL_INTERVAL_MS);
        }
        throw new Error(`No completed assistant reply in session ${sessionID}`);
    }
    async function runCommand(params) {
        await applySelection(params.sessionID, params.agent, parseModelRef(params.model), params.variant);
        const skills = await client.skill.list();
        const text = params.arguments ?? "";
        if (skills.data.some((skill) => skill.id === params.command)) {
            await client.session.prompt({
                sessionID: params.sessionID,
                text: text || `/${params.command}`,
                skills: [{ id: params.command }],
                delivery: "queue",
            });
            return;
        }
        await client.session.command({
            sessionID: params.sessionID,
            name: params.command,
            text,
            delivery: "queue",
        });
    }
    async function findForm(requestID, sessionID) {
        const cached = forms.get(requestID);
        if (cached) {
            return cached;
        }
        if (!sessionID) {
            throw new Error(`Unknown question request: ${requestID}`);
        }
        const form = await client.session.form.get({ sessionID, formID: requestID });
        rememberForm(form);
        return form;
    }
    function translatedStream(signal) {
        const translate = createV2EventTranslator({
            onForm: rememberForm,
        });
        const queue = [];
        let wake = null;
        let finished = false;
        let failure;
        let lastDelivered = Date.now();
        const notify = () => {
            const resolve = wake;
            wake = null;
            resolve?.();
        };
        // Keepalive frames carry no event; they become heartbeats so an idle but healthy
        // stream does not look dead to the idle-timeout guard.
        const onActivity = () => {
            if (Date.now() - lastDelivered >= HEARTBEAT_INTERVAL_MS) {
                lastDelivered = Date.now();
                const heartbeat = {
                    id: `heartbeat:${lastDelivered}`,
                    type: "server.heartbeat",
                    properties: {},
                };
                queue.push({ payload: heartbeat });
                notify();
            }
        };
        void (async () => {
            try {
                for await (const event of client.event.subscribe({
                    ...(signal ? { signal } : {}),
                    onActivity,
                })) {
                    // Read before the connect is handed on, so it is known ahead of the events after it.
                    const restarted = event.type === "server.connected" ? await readServerRestart() : undefined;
                    for (const translated of translate(event, restarted)) {
                        if (translated.payload.type === "permission.asked") {
                            permissionSessions.set(translated.payload.properties.id, translated.payload.properties.sessionID);
                        }
                        queue.push(translated);
                    }
                    notify();
                }
            }
            catch (error) {
                failure = error;
            }
            finally {
                finished = true;
                notify();
            }
        })();
        return (async function* () {
            while (true) {
                const next = queue.shift();
                if (next) {
                    lastDelivered = Date.now();
                    yield next;
                    continue;
                }
                if (failure !== undefined) {
                    throw failure;
                }
                if (finished) {
                    return;
                }
                await new Promise((resolve) => {
                    wake = resolve;
                });
            }
        })();
    }
    const adapter = {
        global: {
            health: () => run(async () => {
                try {
                    const info = await client.server.info();
                    return { healthy: true, version: info.version };
                }
                catch {
                    // opencode serve 1.18.32 answers GET /api/info with the SPA HTML, which the
                    // SDK rejects as UnsupportedContentType. Without a healthy answer the bot's
                    // ready sequence never runs, so it never restores the session or subscribes
                    // to events. Fall back to the classic /global/health route.
                    const res = await fetch(`${options.baseUrl.replace(/\/+$/, "")}/global/health`, {
                        signal: AbortSignal.timeout(5000),
                    });
                    if (!res.ok) {
                        throw new Error(`OpenCode health probe failed: HTTP ${res.status}`);
                    }
                    const body = await res.json();
                    if (!body || body.healthy !== true) {
                        throw new Error("OpenCode health probe reported unhealthy");
                    }
                    return { healthy: true, version: body.version };
                }
            }),
            event: async (eventOptions) => ({
                stream: translatedStream(eventOptions?.signal),
            }),
        },
        event: {
            subscribe: async (_params, eventOptions) => ({
                stream: (async function* () {
                    for await (const envelope of translatedStream(eventOptions?.signal)) {
                        yield envelope.payload;
                    }
                })(),
            }),
        },
        project: {
            list: () => run(async () => (await client.project.list()).map(toV1Project)),
        },
        location: {
            reload: () => run(async () => {
                await client.location.reload();
                return true;
            }),
        },
        experimental: {
            session: {
                list: (params) => run(async () => {
                    const result = await client.session.list({
                        order: "desc",
                        ...(params.limit ? { limit: params.limit } : {}),
                        ...(params.roots ? { parentID: null } : {}),
                    });
                    return result.data.map(toV1GlobalSession);
                }),
            },
        },
        session: {
            list: (params) => run(async () => {
                const result = await client.session.list({
                    order: "desc",
                    ...(params.directory ? { directory: params.directory } : {}),
                    ...(params.limit ? { limit: params.limit } : {}),
                    ...(params.roots ? { parentID: null } : {}),
                });
                return result.data.map(toV1Session);
            }),
            get: (params) => run(async () => toV1Session(await client.session.get({ sessionID: params.sessionID }))),
            create: (params) => run(async () => toV1Session(await client.session.create({
                location: { directory: params.directory },
                ...(params.title ? { title: params.title } : {}),
            }))),
            update: (params) => run(async () => {
                await client.session.update({
                    sessionID: params.sessionID,
                    ...(params.title !== undefined ? { title: params.title } : {}),
                });
                return toV1Session(await client.session.get({ sessionID: params.sessionID }));
            }),
            delete: (params) => run(async () => {
                await client.session.remove({ sessionID: params.sessionID });
                return true;
            }),
            status: () => run(async () => {
                const active = await client.session.active();
                return Object.fromEntries(Object.keys(active).map((id) => [id, { type: "busy" }]));
            }),
            messages: (params) => run(() => sessionMessages(params.sessionID, params.limit)),
            message: (params) => run(async () => {
                const [session, message] = await Promise.all([
                    client.session.get({ sessionID: params.sessionID }),
                    client.session.message.get({
                        sessionID: params.sessionID,
                        messageID: params.messageID,
                    }),
                ]);
                const mapped = toV1Message(message, params.sessionID, session.location.directory);
                if (!mapped) {
                    throw Object.assign(new Error(`Message not found: ${params.messageID}`), {
                        name: "MessageNotFoundError",
                    });
                }
                return mapped;
            }),
            promptAsync: (params) => run(async () => {
                const admitted = await admitPrompt(params);
                return params.delivery ? { inboxID: admitted.id } : undefined;
            }),
            inbox: {
                list: (params) => run(async () => (await client.session.inbox.list({ sessionID: params.sessionID })).map((item) => item.id)),
                cancel: (params) => run(async () => {
                    await client.session.inbox.cancel({
                        sessionID: params.sessionID,
                        inboxID: params.inboxID,
                    });
                    return true;
                }),
            },
            prompt: (params) => run(async () => {
                await admitPrompt(params);
                await client.session.wait({ sessionID: params.sessionID });
                return lastAssistantMessage(params.sessionID);
            }),
            command: (params) => run(async () => {
                await runCommand(params);
                return undefined;
            }),
            abort: (params) => run(async () => {
                await client.session.interrupt({ sessionID: params.sessionID });
                return true;
            }),
            summarize: (params) => run(async () => {
                await client.session.compact({ sessionID: params.sessionID, delivery: "queue" });
                return true;
            }),
            diff: (params) => run(async () => (await client.session.diff({ sessionID: params.sessionID })).map(toV1FileDiff)),
            fork: (params) => run(async () => toV1Session(await client.session.fork({
                sessionID: params.sessionID,
                ...(params.messageID ? { before: params.messageID } : {}),
            }))),
            revert: (params) => run(async () => {
                await client.session.revert.stage({
                    sessionID: params.sessionID,
                    messageID: params.messageID,
                });
                return toV1Session(await client.session.get({ sessionID: params.sessionID }));
            }),
        },
        config: {
            providers: () => run(async () => {
                const [models, providers, defaultModel] = await Promise.all([
                    client.model.list(),
                    client.provider.list(),
                    client.model.default().catch(() => fetchDefaultModelFromConfig(options.baseUrl)),
                ]);
                return {
                    providers: toV1Providers(providers.data, models.data),
                    default: defaultModel.data
                        ? { [defaultModel.data.providerID]: defaultModel.data.id }
                        : {},
                };
            }),
        },
        app: {
            agents: (params) => run(async () => (await client.agent.list(location(params?.directory))).data.map(toV1Agent)),
        },
        command: {
            list: (params) => run(async () => {
                const [commands, skills] = await Promise.all([
                    client.command.list(location(params?.directory)),
                    client.skill.list(location(params?.directory)),
                ]);
                return toV1Commands(commands.data, skills.data);
            }),
        },
        mcp: {
            status: (params) => run(async () => toV1McpStatus((await client.mcp.list(location(params?.directory))).data)),
            connect: (params) => run(async () => {
                await client.mcp.connect({ server: params.name, ...location(params.directory) });
                return true;
            }),
            disconnect: (params) => run(async () => {
                await client.mcp.disconnect({ server: params.name, ...location(params.directory) });
                return true;
            }),
        },
        question: {
            list: (params) => run(async () => {
                const result = await client.form.list(location(params?.directory));
                return result.data.map((form) => {
                    rememberForm(form);
                    return toV1Question(form);
                });
            }),
            reply: (params) => run(async () => {
                const form = await findForm(params.requestID, params.sessionID);
                await client.session.form.reply({
                    sessionID: form.sessionID,
                    formID: form.id,
                    answer: toFormAnswer(form, params.answers ?? []),
                });
                forms.delete(form.id);
                return true;
            }),
            reject: (params) => run(async () => {
                const form = await findForm(params.requestID, params.sessionID);
                await client.session.form.cancel({ sessionID: form.sessionID, formID: form.id });
                forms.delete(form.id);
                return true;
            }),
        },
        permission: {
            list: (params) => run(async () => {
                const result = await client.permission.request.list(location(params?.directory));
                return result.data.map((request) => {
                    permissionSessions.set(request.id, request.sessionID);
                    return toV1Permission(request);
                });
            }),
            reply: (params) => run(async () => {
                const sessionID = params.sessionID ?? permissionSessions.get(params.requestID);
                if (!sessionID) {
                    throw new Error(`Unknown permission request: ${params.requestID}`);
                }
                await client.permission.reply({
                    sessionID,
                    requestID: params.requestID,
                    decision: params.reply ?? "once",
                    ...(params.message ? { message: params.message } : {}),
                });
                permissionSessions.delete(params.requestID);
                return true;
            }),
        },
    };
    // The adapter implements exactly the part of the V1 client surface the bot calls.
    return adapter;
}
/**
 * URL of the V2 background server registered for this user, or null when no registered
 * server answers. There is one per user: a new registered server replaces it.
 */
export async function findRegisteredV2ServerUrl() {
    try {
        return (await Service.discover())?.url ?? null;
    }
    catch {
        return null;
    }
}
