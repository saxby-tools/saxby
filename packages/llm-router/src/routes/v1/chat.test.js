import { assertEquals, assertMatch, assertStringIncludes } from "@std/assert";
import { Hono } from "@hono/hono";
import { registerChatRoutes } from "./chat.js";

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

function fakeLog() {
    const entries = [];

    const log = {
        record: (entry) => {
            entries.push(entry);

            return "log-1";
        },
        complete: () => {},
        hashPrompt: () => Promise.resolve("hash"),
    };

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

function recordingLog() {
    const entries = [];
    const completed = [];

    const log = {
        record: (entry) => {
            entries.push(entry);

            return `log-${entries.length}`;
        },
        complete: (logId, result) => {
            completed.push({ logId, outcome: result.outcome });
        },
        hashPrompt: () => Promise.resolve("hash"),
    };

    return { log, entries, completed };
}

function appWithRoutes(config, log) {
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

//  The move runs before routing can refuse and before the memory gate,
//  as the time note does, so the row of a request that never left
//  Saxby still carries a count. Kept on purpose, and pinned here so it
//  stays a choice: the count describes the body Saxby built, and the
//  row's outcome says whether that body was sent.

const TEXT_THEN_CLIP = [{
    role: "user",
    content: [words("transcribe this"), CLIP_A],
}];

async function stoppedAtSaxby(config, broker, body) {
    const upstream = stubUpstream();
    const { log, entries } = fakeLog();
    const server = new Hono();

    server.use("*", async (c, next) => {
        c.set("config", config);
        c.set("log", log);
        c.set("semantic", null);
        c.set("broker", broker);
        await next();
    });

    registerChatRoutes(server);

    try {
        const res = await quietly(() =>
            server.request("/v1/chat/completions", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify(body),
            })
        );

        const answer = await res.json();

        return {
            status: res.status,
            code: answer.error.code,
            sent: upstream.requests,
            entry: entries[0],
        };
    } finally {
        upstream.restore();
    }
}

Deno.test("audio — a request routing refuses keeps its count", async () => {
    const { broker } = fakeBroker({ hasJobs: false });

    //  No model in this catalog claims TAG_AUDIO.
    const stopped = await stoppedAtSaxby(PERSONA_CONFIG, broker, {
        model: "saxby",
        messages: TEXT_THEN_CLIP,
    });

    assertEquals(stopped.status, 400);
    assertEquals(stopped.code, "unmet_requirement");
    assertEquals(stopped.sent, []);
    assertEquals(stopped.entry.decision.tier, "refused");
    assertEquals(stopped.entry.audioMoved, 1);
});

Deno.test("audio — a request memory refuses keeps its count", async () => {
    const { broker } = fakeBroker({
        hasJobs: true,
        verdict: {
            admitted: false,
            code: "memory_unavailable",
            reason: "'voxtral:32k' needs 10.0 GiB; 2.0 GiB free",
        },
    });

    for (const model of EVERY_MODE) {
        const stopped = await stoppedAtSaxby(AUDIO_CONFIG, broker, {
            model,
            messages: TEXT_THEN_CLIP,
        });

        assertEquals(stopped.status, 503, model);
        assertEquals(stopped.code, "memory_unavailable", model);
        assertEquals(stopped.sent, [], model);
        assertEquals(stopped.entry.audioMoved, 1, model);
    }
});
