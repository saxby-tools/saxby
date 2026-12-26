import { assertEquals, assertMatch, assertStringIncludes } from "@std/assert";
import { Hono } from "@hono/hono";
import { registerChatRoutes } from "./chat.js";
import { openDecisionLog } from "../../log/db.js";
import { CHARS_PER_TOKEN_PROSE } from "../../pipeline/detect.js";
import { EXPLAINER } from "../../prefix/note.js";

//  =====================================================================
//  The memory gate in the chat route
//  =====================================================================
//  The broker's own decisions are tested in memory/broker.test.js.
//  These pin the route's side: a refusal never reaches the backend,
//  and with no job held the broker is not even asked. Bypass requests
//  keep routing out of the way; they are gated like any other.

const CONFIG = {
    upstream_url: "http://ollama.test",
    catalog: { "voxtral:32k": { name: "voxtral:32k", max_context: 32768 } },
    personas: {},
    client_names: {},
};

function fakeBroker(options = {}) {
    const calls = { gate: [], tracked: [], released: 0 };

    const broker = {
        hasJobs: () => options.hasJobs ?? false,
        gateLoad: (model, context) => {
            calls.gate.push({ model, requestId: context.requestId });

            return Promise.resolve(
                options.verdict ?? {
                    admitted: true,
                    hold: { release: () => calls.released++ },
                },
            );
        },
        trackLoad: (model, context) => {
            calls.tracked.push({ model, requestId: context.requestId });

            return { release: () => calls.released++ };
        },
    };

    return { broker, calls };
}

function stubUpstream() {
    const original = globalThis.fetch;
    const requests = [];

    globalThis.fetch = (url, init) => {
        requests.push({
            url,
            body: JSON.parse(init.body),
            headers: init.headers,
        });

        return Promise.resolve(Response.json({ choices: [] }));
    };

    return {
        requests,
        restore: () => {
            globalThis.fetch = original;
        },
    };
}

function app(broker) {
    const server = new Hono();

    server.use("*", async (c, next) => {
        c.set("config", CONFIG);
        c.set("log", null);
        c.set("semantic", null);
        c.set("broker", broker);
        await next();
    });

    registerChatRoutes(server);

    return server;
}

function chat(server) {
    return server.request("/v1/chat/completions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
            model: "saxby/voxtral:32k",
            messages: [{ role: "user", content: "hello" }],
        }),
    });
}

async function quietly(fn) {
    const log = console.log;
    const warn = console.warn;

    console.log = () => {};
    console.warn = () => {};

    try {
        return await fn();
    } finally {
        console.log = log;
        console.warn = warn;
    }
}

Deno.test("chat — with no job held, the broker is not asked", async () => {
    const upstream = stubUpstream();
    const { broker, calls } = fakeBroker({ hasJobs: false });

    try {
        const res = await quietly(() => chat(app(broker)));

        await res.body?.cancel();

        assertEquals(calls.gate, []);
        assertEquals(upstream.requests.length, 1);
    } finally {
        upstream.restore();
    }
});

Deno.test("chat — with no job held, the load is still counted", async () => {
    const upstream = stubUpstream();
    const { broker, calls } = fakeBroker({ hasJobs: false });

    try {
        const res = await quietly(() => chat(app(broker)));

        assertEquals(calls.tracked.length, 1);
        assertEquals(calls.tracked[0].model, "voxtral:32k");
        assertEquals(calls.released, 0);

        await res.text();

        assertEquals(calls.released, 1);
    } finally {
        upstream.restore();
    }
});

Deno.test("chat — a refused load never reaches the backend", async () => {
    const upstream = stubUpstream();
    const { broker, calls } = fakeBroker({
        hasJobs: true,
        verdict: {
            admitted: false,
            code: "memory_unavailable",
            reason: "'voxtral:32k' needs 10.0 GiB; 2.0 GiB free",
        },
    });

    try {
        const res = await quietly(() => chat(app(broker)));
        const body = await res.json();

        assertEquals(res.status, 503);
        assertEquals(body.error.code, "memory_unavailable");
        assertStringIncludes(body.error.message, "needs 10.0 GiB");
        assertEquals(calls.gate[0].model, "voxtral:32k");
        assertEquals(upstream.requests, []);
    } finally {
        upstream.restore();
    }
});

Deno.test("chat — an admitted load is sent and its hold freed", async () => {
    const upstream = stubUpstream();
    const { broker, calls } = fakeBroker({ hasJobs: true });

    try {
        const res = await quietly(() => chat(app(broker)));

        await res.text();

        assertEquals(res.status, 200);
        assertEquals(upstream.requests[0].body.model, "voxtral:32k");
        assertEquals(calls.tracked, []);
        assertEquals(calls.released, 1);
    } finally {
        upstream.restore();
    }
});

//  =====================================================================
//  Client defaults
//  =====================================================================
//  A client that cannot send a field itself gets it from the config.
//  These pin three things: the field reaches the backend, the client's
//  own value is never replaced, and the decision log is told.

const KEYBOARD = "LeanType/1.0";

const DEFAULTS_CONFIG = {
    ...CONFIG,
    global_default_model: "voxtral:32k",
    client_defaults: { leantype: { reasoning_effort: "none" } },
};

//  What a row says of a request nothing was added to, and what every
//  row says when it is first written.
const NOTHING_ADDED = {
    systemPrefix: null,
    clientDefaults: null,
    messagePrefix: null,
    audioMoved: 0,
};

//  A stand-in for the decision log that keeps a row the way the real
//  writer does (log/db.js): record() writes it with nothing added,
//  sent() fills in what was, and complete() closes it. `entries` are
//  the rows as they stand, `sentTo` the rows sent() was called for.
function recordingLog() {
    const entries = [];
    const completed = [];
    const sentTo = [];

    const log = {
        record: (entry) => {
            entries.push({ ...entry, ...NOTHING_ADDED });

            return `log-${entries.length}`;
        },
        sent: (logId, added) => {
            const row = entries[Number(logId.slice("log-".length)) - 1];

            Object.assign(row, added);
            sentTo.push(logId);
        },
        complete: (logId, result) => {
            completed.push({ logId, outcome: result.outcome });
        },
        hashPrompt: () => Promise.resolve("hash"),
    };

    return { log, entries, completed, sentTo };
}

function fakeLog() {
    const { log, entries } = recordingLog();

    return { log, entries };
}

function appWithDefaults(log = null) {
    const server = new Hono();
    const { broker } = fakeBroker({ hasJobs: false });

    server.use("*", async (c, next) => {
        c.set("config", DEFAULTS_CONFIG);
        c.set("log", log);
        c.set("semantic", null);
        c.set("broker", broker);
        await next();
    });

    registerChatRoutes(server);

    return server;
}

function send(server, userAgent, fields = {}) {
    return server.request("/v1/chat/completions", {
        method: "POST",
        headers: {
            "Content-Type": "application/json",
            "User-Agent": userAgent,
        },
        body: JSON.stringify({
            model: "saxby/voxtral:32k",
            messages: [{ role: "user", content: "hello" }],
            ...fields,
        }),
    });
}

async function upstreamBodyFor(userAgent, fields, log) {
    const upstream = stubUpstream();

    try {
        const res = await quietly(
            () => send(appWithDefaults(log), userAgent, fields),
        );

        await res.text();

        return upstream.requests[0].body;
    } finally {
        upstream.restore();
    }
}

Deno.test("defaults — the named client gets the field", async () => {
    const body = await upstreamBodyFor(KEYBOARD);

    assertEquals(body.reasoning_effort, "none");
});

Deno.test("defaults — a routed request gets it too", async () => {
    const body = await upstreamBodyFor(KEYBOARD, { model: "saxby" });

    assertEquals(body.model, "voxtral:32k");
    assertEquals(body.reasoning_effort, "none");
});

Deno.test("defaults — the client's own value always stands", async () => {
    for (const effort of ["low", null]) {
        const body = await upstreamBodyFor(KEYBOARD, {
            reasoning_effort: effort,
        });

        assertEquals(body.reasoning_effort, effort);
    }
});

Deno.test("defaults — any other client is left alone", async () => {
    for (const userAgent of ["curl/8.7.1", "OpenAI/JS 7.20.0"]) {
        const body = await upstreamBodyFor(userAgent);

        assertEquals("reasoning_effort" in body, false, userAgent);
    }
});

Deno.test("defaults — the decision log is told what was added", async () => {
    const { log, entries } = fakeLog();

    await upstreamBodyFor(KEYBOARD, {}, log);

    assertEquals(entries[0].clientDefaults, { reasoning_effort: "none" });
});

