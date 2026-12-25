import { USER_HEADER_PREFIX } from "@saxby/core";
import { extractIntent, replaceMessageText } from "../../pipeline/extract.js";
import { resolvePipeline } from "../../pipeline/resolve.js";
import { classifyModel } from "../../pipeline/model-name.js";
import { moveAudioFirst } from "../../pipeline/audio-first.js";
import { checkChatBody } from "../../pipeline/body-check.js";
import { startTrace } from "../../observability/trace.js";
import { observeResponse } from "../../observability/stream.js";
import { identifyClient } from "../../log/client.js";
import {
    admitLoad,
    createLoadHold,
    OUTCOME_ABANDONED,
    OUTCOME_REFUSED,
    STATUS_CLIENT_LEFT,
    STATUS_MEMORY_REFUSED,
} from "../../memory/gate.js";
import { applyMessagePrefix, readConversation } from "../../prefix/apply.js";

//  The request fields `client_defaults` may fill in. The config schema
//  allows the same list and no more, so a default is never a way to
//  rewrite an arbitrary part of a request.
const CLIENT_DEFAULT_FIELDS = ["reasoning_effort"];

//  A body Saxby cannot read: the code on its 400, and the start of
//  its row's route, which ends with the part the body check named
//  (`invalid:messages`). A body that is not JSON never reaches the
//  check, so its part and its sentence are set here.
const CODE_INVALID_BODY = "invalid_body";
const ROUTE_INVALID = "invalid:";
const PART_JSON = "json";
const PROBLEM_NOT_JSON = "Body must be valid JSON.";

//  ---------------------------------------------------------------------
//  Header construction
//  ---------------------------------------------------------------------

/**
 * Copies Open WebUI's user headers onto the upstream request, as the
 * client sent them, when `forward_user_headers` says so. Off, nothing
 * is copied and the route sends what it always has. The catch-all
 * reads the same switch (routes/catch-all.js). Headers reports names
 * in lowercase, so the prefix matches however the client spelt them.
 */
function copyUserHeaders(c, headers) {
    if (!c.get("config").forward_user_headers) {
        return;
    }

    for (const [name, value] of c.req.raw.headers) {
        if (name.startsWith(USER_HEADER_PREFIX)) {
            headers[name] = value;
        }
    }
}

/**
 * Builds upstream headers. Deliberately minimal: forwarding the
 * client's headers wholesale sends a stale Content-Length (the body
 * is rewritten) and an Accept-Encoding that makes the upstream gzip
 * a stream we then re-frame.
 */
function buildUpstreamHeaders(c) {
    const headers = { "Content-Type": "application/json" };

    copyUserHeaders(c, headers);

    //  Saxby's own API token stops here (main.js sets the flag). Any
    //  other Authorization value is the client's business with the
    //  backend and is passed on.
    if (c.get("sentApiToken")) {
        return headers;
    }

    const auth = c.req.header("Authorization");

    if (!auth) {
        return headers;
    }

    headers.Authorization = auth;

    return headers;
}

/**
 * Strips headers that break a re-piped stream. fetch() already
 * decompressed the body, so a surviving content-encoding tells the
 * client to gunzip plaintext.
 */
function buildDownstreamHeaders(upstreamRes) {
    const headers = new Headers(upstreamRes.headers);

    headers.delete("content-encoding");
    headers.delete("content-length");

    return headers;
}

//  ---------------------------------------------------------------------
//  Usage reporting
//  ---------------------------------------------------------------------

/**
 * Asks the upstream to report token usage on a streamed response.
 */
function requestUsageReporting(body) {
    if (body.stream !== true) {
        return;
    }

    if (body.stream_options) {
        return;
    }

    body.stream_options = { include_usage: true };
}

/**
 * Fills in the request fields the config sets for this client, where
 * the request left them out. A value the client sent always stands.
 *
 * Returns what was added, or null, so it can be traced and logged: an
 * added field shapes the response as surely as an injected prompt.
 */
