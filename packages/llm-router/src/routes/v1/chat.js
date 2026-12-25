import { USER_HEADER_PREFIX } from "@saxby/core";
import { extractIntent, replaceMessageText } from "../../pipeline/extract.js";
import { resolvePipeline } from "../../pipeline/resolve.js";
import { classifyModel } from "../../pipeline/model-name.js";
import { moveAudioFirst } from "../../pipeline/audio-first.js";
import { checkChatBody } from "../../pipeline/body-check.js";
import {
    estimateNoteTokens,
    estimatePrefixTokens,
    withAddedTokens,
} from "../../pipeline/added-weight.js";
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

//  What a row says Saxby added to a request that was never sent:
//  nothing. A request Saxby stops, at the body check, at routing or
//  at the memory gate, is never rewritten, so there is nothing to
//  record. 0 for the audio count, never NULL: NULL is a row older
//  than the column.
const NOTHING_ADDED = Object.freeze({
    systemPrefix: null,
    clientDefaults: null,
    messagePrefix: null,
    audioMoved: 0,
});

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
    const byClient = config.client_defaults;

    if (!byClient) {
        return null;
    }

    //  An own key only. The signature comes from a header, and a
    //  plain read of `byClient[signature]` answers for `constructor`
    //  and `toString` too, from Object.prototype.
    if (!Object.hasOwn(byClient, client.signature)) {
        return null;
    }

    const defaults = byClient[client.signature];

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
    //  An own key only. A bypass or raw request names its own model,
    //  and a plain read of `catalog[name]` answers for `constructor`
    //  and `toString` too, from Object.prototype.
    if (!Object.hasOwn(config.catalog, targetModel)) {
        return null;
    }

    const prefix = config.catalog[targetModel].system_prefix;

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
//  The body that goes upstream
//  ---------------------------------------------------------------------

/**
 * Makes the body what goes upstream, and returns what Saxby added to
 * it, for the row.
 *
 * Called only for a request that is going to be sent: after routing
 * has picked a model and the memory gate has let its load through. A
 * request stopped before that is never rewritten, so its row has
 * nothing to say was added, and the time note keeps no first-seen
 * time for a message no model received.
 *
 * One order for every mode. The client's defaults, the model's name,
 * the /command strip, the model's system_prefix, then the time note,
 * so the note sits on what the model receives. The audio move is
 * LAST, so no rewrite above can leave text ahead of a clip: on a
 * message that is audio alone, the note is a new text part in front
 * of it. A model asked for by name needs its clip ahead of the text
 * as much as a routed one does.
 *
 * @param {Object} body - the request body; rewritten in place
 * @param {Object} context
 * @param {Object} context.config - the running config
 * @param {Object | null} context.log - the decision log, or none
 * @param {Object} context.tracer - the request's tracer
 * @param {Object} context.client - from identifyClient
 * @param {string} context.targetModel - where the request is going
 * @param {boolean} context.rename - whether the body takes that name
 * @param {{ index: number, text: string } | null} context.strip - the
 *     message a /command was read from, and its text without it
 * @param {string[]} context.conversation - from readConversation
 * @param {string} context.receivedAt - the request's arrival, ISO
 * @returns {Promise<{ systemPrefix: string | null,
 *     clientDefaults: Object | null,
 *     messagePrefix: { gapHours: number | null } | null,
 *     audioMoved: number }>}
 */