Deno.test("defaults — nothing added is logged as nothing", async () => {
    const cases = [
        ["curl/8.7.1", {}],
        [KEYBOARD, { reasoning_effort: "low" }],
    ];

    for (const [userAgent, fields] of cases) {
        const { log, entries } = fakeLog();

        await upstreamBodyFor(userAgent, fields, log);

        assertEquals(entries[0].clientDefaults, null, userAgent);
    }
});

//  =====================================================================
//  Client routes
//  =====================================================================
//  pipeline/resolve.test.js pins the decision. These pin the route's
//  side of it: the routed model is what the backend gets, the row
//  carries a tier and route of its own, a request that names its model
//  still wins, and a refusal answers 400 with the row closed and
//  nothing sent.

const CHECKER = "GrammarCheck/2.1";
const CHECKER_ROUTE = "client:grammarcheck";

//  Prose about code, which is what a grammar checker is handed. The
//  fence gives it TAG_CODER, so content routing picks `code-model`.
const CODE_TALK = "Is this right?\n```js\nconst total = 1;\n```";

function routesConfig(routedModel) {
    return {
        upstream_url: "http://ollama.test",
        global_default_model: "plain-model",
        catalog: {
            "plain-model": { name: "plain-model", max_context: 32768 },
            "code-model": {
                name: "code-model",
                max_context: 32768,
                capabilities: ["TAG_CODER"],
            },
            "tiny-model": { name: "tiny-model", max_context: 8 },
        },
        personas: {
            coder: { default_model: "code-model", tags: ["TAG_CODER"] },
        },
        client_names: {},
        client_routes: { grammarcheck: routedModel },
    };
}

function quietBroker() {
    return fakeBroker({ hasJobs: false }).broker;
}

function appWithRoutes(config, log, broker = quietBroker()) {
    const server = new Hono();

    server.use("*", async (c, next) => {
        c.set("config", config);
        c.set("log", log);
        c.set("semantic", null);
        c.set("broker", broker);
        await next();
    });

    registerChatRoutes(server);

    return server;
}

//  One request as `userAgent`, and everything it left behind: the
//  answer, what reached the backend, and what the log was told.
async function askAs(userAgent, config, body) {
    const upstream = stubUpstream();
    const { log, entries, completed } = recordingLog();

    try {
        const res = await quietly(() =>
            appWithRoutes(config, log).request("/v1/chat/completions", {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    "User-Agent": userAgent,
                },
                body: JSON.stringify({
                    model: "saxby",
                    messages: [{ role: "user", content: CODE_TALK }],
                    ...body,
                }),
            })
        );

        const answer = await res.json();

        return {
            status: res.status,
            answer,
            sent: upstream.requests.map((request) => request.body),
            decision: entries[0].decision,
            completed,
        };
    } finally {
        upstream.restore();
    }
}

Deno.test("routes — the named client reaches its model", async () => {
    const got = await askAs(CHECKER, routesConfig("plain-model"));

    assertEquals(got.status, 200);
    assertEquals(got.sent.length, 1);
    assertEquals(got.sent[0].model, "plain-model");

    //  A tier and route of its own: a GROUP BY apart from tiers 1 to
    //  3 and from bypass rows.
    assertEquals(got.decision.tier, "client");
    assertEquals(got.decision.route, CHECKER_ROUTE);
    assertEquals(got.decision.model, "plain-model");
});

Deno.test("routes — any other client is routed by content", async () => {
    const got = await askAs("curl/8.7.1", routesConfig("plain-model"));

    assertEquals(got.sent[0].model, "code-model");
    assertEquals(got.decision.tier, 2);
});

Deno.test("routes — a model the request names beats the route", async () => {
    const cases = [
        ["saxby/code-model", "bypass"],
        ["code-model", "raw"],
    ];

    for (const [model, tier] of cases) {
        const got = await askAs(CHECKER, routesConfig("plain-model"), {
            model,
        });

        assertEquals(got.sent[0].model, "code-model", model);
        assertEquals(got.decision.tier, tier, model);
        assertEquals(got.decision.route, tier, model);
    }
});

Deno.test("routes — a /command beats the route", async () => {
    const got = await askAs(CHECKER, routesConfig("plain-model"), {
        messages: [{ role: "user", content: "/coder is this right" }],
    });

    assertEquals(got.sent[0].model, "code-model");
    assertEquals(got.sent[0].messages[0].content, "is this right");
    assertEquals(got.decision.tier, 1);
    assertEquals(got.decision.route, "override:coder");
});

//  `tiny-model` holds 8 tokens. Routed by content, this request would
//  move on to a model that fits. Routed by client, it is refused.
Deno.test("routes — too large for the model is a 400, not a move", async () => {
    const got = await askAs(CHECKER, routesConfig("tiny-model"));

    assertEquals(got.status, 400);
    assertEquals(got.answer.error.type, "invalid_request_error");
    assertEquals(got.answer.error.code, "unmet_requirement");
    assertStringIncludes(
        got.answer.error.message,
        "client_routes.grammarcheck",
    );
    assertStringIncludes(got.answer.error.message, "'tiny-model'");
    assertStringIncludes(got.answer.error.message, "context window is 8");
    assertEquals(got.sent, []);

    //  Logged and closed at once, as every refusal is.
    assertEquals(got.decision.tier, "refused");
    assertEquals(got.decision.route, CHECKER_ROUTE);
    assertEquals(got.decision.model, null);
    assertEquals(got.completed, [{ logId: "log-1", outcome: "refused" }]);
});

//  `plain-model` claims neither requirement, so it can take neither
//  part. No other model is tried.
Deno.test("routes — an image or audio the model lacks is a 400", async () => {
    const parts = [
        [{ type: "image_url", image_url: { url: "data:x" } }, "TAG_VISION"],
        [{ type: "input_audio", input_audio: { data: "x" } }, "TAG_AUDIO"],
    ];

    for (const [part, tag] of parts) {
        const got = await askAs(CHECKER, routesConfig("plain-model"), {
            messages: [{
                role: "user",
                content: [{ type: "text", text: "what is this" }, part],
            }],
        });

        assertEquals(got.status, 400, tag);
        assertEquals(got.answer.error.code, "unmet_requirement", tag);
        assertStringIncludes(got.answer.error.message, tag);
        assertStringIncludes(
            got.answer.error.message,
            "client_routes.grammarcheck",
        );
        assertEquals(got.sent, [], tag);
        assertEquals(got.decision.tier, "refused", tag);
        assertEquals(got.decision.route, CHECKER_ROUTE, tag);
        assertEquals(got.completed.length, 1, tag);
        assertEquals(got.completed[0].outcome, "refused", tag);
    }
});

//  =====================================================================
//  The API token stops at Saxby
//  =====================================================================
//  main.js flags a request that carried Saxby's own token. The route
//  must not hand that secret to the backend. Any other Authorization
//  value still passes, as it always has.

function appWithToken(sentApiToken) {
    const server = new Hono();
    const { broker } = fakeBroker({ hasJobs: false });

    server.use("*", async (c, next) => {
        c.set("config", CONFIG);
        c.set("log", null);
        c.set("semantic", null);
        c.set("broker", broker);

        if (sentApiToken) {
            c.set("sentApiToken", true);
        }

        await next();
    });

    registerChatRoutes(server);

    return server;
}

async function upstreamHeadersFor(sentApiToken) {
    const upstream = stubUpstream();

    try {
        const res = await quietly(() =>
            appWithToken(sentApiToken).request("/v1/chat/completions", {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    "Authorization": "Bearer the-secret",
                },
                body: JSON.stringify({
                    model: "saxby/voxtral:32k",
                    messages: [{ role: "user", content: "hello" }],
                }),
            })
        );

        await res.text();

        return upstream.requests[0].headers;
    } finally {
        upstream.restore();
    }
}

Deno.test("token — Saxby's own token stops at Saxby", async () => {
    const headers = await upstreamHeadersFor(true);

    assertEquals("Authorization" in headers, false);
    assertEquals(headers["Content-Type"], "application/json");
});

Deno.test("token — any other Authorization is passed on", async () => {
    const headers = await upstreamHeadersFor(false);

    assertEquals(headers.Authorization, "Bearer the-secret");
});

//  =====================================================================
//  Open WebUI's user headers
//  =====================================================================
//  The route sends the backend Content-Type and Authorization and
//  nothing else of the client's, so Open WebUI's X-OpenWebUI-User-*
//  headers stop here. forward_user_headers passes them on as sent,
//  the catch-all reads the same switch (issue #22), and a header that
//  only shares the vendor prefix is never copied.

const USER_HEADERS = {
    "X-OpenWebUI-User-Name": "Someone",
    "X-OpenWebUI-User-Id": "00000000-0000-0000-0000-000000000000",
    "X-OpenWebUI-User-Email": "someone@example.com",
    "X-OpenWebUI-User-Role": "admin",
    "X-OpenWebUI-User-Jwt": "a.b.c",
};