function applyClientDefaults(body, client, config) {
    const defaults = config.client_defaults?.[client.signature];

    if (!defaults) {
        return null;
    }

    const added = {};

    for (const field of CLIENT_DEFAULT_FIELDS) {
        if (defaults[field] === undefined) {
            continue;
        }

        if (body[field] !== undefined) {
            continue;
        }

        body[field] = defaults[field];
        added[field] = defaults[field];
    }

    if (Object.keys(added).length === 0) {
        return null;
    }

    return added;
}

/**
 * Injects a model's system_prefix, if it declares one.
 *
 * Merges into an existing system message rather than adding a second
 * one, because several local models honour only the first. Returns
 * the text applied so it can be traced and logged — an injected
 * prompt that nothing records is a response shaped by something
 * invisible.
 */
function applySystemPrefix(body, targetModel, config) {
    const prefix = config.catalog[targetModel]?.system_prefix;

    if (!prefix) {
        return null;
    }

    const messages = body.messages || [];
    const first = messages[0];

    if (first?.role === "system") {
        if (typeof first.content === "string") {
            first.content = `${prefix}\n\n${first.content}`;
            return prefix;
        }
    }

    messages.unshift({ role: "system", content: prefix });
    body.messages = messages;

    return prefix;
}

//  ---------------------------------------------------------------------
//  A body Saxby cannot read
//  ---------------------------------------------------------------------

/**
 * Reads the request's JSON and checks it (pipeline/body-check.js).
 * A body that is not JSON is a problem like any the check finds. The
 * parser's own message is dropped: it can quote the body.
 * @returns {Promise<{ body: unknown, problem: { part: string,
 *     message: string } | null }>}
 */
async function readBody(c) {
    let body;

    try {
        body = await c.req.json();
    } catch {
        return {
            body: null,
            problem: { part: PART_JSON, message: PROBLEM_NOT_JSON },
        };
    }

    return { body, problem: checkChatBody(body) };
}

/**
 * The two request fields a row holds, read from a body that failed
 * the check. The model name only when it was a string, since the
 * column is text and a row that cannot be written drops its whole
 * batch.
 */
function readUnchecked(body) {
    if (typeof body !== "object") {
        return { model: "", stream: null };
    }

    if (body === null) {
        return { model: "", stream: null };
    }

    return {
        model: typeof body.model === "string" ? body.model : "",
        stream: body.stream ?? null,
    };
}

/**
 * The intent of a request whose messages were never read: a bypass, a
 * raw passthrough, and a body refused before routing. Nothing was
 * measured, so every count is zero.
 */
function unreadIntent() {
    return {
        override: null,
        tags: [],
        features: {},
        histogram: {},
        metrics: {
            estimatedTokens: 0,
            chars: 0,
            lines: 0,
            codeRatio: 0,
        },
    };
}

/**
 * Answers a body Saxby cannot read: a 400 that says what was wrong,
 * and a row closed at once, so a client that sends such bodies is
 * counted like any other. The row holds nothing from the body but
 * its model name and whether it asked to stream. The sentence names
 * a field by path and never quotes it, so it is safe on the trace.
 *
 * @param {Object} read - from readBody, with its problem set
 * @param {Object} request - what the handler knows of the request
 */