async function rewriteForUpstream(body, context) {
    const { config, client, tracer, targetModel } = context;

    //  For every mode. A default belongs to the client, whichever
    //  way its request names a model.
    const clientDefaults = applyClientDefaults(body, client, config);

    if (clientDefaults) {
        tracer.defaults(client.signature, clientDefaults);
    }

    //  A routed or bypass request goes out under the model it was
    //  sent to. A raw one keeps the name it came with.
    if (context.rename) {
        body.model = targetModel;
    }

    //  Strip the /command so the model never sees it. The message
    //  may be parts, text beside images or audio, so only its text
    //  is rewritten and the rest stays.
    if (context.strip) {
        const target = body.messages[context.strip.index];

        target.content = replaceMessageText(
            target.content,
            context.strip.text,
        );
    }

    const systemPrefix = applySystemPrefix(body, targetModel, config);

    const messagePrefix = await applyMessagePrefix(
        body,
        context.conversation,
        {
            config,
            log: context.log,
            receivedAt: context.receivedAt,
            tracer,
        },
    );

    const audioMoved = moveAudioFirst(body, tracer);

    requestUsageReporting(body);

    return { systemPrefix, clientDefaults, messagePrefix, audioMoved };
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
 * The decision a row holds for a bypass or raw request. Not a routing
 * decision, but it IS traffic: leaving these rows out made client mix
 * and latency stats silently wrong while looking complete.
 */
function passthroughDecision(mode, targetModel) {
    return {
        tier: mode,
        route: mode,
        model: targetModel,
        candidates: [targetModel],
        scores: [],
        skipped: [],
        abstentions: [],
        exhausted: false,
        semantic: null,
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
        ...NOTHING_ADDED,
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

        let logId = null;
        let ttfbMs = null;
        let usage = { promptTokens: null, completionTokens: null };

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

        //  ---- The decision ------------------------------------------
        //  What the row will say about routing. A bypass or raw
        //  request starts with its answer; a routed one earns it below.
        let targetModel = requested.target;
        let decision = passthroughDecision(requested.mode, targetModel);
        let intent = unreadIntent();
        let prompt = null;
        let strip = null;

        //  ---- Direct hardware bypass: saxby/<model> -----------------
        if (requested.mode === "bypass") {
            tracer.proxy(`bypass ${targetModel}`);
        }

        //  ---- Raw passthrough: any other name -----------------------
        if (requested.mode === "raw") {
            tracer.proxy(`raw ${targetModel}`);
        }

        //  ---- Smart routing: model === "saxby" ----------------------
        if (requested.mode === "route") {
            //  The time note is counted before the tiers run, so the
            //  fit check weighs the request as it will be sent and
            //  not as it came. Sized, not built: no log is read and
            //  nothing is awaited (pipeline/added-weight.js).
            const extracted = withAddedTokens(
                extractIntent(body, config),
                estimateNoteTokens(body, config, receivedAt),
            );

            tracer.extract(extracted);

            //  Async now: Tier 3 makes one embedding call, but only
            //  when tiers 1 and 2 both abstained. The client goes in
            //  for `client_routes`, which may name this client's model.
            decision = await resolvePipeline(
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
            prompt = extracted.cleanPrompt;

            //  The picked model's system_prefix goes on the row's
            //  estimate now that there is a model to read it from.
            //  The fit check above weighed each candidate without it.
            intent = withAddedTokens(
                extracted,
                estimatePrefixTokens(config, targetModel),
            );

            if (extracted.override) {
                if (extracted.promptIndex >= 0) {
                    strip = {
                        index: extracted.promptIndex,
                        text: decision.prompt,
                    };
                }
            }
        }

        //  Hashed here, ahead of the memory gate, so the row of a
        //  request the gate stops is written the moment it answers. A
        //  request that was not routed read no prompt, and hashes as
        //  an empty one.
        const promptHash = await log?.hashPrompt(prompt ?? "");

        //  ---- The row -----------------------------------------------
        //  Written once, when the request's fate is known: as it goes
        //  upstream, or as Saxby stops it. `added` is what Saxby put
        //  into the body, and a request that was never sent was never
        //  rewritten, so its row says nothing was added. Through
        //  v0.9.10 the row was written before routing could refuse and
        //  before the memory gate, and carried a system_prefix, a time
        //  note and an audio count for a body that went nowhere.
        function recordRow(added) {
            logId = log?.record({
                requestId: tracer.id,
                receivedAt,
                client,
                requestedModel: rawModel,
                stream: body.stream ?? null,
                decision,
                intent,
                prompt,
                promptHash,

                //  Written whether or not Tier 3 won. A rejected score
                //  is what the threshold gets tuned against.
                semantic: decision.semantic
                    ? {
                        confidence: decision.semantic.score,
                        model: decision.semantic.model,
                        dim: decision.semantic.dim,
                    }
                    : null,
                systemPrefix: added.systemPrefix,
                clientDefaults: added.clientDefaults,
                messagePrefix: added.messagePrefix,
                audioMoved: added.audioMoved,
                proxyCaller,
            });
        }

        //  Nothing in the catalog can serve the request. The row is
        //  closed at once so refusals stay countable, and the client
        //  gets the reason instead of a model that would fail on its
        //  input. Only a routed request can be refused here.
        if (decision.tier === "refused") {
            tracer.warn(decision.refusal);
            recordRow(NOTHING_ADDED);
            closeRow("refused");

            return c.json({
                error: {
                    message: decision.refusal,
                    type: "invalid_request_error",
                    code: "unmet_requirement",
                },
            }, 400);
        }

        //  ---- Memory gate -------------------------------------------
        //  A model that is not loaded loads when this request reaches
        //  the backend. While a job holds a reservation, that load must
        //  fit first (docs/memory-broker.md). Bypass and raw requests
        //  are gated too: they load models just the same. With no job
        //  held, the check is one synchronous call and no await. The
        //  catch-all takes the same gate (routes/catch-all.js).
        //
        //  The gate needs the model's name and nothing from the body,
        //  so it is asked before the body is rewritten. A load that
        //  waits here has no row until the gate answers; its wait is
        //  in memory_events meanwhile, under the same request id.
        if (broker.hasJobs()) {
            const gate = await admitLoad(broker, targetModel, {
                requestId: tracer.id,
                signal: c.req.raw.signal,
            });

            if (gate.outcome === OUTCOME_ABANDONED) {
                tracer.aborted();
                recordRow(NOTHING_ADDED);
                closeRow("aborted");

                return c.body(null, STATUS_CLIENT_LEFT);
            }

            //  A new decision-log outcome beside 'refused': routing
            //  found a model, but memory could not hold it. The
            //  memory_events row with this request_id says why.
            if (gate.outcome === OUTCOME_REFUSED) {
                tracer.warn(gate.reason);
                recordRow(NOTHING_ADDED);
                closeRow("memory_refused");

                return c.json(gate.body, STATUS_MEMORY_REFUSED);
            }

            loadHold.take(gate.hold);
        }

        //  ---- What goes upstream ------------------------------------
        let added;

        try {
            added = await rewriteForUpstream(body, {
                config,
                log,
                tracer,
                client,
                targetModel,
                rename: requested.mode !== "raw",
                strip,
                conversation,
                receivedAt,
            });
        } catch (err) {
            //  Nothing below runs, so nothing else would free a hold
            //  the gate handed out before its TTL. The error goes on
            //  to the same 500 as before.
            loadHold.release();

            throw err;
        }

        recordRow(added);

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