const OTHER_HEADER = "X-OpenWebUI-Other";

function appWithConfig(config) {
    const server = new Hono();
    const { broker } = fakeBroker({ hasJobs: false });

    server.use("*", async (c, next) => {
        c.set("config", config);
        c.set("log", null);
        c.set("semantic", null);
        c.set("broker", broker);
        await next();
    });

    registerChatRoutes(server);

    return server;
}

async function upstreamHeadersWith(config) {
    const upstream = stubUpstream();

    try {
        const res = await quietly(() =>
            appWithConfig(config).request("/v1/chat/completions", {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    ...USER_HEADERS,
                    [OTHER_HEADER]: "kept",
                },
                body: JSON.stringify({
                    model: "saxby/voxtral:32k",
                    messages: [{ role: "user", content: "hello" }],
                }),
            })
        );

        await res.text();

        return upstream.requests[0].headers;
    } finally {
        upstream.restore();
    }
}

Deno.test("chat — user headers stop at Saxby by default", async () => {
    const headers = await upstreamHeadersWith(CONFIG);

    assertEquals(Object.keys(headers), ["Content-Type"]);
});

Deno.test("chat — the switch passes them on as sent", async () => {
    const headers = await upstreamHeadersWith({
        ...CONFIG,
        forward_user_headers: true,
    });

    for (const [name, value] of Object.entries(USER_HEADERS)) {
        assertEquals(headers[name.toLowerCase()], value, name);
    }

    assertEquals(headers["Content-Type"], "application/json");
    assertEquals(OTHER_HEADER.toLowerCase() in headers, false);
    assertEquals(Object.keys(headers).length, 6);
});

//  =====================================================================
//  Who called through a proxy
//  =====================================================================
//  main.js sets proxyCaller from the guard's judgement, and only for a
//  request that came through a trusted proxy. The route hands it to
//  the log as is, in both branches, and reads nothing from the headers
//  itself: a request carrying Serve's headers with nothing set is
//  logged as nobody's.

const PROXY_CALLER = {
    kind: "tailscale-serve",
    user: "someone@example.com",
    addr: "100.64.0.7",
};

const SERVE_HEADERS = {
    "X-Forwarded-For": "100.64.0.7",
    "Tailscale-User-Login": "someone@example.com",
    "Tailscale-User-Name": "Someone",
};

function appWithCaller(log, proxyCaller) {
    const server = new Hono();
    const { broker } = fakeBroker({ hasJobs: false });

    server.use("*", async (c, next) => {
        c.set("config", DEFAULTS_CONFIG);
        c.set("log", log);
        c.set("semantic", null);
        c.set("broker", broker);

        if (proxyCaller) {
            c.set("proxyCaller", proxyCaller);
        }

        await next();
    });

    registerChatRoutes(server);

    return server;
}

async function loggedCallerFor(proxyCaller, model, headers = {}) {
    const upstream = stubUpstream();
    const { log, entries } = fakeLog();

    try {
        const res = await quietly(() =>
            appWithCaller(log, proxyCaller).request("/v1/chat/completions", {
                method: "POST",
                headers: { "Content-Type": "application/json", ...headers },
                body: JSON.stringify({
                    model,
                    messages: [{ role: "user", content: "hello" }],
                }),
            })
        );

        await res.text();

        return entries[0].proxyCaller;
    } finally {
        upstream.restore();
    }
}

Deno.test("caller — the guard's judgement reaches the log", async () => {
    for (const model of ["saxby", "saxby/voxtral:32k"]) {
        assertEquals(
            await loggedCallerFor(PROXY_CALLER, model, SERVE_HEADERS),
            PROXY_CALLER,
            model,
        );
    }
});

Deno.test("caller — nothing from the guard is nobody", async () => {
    for (const model of ["saxby", "saxby/voxtral:32k"]) {
        assertEquals(await loggedCallerFor(null, model), null, model);
        assertEquals(
            await loggedCallerFor(null, model, SERVE_HEADERS),
            null,
            model,
        );
    }
});

//  =====================================================================
//  The /command strip keeps the rest of the message
//  =====================================================================
//  A message can be parts: text beside an image or audio. Through
//  v0.9.8 the strip replaced the whole array with the clean text, so
//  a `/coder` prompt with a screenshot reached the model blind.

const PERSONA_CONFIG = {
    ...CONFIG,
    global_default_model: "voxtral:32k",
    personas: {
        coder: { default_model: "voxtral:32k", tags: ["TAG_CODER"] },
    },
};

function appWithPersona() {
    const server = new Hono();
    const { broker } = fakeBroker({ hasJobs: false });

    server.use("*", async (c, next) => {
        c.set("config", PERSONA_CONFIG);
        c.set("log", null);
        c.set("semantic", null);
        c.set("broker", broker);
        await next();
    });

    registerChatRoutes(server);

    return server;
}

Deno.test("strip — a /command message keeps its image part", async () => {
    const upstream = stubUpstream();
    const image = { type: "image_url", image_url: { url: "data:x" } };

    try {
        const res = await quietly(() =>
            appWithPersona().request("/v1/chat/completions", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    model: "saxby",
                    messages: [{
                        role: "user",
                        content: [
                            { type: "text", text: "/coder what is this" },
                            image,
                        ],
                    }],
                }),
            })
        );

        await res.text();

        const sent = upstream.requests[0].body;

        assertEquals(sent.model, "voxtral:32k");
        assertEquals(sent.messages[0].content, [
            { type: "text", text: "what is this" },
            image,
        ]);
    } finally {
        upstream.restore();
    }
});

//  =====================================================================
//  The time note
//  =====================================================================
//  prefix/apply.test.js pins the note itself against a real log. These
//  pin where the route puts it: on what goes upstream, in both the
//  routed and the bypass branch, after the strip and the system
//  prefix, and only when the config says so. With no log here, every
//  note is the arrival time, so the shape is matched and not the
//  minutes.

const NOTE_UTC = /^\[It is .+ \(UTC\)\.\] /;

function noteConfig(overrides = {}) {
    return {
        ...PERSONA_CONFIG,
        message_prefix: { enabled: true, timezone: "UTC", gap_sentence: true },
        ...overrides,
    };
}

function appWithNotes(config, log = null) {
    const server = new Hono();
    const { broker } = fakeBroker({ hasJobs: false });

    server.use("*", async (c, next) => {
        c.set("config", config);
        c.set("log", log);
        c.set("semantic", null);
        c.set("broker", broker);
        await next();
    });

    registerChatRoutes(server);

    return server;
}

async function sentWithNotes(config, body, log = null) {
    const upstream = stubUpstream();

    try {
        const res = await quietly(() =>
            appWithNotes(config, log).request("/v1/chat/completions", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify(body),
            })
        );

        await res.text();

        return upstream.requests[0].body;
    } finally {
        upstream.restore();
    }
}

Deno.test("note — a routed request stamps every user message", async () => {
    const sent = await sentWithNotes(noteConfig(), {
        model: "saxby",
        messages: [
            { role: "user", content: "hello" },
            { role: "assistant", content: "hi" },
            { role: "user", content: "how are you" },
        ],
    });

    assertEquals(sent.messages.length, 4);
    assertEquals(sent.messages[0].role, "system");
    assertStringIncludes(sent.messages[0].content, "Never write these");
    assertMatch(sent.messages[1].content, NOTE_UTC);
    assertEquals(sent.messages[1].content.endsWith("] hello"), true);
    assertEquals(sent.messages[2], { role: "assistant", content: "hi" });
    assertEquals(sent.messages[3].content.endsWith("] how are you"), true);
});

Deno.test("note — a bypass request is stamped the same way", async () => {
    const sent = await sentWithNotes(noteConfig(), {
        model: "saxby/voxtral:32k",
        messages: [{ role: "user", content: "hello" }],
    });

    assertEquals(sent.model, "voxtral:32k");
    assertEquals(sent.messages[0].role, "system");
    assertMatch(sent.messages[1].content, NOTE_UTC);
    assertEquals(sent.messages[1].content.endsWith("] hello"), true);
});

Deno.test("note — the strip runs first; parts keep their image", async () => {
    const image = { type: "image_url", image_url: { url: "data:x" } };

    const sent = await sentWithNotes(noteConfig(), {
        model: "saxby",
        messages: [{
            role: "user",
            content: [{ type: "text", text: "/coder what is this" }, image],
        }],
    });

    const [text, kept] = sent.messages[1].content;

    assertMatch(text.text, NOTE_UTC);
    assertEquals(text.text.endsWith("] what is this"), true);
    assertEquals(kept, image);
});