async function refuseBody(c, read, request) {
    const { log, tracer } = request;
    const problem = read.problem;
    const asked = readUnchecked(read.body);

    tracer.warn(problem.message);

    const logId = log?.record({
        requestId: tracer.id,
        receivedAt: request.receivedAt,
        client: request.client,
        requestedModel: asked.model,
        stream: asked.stream,
        decision: {
            tier: "refused",
            route: `${ROUTE_INVALID}${problem.part}`,
            model: null,
            candidates: [],
            scores: [],
            skipped: [],
            abstentions: [],
            exhausted: false,
        },
        intent: unreadIntent(),
        prompt: null,
        promptHash: await log?.hashPrompt(""),
        semantic: null,
        systemPrefix: null,
        clientDefaults: null,
        messagePrefix: null,
        audioMoved: 0,
        proxyCaller: request.proxyCaller,
    });

    if (logId) {
        log.complete(logId, {
            outcome: "refused",
            ttfbMs: null,
            durationMs: Math.round(performance.now() - request.startedAt),
            promptTokens: null,
            completionTokens: null,
        });
    }

    return c.json({
        error: {
            message: problem.message,
            type: "invalid_request_error",
            code: CODE_INVALID_BODY,
        },
    }, 400);
}

//  ---------------------------------------------------------------------
//  Route
//  ---------------------------------------------------------------------

/**
 * Mounts POST /v1/chat/completions: the route every chat request
 * takes through the pipeline, the memory gate and the proxy, with a
 * decision-log row for each, bypass and raw passthrough included.
 * @param {import("hono").Hono} app
 * @returns {void}
 */