Deno.test("note — off, the request goes as it came", async () => {
    const off = noteConfig({
        message_prefix: { enabled: false, timezone: "UTC", gap_sentence: true },
    });

    for (const model of ["saxby", "saxby/voxtral:32k"]) {
        const sent = await sentWithNotes(off, {
            model,
            messages: [{ role: "user", content: "hello" }],
        });

        assertEquals(
            sent.messages,
            [{ role: "user", content: "hello" }],
            model,
        );
    }
});

Deno.test("note — the explainer follows a system_prefix", async () => {
    const config = noteConfig({
        catalog: {
            "voxtral:32k": {
                name: "voxtral:32k",
                max_context: 32768,
                system_prefix: "Be brief.",
            },
        },
    });

    const sent = await sentWithNotes(config, {
        model: "saxby/voxtral:32k",
        messages: [{ role: "user", content: "hello" }],
    });

    assertEquals(sent.messages.length, 2);
    assertEquals(sent.messages[0].role, "system");
    assertEquals(
        sent.messages[0].content.startsWith("Be brief.\n\n"),
        true,
        sent.messages[0].content,
    );
    assertStringIncludes(sent.messages[0].content, "Never write these");
});

Deno.test("note — the decision log is told the note was on", async () => {
    const { log, entries } = fakeLog();

    await sentWithNotes(noteConfig(), {
        model: "saxby",
        messages: [{ role: "user", content: "hello" }],
    }, log);

    assertEquals(entries[0].messagePrefix, { gapHours: null });
});

//  =====================================================================
//  Audio first
//  =====================================================================
//  pipeline/audio-first.test.js pins the move itself. These pin the
//  route's side, as the backend receives it: every mode sends a clip
//  ahead of its text, a message with nothing to move goes as it came,
//  no other rewrite can put text back in front, and the decision log
//  is told how many messages changed.
//
//  A routed request with audio needs a model that claims TAG_AUDIO,
//  or it is refused before anything is sent. The fixture model claims
//  both requirements so an image can be routed too.

const AUDIO_CONFIG = {
    ...PERSONA_CONFIG,
    catalog: {
        "voxtral:32k": {
            name: "voxtral:32k",
            max_context: 32768,
            capabilities: ["TAG_AUDIO", "TAG_VISION"],
        },
    },
};

//  Routed, bypass and raw: the three ways a request names a model.
const EVERY_MODE = ["saxby", "saxby/voxtral:32k", "voxtral:32k"];

const CLIP_A = {
    type: "input_audio",
    input_audio: { data: "a", format: "wav" },
};

const CLIP_B = {
    type: "input_audio",
    input_audio: { data: "b", format: "wav" },
};

const PICTURE = { type: "image_url", image_url: { url: "data:x" } };

//  The note on a message with no text of its own: nothing follows it.
const NOTE_ALONE_UTC = /^\[It is .+ \(UTC\)\.\]$/;

function words(text) {
    return { type: "text", text };
}

Deno.test("audio — text then audio goes upstream audio first", async () => {
    for (const model of EVERY_MODE) {
        const sent = await sentWithNotes(AUDIO_CONFIG, {
            model,
            messages: [{
                role: "user",
                content: [words("transcribe this"), CLIP_A],
            }],
        });

        assertEquals(sent.model, "voxtral:32k", model);
        assertEquals(
            sent.messages,
            [{ role: "user", content: [CLIP_A, words("transcribe this")] }],
            model,
        );
    }
});

Deno.test("audio — nothing to move goes upstream as it came", async () => {
    const cases = {
        "audio already first": [CLIP_A, words("transcribe this")],
        "a string": "hello",
        "an image alone": [PICTURE],
        "text and an image": [words("what is this"), PICTURE],
    };

    for (const [name, content] of Object.entries(cases)) {
        for (const model of EVERY_MODE) {
            const messages = [{ role: "user", content }];
            const sent = await sentWithNotes(AUDIO_CONFIG, { model, messages });

            assertEquals(sent.messages, messages, `${name}, ${model}`);
        }
    }
});

Deno.test("audio — clips keep their order, an image its place", async () => {
    const sent = await sentWithNotes(AUDIO_CONFIG, {
        model: "saxby",
        messages: [{
            role: "user",
            content: [
                words("first"),
                PICTURE,
                CLIP_A,
                words("second"),
                CLIP_B,
            ],
        }],
    });

    assertEquals(sent.messages[0].content, [
        CLIP_A,
        CLIP_B,
        words("first"),
        PICTURE,
        words("second"),
    ]);
});

//  The client keeps its own copy and sends the first turn back text
//  first. It has to reach the backend as it did a turn ago, or the
//  backend's cached prefix stops matching at that message and the
//  clip, and all that follows it, is read again on every turn.
Deno.test("audio — an earlier turn goes upstream as before", async () => {
    const opening = {
        role: "user",
        content: [words("transcribe this"), CLIP_A],
    };

    const firstTurn = await sentWithNotes(AUDIO_CONFIG, {
        model: "saxby",
        messages: [opening],
    });

    const secondTurn = await sentWithNotes(AUDIO_CONFIG, {
        model: "saxby",
        messages: [
            opening,
            { role: "assistant", content: "the quick brown fox" },
            { role: "user", content: [words("and this"), CLIP_B] },
        ],
    });

    assertEquals(secondTurn.messages[0], firstTurn.messages[0]);
    assertEquals(secondTurn.messages[2].content, [CLIP_B, words("and this")]);
});

Deno.test("audio — a /command is stripped and the clip leads", async () => {
    const sent = await sentWithNotes(AUDIO_CONFIG, {
        model: "saxby",
        messages: [{
            role: "user",
            content: [words("/coder transcribe this"), CLIP_A],
        }],
    });

    assertEquals(sent.messages[0].content, [
        CLIP_A,
        words("transcribe this"),
    ]);
});

//  The note goes on before the move. On a message that is audio alone
//  it is a new text part at the front, so text would lead the clip.
//  What was measured failing was a request's own text ahead of its
//  clip. A note ahead of a clip was never measured, and neither was
//  what goes out here for such a message, the clip and then a part
//  holding only the note. The move comes after the note so that one
//  rule holds for every message: the clip leads.
Deno.test("audio — the time note stays behind the clip", async () => {
    for (const model of EVERY_MODE) {
        const sent = await sentWithNotes(noteConfig(AUDIO_CONFIG), {
            model,
            messages: [
                { role: "user", content: [words("transcribe this"), CLIP_A] },
                { role: "assistant", content: "the quick brown fox" },
                { role: "user", content: [CLIP_B] },
            ],
        });

        const [, opening, , spoken] = sent.messages;

        assertEquals(opening.content.length, 2, model);
        assertEquals(opening.content[0], CLIP_A, model);
        assertMatch(opening.content[1].text, NOTE_UTC);
        assertEquals(
            opening.content[1].text.endsWith("] transcribe this"),
            true,
            model,
        );

        assertEquals(spoken.content.length, 2, model);
        assertEquals(spoken.content[0], CLIP_B, model);
        assertMatch(spoken.content[1].text, NOTE_ALONE_UTC);
    }
});

Deno.test("audio — the decision log is told how many moved", async () => {
    for (const model of EVERY_MODE) {
        const { log, entries } = fakeLog();

        await sentWithNotes(AUDIO_CONFIG, {
            model,
            messages: [
                { role: "user", content: [words("transcribe this"), CLIP_A] },
                { role: "assistant", content: "the quick brown fox" },
                { role: "user", content: [words("and this"), CLIP_B] },
            ],
        }, log);

        assertEquals(entries[0].audioMoved, 2, model);
    }
});

//  docs/routing.md says so: with the note on, a message that is audio
//  alone has the note's text put in front of it, and moving the clip
//  ahead of that counts like any other move.
Deno.test("audio — a clip moved ahead of its note is counted", async () => {
    for (const model of EVERY_MODE) {
        const { log, entries } = fakeLog();

        await sentWithNotes(noteConfig(AUDIO_CONFIG), {
            model,
            messages: [{ role: "user", content: [CLIP_A] }],
        }, log);

        assertEquals(entries[0].audioMoved, 1, model);
    }
});

Deno.test("audio — nothing moved is logged as none", async () => {
    const cases = {
        "audio already first": [CLIP_A, words("transcribe this")],
        "a string": "hello",
        "an image alone": [PICTURE],
    };

    for (const [name, content] of Object.entries(cases)) {
        for (const model of EVERY_MODE) {
            const { log, entries } = fakeLog();

            await sentWithNotes(AUDIO_CONFIG, {
                model,
                messages: [{ role: "user", content }],
            }, log);

            assertEquals(entries[0].audioMoved, 0, `${name}, ${model}`);
        }
    }
});

//  =====================================================================
//  A request that is never sent
//  =====================================================================
//  A request Saxby stops, at routing or at the memory gate, is never
//  rewritten: nothing is added to a body that goes nowhere, so its row
//  says nothing was added. Through v0.9.10 the body was rewritten and
//  the row written before either could stop it, and a refused row
//  carried an audio count, a time note and a system_prefix.
//
//  The fixture turns on everything Saxby can add, and the request is
//  one every rewrite would touch: its client has a default, its model
//  a system_prefix, the time note is on, and its clip is behind its
//  text.

const EVERYTHING_ADDED = {
    systemPrefix: "Be brief.",
    clientDefaults: { reasoning_effort: "none" },
    messagePrefix: { gapHours: null },
    audioMoved: 1,
};

const TEXT_THEN_CLIP = [{
    role: "user",
    content: [words("transcribe this"), CLIP_A],
}];

function everyAdditionConfig(capabilities) {
    return {
        ...PERSONA_CONFIG,
        catalog: {
            "voxtral:32k": {
                name: "voxtral:32k",
                max_context: 32768,
                capabilities,
                system_prefix: "Be brief.",
            },
        },
        client_defaults: { curl: { reasoning_effort: "none" } },
        message_prefix: { enabled: true, timezone: "UTC", gap_sentence: true },
    };
}

const CAN_HEAR = everyAdditionConfig(["TAG_AUDIO"]);

//  No model in this catalog claims TAG_AUDIO, so routing refuses.
const CANNOT_HEAR = everyAdditionConfig([]);

function added(entry) {
    return {
        systemPrefix: entry.systemPrefix,
        clientDefaults: entry.clientDefaults,
        messagePrefix: entry.messagePrefix,
        audioMoved: entry.audioMoved,
    };
}

//  A log that also keeps the time note's memory, so a test can see
//  whether a first-seen time was written.
function rememberingLog() {
    const { log, entries, completed, sentTo } = recordingLog();
    const remembered = [];

    log.findFirstSeen = () => new Map();
    log.rememberFirstSeen = (_key, hashes) => remembered.push(...hashes);

    return { log, entries, completed, sentTo, remembered };
}

async function askWithGate(config, verdict, model) {
    const upstream = stubUpstream();
    const { log, entries, completed, sentTo, remembered } = rememberingLog();

    const { broker, calls } = fakeBroker(verdict);

    try {
        const res = await quietly(() =>
            appWithRoutes(config, log, broker)
                .request("/v1/chat/completions", {
                    method: "POST",
                    headers: {
                        "Content-Type": "application/json",
                        "User-Agent": "curl/8.7.1",
                    },
                    body: JSON.stringify({ model, messages: TEXT_THEN_CLIP }),
                })
        );

        await res.text();

        return {
            status: res.status,
            sent: upstream.requests.map((request) => request.body),
            entries,
            completed,
            sentTo,
            remembered,
            calls,
        };
    } finally {
        upstream.restore();
    }
}

function assertNeverRewritten(got, outcome, label) {
    assertEquals(got.sent, [], label);
    assertEquals(got.entries.length, 1, label);
    assertEquals(added(got.entries[0]), NOTHING_ADDED, label);
    assertEquals(got.sentTo, [], label);
    assertEquals(got.completed, [{ logId: "log-1", outcome }], label);

    //  Not only the row: the work was not done. No first-seen time is
    //  kept for a message no model received.
    assertEquals(got.remembered, [], label);
}

Deno.test("unsent — a request that is sent records all it added", async () => {
    for (const model of EVERY_MODE) {
        for (const hasJobs of [false, true]) {
            const got = await askWithGate(CAN_HEAR, { hasJobs }, model);
            const label = `${model}, job held: ${hasJobs}`;

            assertEquals(got.status, 200, label);
            assertEquals(got.sent.length, 1, label);
            assertEquals(got.entries.length, 1, label);
            assertEquals(added(got.entries[0]), EVERYTHING_ADDED, label);
            assertEquals(got.sentTo, ["log-1"], label);
            assertEquals(got.remembered.length, 1, label);
        }
    }
});

Deno.test("unsent — a request routing refuses adds nothing", async () => {
    const got = await askWithGate(CANNOT_HEAR, { hasJobs: false }, "saxby");

    assertEquals(got.status, 400);
    assertEquals(got.entries[0].decision.tier, "refused");
    assertNeverRewritten(got, "refused", "routing");

    //  The gate is never reached, so the broker hears of no load.
    assertEquals(got.calls.gate, []);
    assertEquals(got.calls.tracked, []);
});

Deno.test("unsent — a request memory refuses adds nothing", async () => {
    const verdict = {
        hasJobs: true,
        verdict: {
            admitted: false,
            code: "memory_unavailable",
            reason: "'voxtral:32k' needs 10.0 GiB; 2.0 GiB free",
        },
    };

    for (const model of EVERY_MODE) {
        const got = await askWithGate(CAN_HEAR, verdict, model);

        assertEquals(got.status, 503, model);
        assertEquals(got.calls.gate.length, 1, model);
        assertNeverRewritten(got, "memory_refused", model);

        //  The routing half of the row is whole: memory stopped the
        //  request, not routing.
        assertEquals(got.entries[0].decision.model, "voxtral:32k", model);
    }
});

Deno.test("unsent — a client that left at the gate adds nothing", async () => {
    const verdict = {
        hasJobs: true,
        verdict: { admitted: false, code: "abandoned" },
    };

    for (const model of EVERY_MODE) {
        const got = await askWithGate(CAN_HEAR, verdict, model);

        assertEquals(got.status, 499, model);
        assertNeverRewritten(got, "aborted", model);
    }
});

//  The row and the memory_events rows of one request are joined on
//  its request id, so the row written after the gate must carry the
//  id the gate was asked under.
Deno.test("unsent — the row keeps the id the gate was asked with", async () => {
    const refused = {
        hasJobs: true,
        verdict: { admitted: false, code: "memory_unavailable", reason: "x" },
    };

    for (const verdict of [{ hasJobs: true }, refused]) {
        const got = await askWithGate(CAN_HEAR, verdict, "saxby");

        assertEquals(got.calls.gate.length, 1);
        assertEquals(got.entries[0].requestId, got.calls.gate[0].requestId);
    }
});

//  A load can wait at the gate for minutes. The row is written at
//  the decision, before the wait, so a request that is still waiting
//  when saxbyd stops has left one. It says nothing was added, which
//  is true: the body is not rewritten until the gate lets it through.
//
//  The gate here answers only when the test tells it to.
function heldGate() {
    let reach;
    let answer;

    const reached = new Promise((resolve) => {
        reach = resolve;
    });

    const verdict = new Promise((resolve) => {
        answer = resolve;
    });

    const broker = {
        hasJobs: () => true,
        gateLoad: () => {
            reach();

            return verdict;
        },
        trackLoad: () => ({ release: () => {} }),
    };

    return { broker, reached, answer };
}

Deno.test("unsent — a request waiting at the gate has its row", async () => {
    const refusal = {
        admitted: false,
        code: "memory_unavailable",
        reason: "'voxtral:32k' needs 10.0 GiB; 2.0 GiB free",
    };

    const admission = { admitted: true, hold: { release: () => {} } };

    const cases = [
        [refusal, 503, "memory_refused", NOTHING_ADDED, []],
        [admission, 200, "completed", EVERYTHING_ADDED, ["log-1"]],
    ];

    for (const [verdict, status, outcome, row, told] of cases) {
        const upstream = stubUpstream();
        const { log, entries, completed, sentTo, remembered } =
            rememberingLog();

        const { broker, reached, answer } = heldGate();

        try {
            const pending = quietly(() =>
                appWithRoutes(CAN_HEAR, log, broker)
                    .request("/v1/chat/completions", {
                        method: "POST",
                        headers: {
                            "Content-Type": "application/json",
                            "User-Agent": "curl/8.7.1",
                        },
                        body: JSON.stringify({
                            model: "saxby",
                            messages: TEXT_THEN_CLIP,
                        }),
                    })
            );

            await reached;

            //  Waiting: one open row, nothing added, nothing rewritten.
            assertEquals(entries.length, 1, outcome);
            assertEquals(entries[0].decision.model, "voxtral:32k", outcome);
            assertEquals(added(entries[0]), NOTHING_ADDED, outcome);
            assertEquals(completed, [], outcome);
            assertEquals(sentTo, [], outcome);
            assertEquals(remembered, [], outcome);
            assertEquals(upstream.requests, [], outcome);

            answer(verdict);

            const res = await pending;

            await res.text();

            //  The same row, closed, and told what was added only if
            //  the request went upstream.
            assertEquals(res.status, status, outcome);
            assertEquals(entries.length, 1, outcome);
            assertEquals(added(entries[0]), row, outcome);
            assertEquals(sentTo, told, outcome);
            assertEquals(completed, [{ logId: "log-1", outcome }], outcome);
        } finally {
            upstream.restore();
        }
    }
});