export function registerChatRoutes(app) {
    app.post("/v1/chat/completions", async (c) => {
        const config = c.get("config");
        const log = c.get("log");
        const semantic = c.get("semantic");
        const broker = c.get("broker");

        const read = await readBody(c);

        const startedAt = performance.now();
        const receivedAt = new Date().toISOString();

        const tracer = startTrace("chat");

        const client = identifyClient(
            (name) => c.req.header(name),
            config,
        );

        //  Who called through a trusted proxy, as the guard judged it
        //  (main.js sets it from security/guard.js), or null. Taken
        //  from the guard and never from the headers here: on a direct
        //  request any local program could have sent them.
        const proxyCaller = c.get("proxyCaller") ?? null;

        //  Before anything reads the body. Every step below trusts
        //  its shape: `messages` is an array of objects or is not
        //  there, and `model` is a string or is not there.
        if (read.problem) {
            return refuseBody(c, read, {
                log,
                tracer,
                client,
                proxyCaller,
                startedAt,
                receivedAt,
            });
        }

        const body = read.body;
        const rawModel = body.model || "";
        const requested = classifyModel(rawModel);

        tracer.ingest(body);

        //  Read before the /command strip or the time note rewrites
        //  a message: its hash must match what the client sends back.
        const conversation = readConversation(body);

        //  For every mode. A default belongs to the client, whichever
        //  way its request names a model.
        const clientDefaults = applyClientDefaults(body, client, config);

        if (clientDefaults) {
            tracer.defaults(client.signature, clientDefaults);
        }

        let targetModel = rawModel;
        let logId = null;
        let ttfbMs = null;
        let usage = { promptTokens: null, completionTokens: null };
        let systemPrefix = null;
        let messagePrefix = null;
        let audioMoved = 0;

        //  ---- Direct hardware bypass: saxby/<model> -----------------
        if (requested.mode === "bypass") {
            targetModel = requested.target;
            body.model = targetModel;
            tracer.proxy(`bypass ${targetModel}`);
        }

        //  ---- Smart routing: model === "saxby" ----------------------
        if (requested.mode === "route") {
            const extracted = extractIntent(body, config);
            tracer.extract(extracted);

            //  Async now: Tier 3 makes one embedding call, but only
            //  when tiers 1 and 2 both abstained. The client goes in
            //  for `client_routes`, which may name this client's model.
            const decision = await resolvePipeline(
                extracted,
                config,
                semantic,
                client,
            );

            tracer.resolve(decision);
            tracer.summary(decision);

            if (decision.tier === "fallback") {
                if (extracted.tags.length > 0) {
                    tracer.warn(
                        `tags [${extracted.tags.join(",")}] matched ` +
                            `nothing; check catalog 'capabilities'`,
                    );
                }
            }

            if (decision.exhausted) {
                tracer.warn(
                    `every candidate was too small for ` +
                        `~${extracted.metrics.estimatedTokens} tokens`,
                );
            }

            targetModel = decision.model;
            body.model = targetModel;

            //  Strip the /command so the model never sees it. The message
            //  may be parts, text beside images or audio, so only its text
            //  is rewritten and the rest stays.
            if (extracted.override) {
                if (extracted.promptIndex >= 0) {
                    const target = body.messages[extracted.promptIndex];

                    target.content = replaceMessageText(
                        target.content,
                        decision.prompt,
                    );
                }
            }

            systemPrefix = applySystemPrefix(body, targetModel, config);

            //  After the strip and the prefix, so the note sits on
            //  what the model receives.
            messagePrefix = await applyMessagePrefix(body, conversation, {
                config,
                log,
                receivedAt,
                tracer,
            });

            //  Last of all, so no rewrite above can leave text ahead of
            //  a clip: on a message that is audio alone, the note is a
            //  new text part in front of it.
            audioMoved = moveAudioFirst(body, tracer);

            logId = log?.record({
                requestId: tracer.id,
                receivedAt,
                client,
                requestedModel: rawModel,
                stream: body.stream ?? null,
                decision,
                intent: extracted,
                prompt: extracted.cleanPrompt,
                promptHash: await log?.hashPrompt(extracted.cleanPrompt),

                //  Written whether or not Tier 3 won. A rejected score
                //  is what the threshold gets tuned against.
                semantic: decision.semantic
                    ? {
                        confidence: decision.semantic.score,
                        model: decision.semantic.model,
                        dim: decision.semantic.dim,
                    }
                    : null,
                systemPrefix,
                clientDefaults,
                messagePrefix,
                audioMoved,
                proxyCaller,
            });

            //  Nothing in the catalog can serve a requirement. The row
            //  is closed at once so refusals stay countable, and the
            //  client gets the reason instead of a model that would
            //  fail on its input.
            if (decision.tier === "refused") {
                tracer.warn(decision.refusal);

                if (logId) {
                    log.complete(logId, {
                        outcome: "refused",
                        ttfbMs: null,
                        durationMs: Math.round(performance.now() - startedAt),
                        promptTokens: null,
                        completionTokens: null,
                    });
                }

                return c.json({
                    error: {
                        message: decision.refusal,
                        type: "invalid_request_error",
                        code: "unmet_requirement",
                    },
                }, 400);
            }
        }

        //  ---- Bypass and raw passthrough ----------------------------
        //  Not routing decisions, but they ARE traffic. Excluding them
        //  makes client mix and latency stats silently wrong.
        //
        //  Gated on the request's mode, never on logId. With no
        //  decision log, logId stays empty for a routed request too,
        //  and this block once ran a second time: the system_prefix
        //  went in twice and the trace called the request raw.
        if (requested.mode !== "route") {
            systemPrefix = applySystemPrefix(body, targetModel, config);

            messagePrefix = await applyMessagePrefix(body, conversation, {
                config,
                log,
                receivedAt,
                tracer,
            });

            //  For every mode, last, as in the routed branch. A model
            //  asked for by name needs its clip ahead of the text as
            //  much as a routed one does.
            audioMoved = moveAudioFirst(body, tracer);

            const passthroughTier = requested.mode;

            if (passthroughTier === "raw") {
                tracer.proxy(`raw ${targetModel}`);
            }

            logId = log?.record({
                requestId: tracer.id,
                receivedAt,
                client,
                requestedModel: rawModel,
                stream: body.stream ?? null,
                decision: {
                    tier: passthroughTier,
                    route: passthroughTier,
                    model: targetModel,
                    candidates: [targetModel],
                    scores: [],
                    skipped: [],
                    abstentions: [],
                    exhausted: false,
                },
                intent: unreadIntent(),
                prompt: null,
                promptHash: await log?.hashPrompt(""),
                semantic: null,
                systemPrefix,
                clientDefaults,
                messagePrefix,
                audioMoved,
                proxyCaller,
            });
        }

        requestUsageReporting(body);

        //  ---- Closing the row ---------------------------------------

        //  The memory broker's note of this request's model load. Freed
        //  at the first byte, when the backend lists the model and its
        //  size counts as loaded instead, or when the request ends.
        const loadHold = createLoadHold();

        function closeRow(outcome) {
            loadHold.release();

            if (!logId) {
                return;
            }

            log?.complete(logId, {
                outcome,
                ttfbMs,
                durationMs: Math.round(performance.now() - startedAt),
                promptTokens: usage.promptTokens,
                completionTokens: usage.completionTokens,
            });

            logId = null;
        }

        //  ---- Memory gate -------------------------------------------
        //  A model that is not loaded loads when this request reaches
        //  the backend. While a job holds a reservation, that load must
        //  fit first (docs/memory-broker.md). Bypass and raw requests
        //  are gated too: they load models just the same. With no job
        //  held, the check is one synchronous call and no await. The
        //  catch-all takes the same gate (routes/catch-all.js).
        if (broker.hasJobs()) {
            const gate = await admitLoad(broker, targetModel, {
                requestId: tracer.id,
                signal: c.req.raw.signal,
            });

            if (gate.outcome === OUTCOME_ABANDONED) {
                tracer.aborted();
                closeRow("aborted");

                return c.body(null, STATUS_CLIENT_LEFT);
            }

            //  A new decision-log outcome beside 'refused': routing
            //  found a model, but memory could not hold it. The
            //  memory_events row with this request_id says why.
            if (gate.outcome === OUTCOME_REFUSED) {
                tracer.warn(gate.reason);
                closeRow("memory_refused");

                return c.json(gate.body, STATUS_MEMORY_REFUSED);
            }

            loadHold.take(gate.hold);
        }

        //  Every forwarded load is counted, gate or no gate: until the
        //  backend lists the model, a job that arrives now would read
        //  its space as free. Synchronous, with no call to the backend,
        //  so the no-job path still never awaits.
        if (!loadHold.taken()) {
            loadHold.take(broker.trackLoad(targetModel, {
                requestId: tracer.id,
            }));
        }

        const upstreamUrl = `${config.upstream_url}/v1/chat/completions`;

        let upstreamRes;

        try {
            upstreamRes = await fetch(upstreamUrl, {
                method: "POST",
                headers: buildUpstreamHeaders(c),
                body: JSON.stringify(body),
                signal: c.req.raw.signal,
            });
        } catch (err) {
            if (err.name === "AbortError") {
                tracer.aborted();
                closeRow("aborted");

                return c.body(null, STATUS_CLIENT_LEFT);
            }

            tracer.warn(`upstream ${config.upstream_url}: ${err.message}`);
            closeRow("upstream_error");

            //  Name the URL: "fetch failed" alone does not say which
            //  backend was down, or that Saxby itself is fine.
            return c.json({
                error: {
                    message: `Saxby could not reach its upstream at ` +
                        `${config.upstream_url}: ${err.message}`,
                },
            }, 502);
        }

        if (!upstreamRes.ok) {
            closeRow("upstream_error");
        }

        const observed = observeResponse(upstreamRes.body, {
            onFirstByte: () => {
                tracer.firstByte();
                ttfbMs = Math.round(performance.now() - startedAt);
                loadHold.release();
            },

            onUsage: (reported) => {
                usage = reported;
            },

            onEnd: () => {
                tracer.done(upstreamRes.status);
                closeRow("completed");
            },

            //  The client left mid-response. Same outcome as leaving
            //  before the backend answered, with whatever timing and
            //  usage arrived first.
            onCancel: () => {
                tracer.aborted();
                closeRow("aborted");
            },
        });

        return new Response(observed, {
            status: upstreamRes.status,
            headers: buildDownstreamHeaders(upstreamRes),
        });
    });
}