//  Every test above reads a stand-in for the log. This one sends the
//  same three requests through the real writer (log/db.js), in
//  memory, and reads the table: the route's three writes and the
//  writer's three statements have to mean the same row.
const SELECT_ADDED = "SELECT outcome AS o, system_prefix AS s, " +
    "client_defaults AS d, message_prefix AS p, " +
    "message_prefix_gap_hours AS g, audio_moved AS m " +
    "FROM decision_log ORDER BY id";

Deno.test({
    name: "unsent — the real log holds what was added, and only then",
    sanitizeResources: false,
    fn: async () => {
        const log = await openDecisionLog(":memory:", { log_prompts: false });
        const upstream = stubUpstream();

        const refusing = fakeBroker({
            hasJobs: true,
            verdict: {
                admitted: false,
                code: "memory_unavailable",
                reason: "'voxtral:32k' needs 10.0 GiB; 2.0 GiB free",
            },
        }).broker;

        const cases = [
            [CAN_HEAR, quietBroker()],
            [CANNOT_HEAR, quietBroker()],
            [CAN_HEAR, refusing],
        ];

        try {
            for (const [config, broker] of cases) {
                const res = await quietly(() =>
                    appWithRoutes(config, log, broker)
                        .request("/v1/chat/completions", {
                            method: "POST",
                            headers: {
                                "Content-Type": "application/json",
                                "User-Agent": "curl/8.7.1",
                            },
                            body: JSON.stringify({
                                model: "saxby",
                                messages: TEXT_THEN_CLIP,
                            }),
                        })
                );

                await res.text();
            }

            log.flush();

            const nothing = { s: null, d: null, p: 0, g: null, m: 0 };

            assertEquals(log.db.prepare(SELECT_ADDED).all(), [
                {
                    o: "completed",
                    s: "Be brief.",
                    d: '{"reasoning_effort":"none"}',
                    p: 1,
                    g: null,
                    m: 1,
                },
                { o: "refused", ...nothing },
                { o: "memory_refused", ...nothing },
            ]);

            assertEquals(log.stats().dropped, 0);
        } finally {
            upstream.restore();
            log.close();
        }
    },
});

//  =====================================================================
//  The job check and the load note share one turn
//  =====================================================================
//  With no job held, the route asks `broker.hasJobs()` and then notes
//  the load with `broker.trackLoad()`. Nothing may be awaited between
//  the two. A job is then either held before the check, and the
//  request is gated, or judged after the load is noted, and counts
//  it. With an await between them, a job admitted in that turn sees
//  no load, and the request, already past the check, is never gated:
//  a 28 GiB job and a 10 GiB model both let into 32 GiB.
//
//  The broker here queues a microtask when it is asked. Anything
//  awaited before the load is noted lets that microtask run first.

function turnBroker() {
    const seen = { asked: 0, notedInTheSameTurn: [] };

    let sameTurn = false;

    const broker = {
        hasJobs: () => {
            seen.asked++;
            sameTurn = true;

            queueMicrotask(() => {
                sameTurn = false;
            });

            return false;
        },
        trackLoad: () => {
            seen.notedInTheSameTurn.push(sameTurn);

            return { release: () => {} };
        },
    };

    return { broker, seen };
}

Deno.test("turn — the load is noted in the job check's own turn", async () => {
    //  Everything Saxby can add is on, and the log is there to be
    //  hashed against, so every await the rewrite can make is made.
    for (const model of EVERY_MODE) {
        const upstream = stubUpstream();
        const { log, sentTo } = rememberingLog();
        const { broker, seen } = turnBroker();

        try {
            const res = await quietly(() =>
                appWithRoutes(CAN_HEAR, log, broker)
                    .request("/v1/chat/completions", {
                        method: "POST",
                        headers: {
                            "Content-Type": "application/json",
                            "User-Agent": "curl/8.7.1",
                        },
                        body: JSON.stringify({
                            model,
                            messages: TEXT_THEN_CLIP,
                        }),
                    })
            );

            await res.text();

            assertEquals(res.status, 200, model);
            assertEquals(seen.asked, 1, model);
            assertEquals(seen.notedInTheSameTurn, [true], model);

            //  The request was rewritten all the same, after the note.
            assertEquals(sentTo, ["log-1"], model);
            assertEquals(upstream.requests.length, 1, model);
        } finally {
            upstream.restore();
        }
    }
});

//  The test above is only as good as its broker. This holds it to
//  what it claims: one awaited nothing between the two calls, and it
//  says so.
Deno.test("turn — the turn broker sees an await between the two", async () => {
    const { broker, seen } = turnBroker();

    broker.hasJobs();
    broker.trackLoad();

    broker.hasJobs();
    await null;
    broker.trackLoad();

    assertEquals(seen.notedInTheSameTurn, [true, false]);
});

//  =====================================================================
//  The estimate covers what Saxby adds
//  =====================================================================
//  pipeline/added-weight.test.js pins the sizes. These pin where the
//  route puts them: the time note in the size the fit check weighs,
//  and the note and the picked model's system_prefix in the size the
//  row holds. Through v0.9.10 both were added after the estimate, so
//  the check passed a request that was about to grow, and est_tokens
//  ran under on every such row.
//
//  "hello" is 5 characters, 2 tokens. With no log every note is the
//  arrival time, so its text is read back from what went upstream.

const HELLO = [{ role: "user", content: "hello" }];
const HELLO_TOKENS = 2;

const NOTE_TEXT = /^\[It is .+? \(UTC\)\.\]/;

const NOTE_ON = { enabled: true, timezone: "UTC", gap_sentence: true };

function tokensFor(chars) {
    return Math.ceil(chars / CHARS_PER_TOKEN_PROSE);
}

//  Two models, and a default too small for a request once the note
//  is on it: 2 tokens fit in 60, and about 100 more do not.
//
//  The large model is a persona's default, which is what lets routing
//  fall back to it: a model no tier could pick is not a last resort.
function weightConfig(overrides = {}) {
    return {
        upstream_url: "http://ollama.test",
        global_default_model: "small-model",
        catalog: {
            "small-model": { name: "small-model", max_context: 60 },
            "large-model": { name: "large-model", max_context: 32768 },
        },
        personas: {
            general: { default_model: "large-model", tags: [] },
        },
        client_names: {},
        ...overrides,
    };
}

async function askForWeight(config, body, userAgent = "curl/8.7.1") {
    const upstream = stubUpstream();
    const { log, entries } = recordingLog();

    try {
        const res = await quietly(() =>
            appWithRoutes(config, log).request("/v1/chat/completions", {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    "User-Agent": userAgent,
                },
                body: JSON.stringify({ model: "saxby", ...body }),
            })
        );

        const answer = await res.json();

        return {
            status: res.status,
            answer,
            sent: upstream.requests.map((request) => request.body),
            entry: entries[0],
        };
    } finally {
        upstream.restore();
    }
}

Deno.test("weight — nothing added leaves the estimate alone", async () => {
    const got = await askForWeight(weightConfig(), { messages: HELLO });

    assertEquals(got.sent[0].model, "small-model");
    assertEquals(got.sent[0].messages, HELLO);
    assertEquals(got.entry.intent.metrics.estimatedTokens, HELLO_TOKENS);
});

Deno.test("weight — the row's estimate holds the time note", async () => {
    const large = { global_default_model: "large-model" };

    const body = {
        messages: [
            { role: "user", content: "hello" },
            { role: "assistant", content: "hi" },
            { role: "user", content: "hello" },
        ],
    };

    const off = await askForWeight(weightConfig(large), body);

    const on = await askForWeight(
        weightConfig({ ...large, message_prefix: NOTE_ON }),
        body,
    );

    //  The explainer, then each user message with its note in front.
    const [explainer, first, , second] = on.sent[0].messages;
    const note = first.content.match(NOTE_TEXT)[0];

    assertEquals(explainer.content, EXPLAINER);
    assertEquals(second.content.match(NOTE_TEXT)[0], note);

    //  Two notes and the explainer, on top of the request as it came.
    assertEquals(
        on.entry.intent.metrics.estimatedTokens,
        off.entry.intent.metrics.estimatedTokens +
            tokensFor(2 * note.length + EXPLAINER.length),
    );

    //  `chars` stays the text the client sent: 12 characters.
    assertEquals(off.entry.intent.metrics.chars, 12);
    assertEquals(on.entry.intent.metrics.chars, 12);
});

//  The same request, the same catalog. Only the note differs, and it
//  is what no longer fits the default.
Deno.test("weight — the fit check weighs the time note", async () => {
    const off = await askForWeight(weightConfig(), { messages: HELLO });

    assertEquals(off.sent[0].model, "small-model");
    assertEquals(off.entry.decision.skipped, []);

    const on = await askForWeight(
        weightConfig({ message_prefix: NOTE_ON }),
        { messages: HELLO },
    );

    const needed = on.entry.intent.metrics.estimatedTokens;

    assertEquals(needed > 60, true);
    assertEquals(on.sent[0].model, "large-model");
    assertEquals(on.entry.decision.exhausted, true);
    assertEquals(on.entry.decision.skipped, [{
        modelId: "small-model",
        reason: `context 60 < needed ${needed}`,
    }]);
});

//  A client route has one model and no fallback, so the note turns a
//  request that fit into a refusal that says so.
Deno.test("weight — a client route is refused for the note too", async () => {
    const routed = { client_routes: { grammarcheck: "small-model" } };

    const off = await askForWeight(
        weightConfig(routed),
        { messages: HELLO },
        CHECKER,
    );

    assertEquals(off.status, 200);
    assertEquals(off.sent[0].model, "small-model");

    const on = await askForWeight(
        weightConfig({ ...routed, message_prefix: NOTE_ON }),
        { messages: HELLO },
        CHECKER,
    );

    assertEquals(on.status, 400);
    assertEquals(on.sent, []);
    assertStringIncludes(on.answer.error.message, "context window is 60");

    assertStringIncludes(
        on.answer.error.message,
        `about ${on.entry.intent.metrics.estimatedTokens} tokens`,
    );
});

Deno.test("weight — the row's estimate holds the system_prefix", async () => {
    const prefix = "Answer in one short sentence, in plain words.";

    const config = weightConfig({
        global_default_model: "large-model",
        catalog: {
            "large-model": {
                name: "large-model",
                max_context: 32768,
                system_prefix: prefix,
            },
        },
    });

    const got = await askForWeight(config, { messages: HELLO });

    assertEquals(got.sent[0].messages[0], { role: "system", content: prefix });
    assertEquals(got.entry.systemPrefix, prefix);

    assertEquals(
        got.entry.intent.metrics.estimatedTokens,
        HELLO_TOKENS + tokensFor(prefix.length),
    );
});

//  The fit check charges each candidate its own prefix, and what it
//  weighs for the model it picks is the row's estimate. A window of
//  exactly that size takes the request; one token less, and the
//  model's own prefix is what no longer fits it. Through v0.9.10 the
//  check weighed 2 tokens here and sent the request to a model it
//  overflowed. Were the prefix counted twice, the first half would
//  be skipped too.
Deno.test("weight — the fit check weighs the system_prefix", async () => {
    const prefix = "Be brief. ".repeat(40);
    const needed = HELLO_TOKENS + tokensFor(prefix.length);

    function prefixed(maxContext) {
        return weightConfig({
            catalog: {
                "small-model": {
                    name: "small-model",
                    max_context: maxContext,
                    system_prefix: prefix,
                },
                "large-model": { name: "large-model", max_context: 32768 },
            },
        });
    }

    const fits = await askForWeight(prefixed(needed), { messages: HELLO });

    assertEquals(fits.sent[0].model, "small-model");
    assertEquals(fits.entry.decision.skipped, []);
    assertEquals(fits.entry.intent.metrics.estimatedTokens, needed);

    const over = await askForWeight(
        prefixed(needed - 1),
        { messages: HELLO },
    );

    assertEquals(over.sent[0].model, "large-model");
    assertEquals(over.entry.decision.exhausted, true);
    assertEquals(over.entry.decision.skipped, [{
        modelId: "small-model",
        reason: `context ${needed - 1} < needed ${needed}`,
    }]);

    //  The model that took it has no prefix, so the row holds none.
    assertEquals(over.entry.intent.metrics.estimatedTokens, HELLO_TOKENS);
});

//  A bypass or raw request is never estimated, whatever is added to
//  it: its row holds zeros, as docs/routing.md says.
Deno.test("weight — a bypass or raw request stays unmeasured", async () => {
    const config = weightConfig({
        message_prefix: NOTE_ON,
        catalog: {
            "large-model": {
                name: "large-model",
                max_context: 32768,
                system_prefix: "Be brief.",
            },
        },
    });

    for (const model of ["saxby/large-model", "large-model"]) {
        const got = await askForWeight(config, { model, messages: HELLO });

        assertEquals(got.sent.length, 1, model);
        assertEquals(got.entry.systemPrefix, "Be brief.", model);
        assertEquals(got.entry.intent.metrics.estimatedTokens, 0, model);
    }
});

//  The row is written and the gate hands out a hold before the body
//  is rewritten. If the rewrite fails, nothing after it runs. So the
//  hold has to be freed there, or it is counted against every job
//  until its TTL, and the row has to be closed there, or it reads as
//  a request that was in flight when saxbyd stopped. The time note's
//  hashing is made to fail here, after the prompt hash that comes
//  before the gate has worked.
Deno.test("unsent — a failed rewrite frees the hold and the row", async () => {
    const { log, entries, completed, sentTo } = rememberingLog();
    const { broker, calls } = fakeBroker({ hasJobs: true });
    const upstream = stubUpstream();
    const complain = console.error;

    let hashed = 0;

    log.hashPrompt = () => {
        hashed++;

        if (hashed > 1) {
            return Promise.reject(new Error("no key"));
        }

        return Promise.resolve("hash");
    };

    console.error = () => {};

    try {
        const res = await quietly(() =>
            appWithRoutes(CAN_HEAR, log, broker)
                .request("/v1/chat/completions", {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({
                        model: "saxby",
                        messages: TEXT_THEN_CLIP,
                    }),
                })
        );

        await res.text();

        assertEquals(res.status, 500);
        assertEquals(calls.gate.length, 1);
        assertEquals(calls.released, 1);
        assertEquals(upstream.requests, []);

        assertEquals(added(entries[0]), NOTHING_ADDED);
        assertEquals(sentTo, []);
        assertEquals(completed, [
            { logId: "log-1", outcome: "router_error" },
        ]);
    } finally {
        console.error = complain;
        upstream.restore();
    }
});

//  =====================================================================
//  A body the route cannot read
//  =====================================================================
//  pipeline/body-check.test.js pins the check. These pin the route's
//  side: a bad body is a 400 that names the field, in every mode, with
//  a row closed at once and nothing sent. Through v0.9.10 `messages`
//  as a string was a 500 in every mode, and a null entry a 500 when
//  routed.
//
//  The fixture turns on everything that rewrites a body, a client
//  default, a system_prefix and the time note, so a bad body meets
//  every step that could have thrown on it.

const SECRET = "the-users-own-words";

const EVERY_REWRITE_CONFIG = {
    ...PERSONA_CONFIG,
    catalog: {
        "voxtral:32k": {
            name: "voxtral:32k",
            max_context: 32768,
            system_prefix: "Be brief.",
        },
    },
    client_defaults: { curl: { reasoning_effort: "none" } },
    message_prefix: { enabled: true, timezone: "UTC", gap_sentence: true },
};

//  One request with `payload` as its raw body, and everything it left
//  behind: the answer, what reached the backend, what the broker and
//  the log were told, and every line printed.
async function sendPayload(payload) {
    const upstream = stubUpstream();
    const { log, entries, completed } = recordingLog();
    const { broker, calls } = fakeBroker({ hasJobs: false });
    const printed = [];
    const print = console.log;

    console.log = (...words) => printed.push(words.join(" "));

    try {
        const res = await appWithRoutes(EVERY_REWRITE_CONFIG, log, broker)
            .request("/v1/chat/completions", {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    "User-Agent": "curl/8.7.1",
                },
                body: payload,
            });

        const text = await res.text();

        return {
            status: res.status,
            text,
            sent: upstream.requests.map((request) => request.body),
            entries,
            completed,
            calls,
            printed,
        };
    } finally {
        console.log = print;
        upstream.restore();
    }
}

function assertRefusedBody(got, part, message, label) {
    assertEquals(got.status, 400, label);

    assertEquals(JSON.parse(got.text), {
        error: {
            message,
            type: "invalid_request_error",
            code: "invalid_body",
        },
    }, label);

    //  Nothing sent, and the broker never heard of a load.
    assertEquals(got.sent, [], label);
    assertEquals(got.calls.tracked, [], label);
    assertEquals(got.calls.gate, [], label);

    //  One row, closed at once, as every refusal is.
    assertEquals(got.entries.length, 1, label);
    assertEquals(got.entries[0].decision.tier, "refused", label);
    assertEquals(got.entries[0].decision.route, `invalid:${part}`, label);
    assertEquals(got.entries[0].decision.model, null, label);
    assertEquals(got.completed, [{ logId: "log-1", outcome: "refused" }]);
}

Deno.test("body — one that is not JSON is a 400, with a row", async () => {
    const got = await sendPayload("{not json");

    assertRefusedBody(got, "json", "Body must be valid JSON.", "not JSON");
    assertEquals(got.entries[0].requestedModel, "");
    assertEquals(got.entries[0].stream, null);
});

Deno.test("body — one that is not an object is a 400", async () => {
    for (const payload of ["null", "5", '"hello"', "[]"]) {
        const got = await sendPayload(payload);

        assertRefusedBody(got, "body", "Body must be a JSON object.", payload);
        assertEquals(got.entries[0].requestedModel, "", payload);
    }
});

Deno.test("body — a model that is not a string is a 400", async () => {
    for (const model of [5, true, {}, ["saxby"]]) {
        const got = await sendPayload(JSON.stringify({
            model,
            messages: [{ role: "user", content: "hello" }],
        }));

        const label = JSON.stringify(model);

        assertRefusedBody(got, "model", "'model' must be a string.", label);

        //  The column is text. Anything else there, and the batch
        //  that holds the row is dropped.
        assertEquals(got.entries[0].requestedModel, "", label);
    }
});

Deno.test("body — malformed messages are a 400 in every mode", async () => {
    const user = { role: "user", content: "hello" };

    const cases = [
        ["hello", "'messages' must be an array."],
        [{}, "'messages' must be an array."],
        [[null], "'messages[0]' must be an object."],
        [[user, null], "'messages[1]' must be an object."],
        [[user, "hello"], "'messages[1]' must be an object."],
        [
            [{ role: "user", content: 5 }],
            "'messages[0].content' must be a string or an array of parts.",
        ],
        [
            [{ role: "user", content: [null] }],
            "'messages[0].content[0]' must be an object.",
        ],
        [
            [{ role: "user", content: [{ type: "text", text: {} }] }],
            "'messages[0].content[0].text' must be a string.",
        ],
    ];

    for (const model of EVERY_MODE) {
        for (const [messages, message] of cases) {
            const got = await sendPayload(
                JSON.stringify({ model, messages, stream: true }),
            );

            const label = `${model}: ${message}`;

            assertRefusedBody(got, "messages", message, label);

            //  What the request asked for is still on the row.
            assertEquals(got.entries[0].requestedModel, model, label);
            assertEquals(got.entries[0].stream, true, label);
        }
    }
});

//  The row of a body nobody read measures nothing and says Saxby
//  added nothing. The parser's own error can quote the body, so the
//  answer, the row and the trace are all checked for the user's words.
Deno.test("body — a refusal keeps nothing the body held", async () => {
    const payloads = [
        `{"model": "saxby", "messages": "${SECRET}"`,
        JSON.stringify(SECRET),
        JSON.stringify({ model: [SECRET], messages: [] }),
        JSON.stringify({ model: "saxby", messages: SECRET }),
        JSON.stringify({ model: "saxby", messages: [SECRET] }),
        JSON.stringify({
            model: "saxby",
            messages: [
                { role: "user", content: SECRET },
                { role: "user", content: { text: SECRET } },
            ],
        }),
        JSON.stringify({
            model: "saxby",
            messages: [{
                role: "user",
                content: [{ type: "text", text: [SECRET] }],
            }],
        }),
    ];

    for (const payload of payloads) {
        const got = await sendPayload(payload);

        assertEquals(got.status, 400, payload);
        assertEquals(got.text.includes(SECRET), false, payload);
        assertEquals(got.printed.join("\n").includes(SECRET), false, payload);
        assertEquals(
            JSON.stringify(got.entries).includes(SECRET),
            false,
            payload,
        );

        const [entry] = got.entries;

        assertEquals(entry.prompt, null, payload);
        assertEquals(entry.intent.tags, [], payload);
        assertEquals(entry.intent.metrics.estimatedTokens, 0, payload);
        assertEquals(entry.intent.metrics.chars, 0, payload);
        assertEquals(entry.systemPrefix, null, payload);
        assertEquals(entry.clientDefaults, null, payload);
        assertEquals(entry.messagePrefix, null, payload);
        assertEquals(entry.audioMoved, 0, payload);
    }
});

//  The reason is printed at every trace level, like any refusal.
Deno.test("body — the refusal is traced with its reason", async () => {
    const got = await sendPayload(
        JSON.stringify({ model: "saxby", messages: [null] }),
    );

    const warned = got.printed.filter((line) => line.includes("WARN"));

    assertEquals(warned.length, 1);
    assertStringIncludes(warned[0], "'messages[0]' must be an object.");
});

//  What the check lets through goes on as it always has: a body with
//  no messages is the backend's to answer, and a tool-call turn with
//  no content is ordinary agent traffic.
Deno.test("body — what Saxby can do without still goes upstream", async () => {
    const toolTurn = [
        { role: "user", content: "list the files" },
        {
            role: "assistant",
            content: null,
            tool_calls: [{
                id: "call_1",
                type: "function",
                function: { name: "ls", arguments: "{}" },
            }],
        },
        { role: "tool", tool_call_id: "call_1", content: "a.js" },
    ];

    const bodies = {
        "no messages": {},
        "messages null": { messages: null },
        "a tool-call turn": { messages: toolTurn },
    };

    for (const [name, fields] of Object.entries(bodies)) {
        for (const model of EVERY_MODE) {
            const got = await sendPayload(JSON.stringify({ model, ...fields }));

            const label = `${name}, ${model}`;

            assertEquals(got.status, 200, label);
            assertEquals(got.sent.length, 1, label);
            assertEquals(got.sent[0].model, "voxtral:32k", label);
            assertEquals(got.entries.length, 1, label);
        }
    }
});

//  =====================================================================
//  The config is read by its own keys
//  =====================================================================
//  `client_defaults` is keyed by a client's signature and the catalog
//  by a model's name, and a caller supplies both: one in a header, the
//  other in the body. A plain property read answers for any name an
//  object inherits, which is how `constructor` and `toString` come to
//  look like entries.
//
//  Object.prototype holds no `reasoning_effort` and no
//  `system_prefix`, so those names did no harm by luck. Each fixture
//  below inherits an entry that does hold one, to stand in for a name
//  that would.

const INHERITED_NAMES = ["constructor", "toString", "__proto__"];

//  A signature is lowercased, so of those only these two can be one.
const INHERITED_SIGNATURES = ["constructor", "__proto__"];

function inheriting(inherited, own) {
    return Object.assign(Object.create(inherited), own);
}

Deno.test("own — a default is not read from an inherited name", async () => {
    const config = {
        ...DEFAULTS_CONFIG,
        client_defaults: inheriting(
            { ghostclient: { reasoning_effort: "none" } },
            DEFAULTS_CONFIG.client_defaults,
        ),
    };

    const upstream = stubUpstream();
    const { log, entries } = fakeLog();

    try {
        for (const title of ["ghostclient", ...INHERITED_SIGNATURES]) {
            const res = await quietly(() =>
                appWithRoutes(config, log).request("/v1/chat/completions", {
                    method: "POST",
                    headers: {
                        "Content-Type": "application/json",
                        "X-Title": title,
                    },
                    body: JSON.stringify({
                        model: "saxby/voxtral:32k",
                        messages: [{ role: "user", content: "hello" }],
                    }),
                })
            );

            await res.text();

            const sent = upstream.requests.at(-1).body;
            const entry = entries.at(-1);

            assertEquals(entry.client.signature, title);
            assertEquals("reasoning_effort" in sent, false, title);
            assertEquals(entry.clientDefaults, null, title);
        }

        //  The entry the config does hold still applies.
        const res = await quietly(() =>
            send(appWithRoutes(config, log), KEYBOARD)
        );

        await res.text();

        assertEquals(upstream.requests.at(-1).body.reasoning_effort, "none");
    } finally {
        upstream.restore();
    }
});

Deno.test("own — a prefix is not read from an inherited name", async () => {
    const config = {
        ...CONFIG,
        catalog: inheriting(
            {
                "ghost-model": {
                    name: "ghost-model",
                    max_context: 32768,
                    system_prefix: "Never sent.",
                },
            },
            {
                "voxtral:32k": {
                    name: "voxtral:32k",
                    max_context: 32768,
                    system_prefix: "Be brief.",
                },
            },
        ),
    };

    const messages = [{ role: "user", content: "hello" }];

    for (const name of ["ghost-model", ...INHERITED_NAMES]) {
        //  Bypass and raw: the two ways a caller names a model.
        for (const model of [`saxby/${name}`, name]) {
            const { log, entries } = fakeLog();
            const sent = await sentWithNotes(config, { model, messages }, log);

            assertEquals(sent.messages, messages, model);
            assertEquals(entries[0].systemPrefix, null, model);
        }
    }

    //  The entry the catalog does hold still applies.
    const sent = await sentWithNotes(config, {
        model: "saxby/voxtral:32k",
        messages,
    });

    assertEquals(sent.messages[0], { role: "system", content: "Be brief." });
});
