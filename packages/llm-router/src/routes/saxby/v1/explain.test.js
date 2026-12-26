import { assertEquals, assertStringIncludes } from "@std/assert";
import { Hono } from "@hono/hono";
import { registerExplainRoutes } from "./explain.js";
import { CHARS_PER_TOKEN_PROSE } from "../../../pipeline/detect.js";

//  =====================================================================
//  explain and client routes
//  =====================================================================
//  Served by Hono in memory, against a fixture catalog: no port, no
//  config file, no backend. `client_routes` makes a decision depend on
//  who asks, so explain has to name its caller the way the chat route
//  does, say who that was, and report the route as the chat route
//  would log it.

const CHECKER = "GrammarCheck/2.1";

//  Prose about code. The fence gives it TAG_CODER, so content routing
//  picks `code-model`.
const CODE_TALK = "Is this right?\n```js\nconst total = 1;\n```";

function fixtureConfig(overrides = {}) {
    return {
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
        client_routes: { grammarcheck: "plain-model" },
        ...overrides,
    };
}

//  An embedder that counts its calls. Its one exemplar matches any
//  prompt, so Tier 3 would answer if it ran.
function countingSemantic() {
    const vector = Float32Array.from([1, 0, 0]);

    const semantic = {
        calls: 0,
        profile: { model: "fake-embedder", dim: 3, threshold: 0.6 },
        candidates: [{ label: "coder", exemplar: "refactor", vector }],
        upstreamUrl: "http://ollama.test",
        embed: () => {
            semantic.calls++;

            return Promise.resolve(vector);
        },
    };

    return semantic;
}

function app(config, semantic = null) {
    const hono = new Hono();

    hono.use("*", async (c, next) => {
        c.set("config", config);
        c.set("semantic", semantic);
        await next();
    });

    registerExplainRoutes(hono);

    return hono;
}

async function explain(server, headers, body = {}) {
    const response = await server.request("/saxby/v1/explain", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...headers },
        body: JSON.stringify({
            model: "saxby",
            messages: [{ role: "user", content: CODE_TALK }],
            ...body,
        }),
    });

    return await response.json();
}

Deno.test("explain — a client route is reported as its own tier", async () => {
    const got = await explain(app(fixtureConfig()), { "User-Agent": CHECKER });

    assertEquals(got.decision.tier, "client");
    assertEquals(got.decision.route, "client:grammarcheck");
    assertEquals(got.decision.selected_model, "plain-model");
    assertEquals(got.decision.candidates, ["plain-model"]);
    assertEquals(got.decision.refusal, null);
    assertEquals(got.semantic, null);

    //  Tier 1 declined. Tiers 2 and 3 were never asked.
    assertEquals(got.abstentions.map((a) => a.tier), [1]);

    //  The detectors still ran: the checks read what they found.
    assertEquals(got.intent.tags, ["TAG_CODER"]);
});

Deno.test("explain — it says who it took the caller for", async () => {
    const config = fixtureConfig({
        client_names: { grammarcheck: "Grammar Check" },
    });

    const got = await explain(app(config), { "User-Agent": CHECKER });

    assertEquals(got.client, {
        id: "Grammar Check",
        signature: "grammarcheck",
        source: "user_agent",
    });
});

//  How to ask as another client: its signature in X-Title, which is
//  one of the headers the chat route reads a client's name from.
Deno.test("explain — X-Title asks as the client it names", async () => {
    const got = await explain(app(fixtureConfig()), {
        "User-Agent": "curl/8.7.1",
        "X-Title": "grammarcheck",
    });

    assertEquals(got.client.signature, "grammarcheck");
    assertEquals(got.client.source, "app_header");
    assertEquals(got.decision.tier, "client");
    assertEquals(got.decision.selected_model, "plain-model");
});

Deno.test("explain — another caller sees why the route missed", async () => {
    const got = await explain(app(fixtureConfig()), {
        "User-Agent": "curl/8.7.1",
    });

    assertEquals(got.client.signature, "curl");
    assertEquals(got.decision.tier, 2);
    assertEquals(got.decision.selected_model, "code-model");

    const missed = got.abstentions.find((a) => a.tier === "client");

    assertEquals(missed.reason, "no client route for 'curl'");
});

Deno.test("explain — a model the request names is not routed", async () => {
    const cases = [
        ["saxby/code-model", "bypass"],
        ["code-model", "raw"],
    ];

    for (const [model, tier] of cases) {
        const got = await explain(
            app(fixtureConfig()),
            { "User-Agent": CHECKER },
            { model },
        );

        assertEquals(got.decision.tier, tier, model);
        assertEquals(got.decision.selected_model, "code-model", model);
        assertEquals(got.client.signature, "grammarcheck", model);
    }
});

Deno.test("explain — a /command beats the route", async () => {
    const got = await explain(
        app(fixtureConfig()),
        { "User-Agent": CHECKER },
        { messages: [{ role: "user", content: "/coder is this right" }] },
    );

    assertEquals(got.decision.tier, 1);
    assertEquals(got.decision.selected_model, "code-model");
});

Deno.test("explain — the embedder is not called for a route", async () => {
    const semantic = countingSemantic();

    //  No structure, so without the route this reaches Tier 3.
    const body = { messages: [{ role: "user", content: "tidy this up" }] };

    const routed = await explain(
        app(fixtureConfig(), semantic),
        { "User-Agent": CHECKER },
        body,
    );

    assertEquals(routed.decision.tier, "client");
    assertEquals(semantic.calls, 0);

    const other = await explain(
        app(fixtureConfig(), semantic),
        { "User-Agent": "curl/8.7.1" },
        body,
    );

    assertEquals(other.decision.tier, 3);
    assertEquals(semantic.calls, 1);
});

//  `tiny-model` holds 8 tokens. explain answers 200 with the refusal
//  the chat route would send as a 400.
Deno.test("explain — a refusal names the config line", async () => {
    const config = fixtureConfig({
        client_routes: { grammarcheck: "tiny-model" },
    });

    const got = await explain(app(config), { "User-Agent": CHECKER });

    assertEquals(got.decision.tier, "refused");
    assertEquals(got.decision.route, "client:grammarcheck");
    assertEquals(got.decision.selected_model, null);
    assertStringIncludes(got.decision.refusal, "client_routes.grammarcheck");
    assertStringIncludes(got.decision.refusal, "'tiny-model'");
    assertEquals(got.skipped.length, 1);
    assertEquals(got.skipped[0].modelId, "tiny-model");
});

//  =====================================================================
//  A body explain cannot read
//  =====================================================================
//  pipeline/body-check.test.js pins the check. These pin explain's
//  side: a bad body is a 400 that names the field, in every mode, and
//  never a 500. Through v0.9.10 a null entry in `messages` and a
//  `model` that was not a string each threw.

async function explainRaw(payload) {
    const response = await app(fixtureConfig()).request("/saxby/v1/explain", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: payload,
    });

    return { status: response.status, answer: await response.json() };
}

Deno.test("explain — a body that is not JSON is a 400", async () => {
    const got = await explainRaw("{not json");

    assertEquals(got.status, 400);
    assertEquals(got.answer.error.message, "Body must be valid JSON.");
});

Deno.test("explain — a body that is not an object is a 400", async () => {
    for (const payload of ["null", "5", '"hello"', "[]"]) {
        const got = await explainRaw(payload);

        assertEquals(got.status, 400, payload);
        assertEquals(
            got.answer.error.message,
            "Body must be a JSON object.",
            payload,
        );
    }
});

Deno.test("explain — a malformed field is a 400 that names it", async () => {
    const user = { role: "user", content: "hello" };

    const cases = [
        [{ model: 5, messages: [user] }, "'model' must be a string."],
        [{ messages: "hello" }, "'messages' must be an array."],
        [{ messages: [user, null] }, "'messages[1]' must be an object."],
        [
            { messages: [{ role: "user", content: 5 }] },
            "'messages[0].content' must be a string or an array of parts.",
        ],
        [
            { messages: [{ role: "user", content: [null] }] },
            "'messages[0].content[0]' must be an object.",
        ],
        [
            {
                messages: [{
                    role: "user",
                    content: [{ type: "text", text: {} }],
                }],
            },
            "'messages[0].content[0].text' must be a string.",
        ],
    ];

    //  Routed, bypass and raw: no mode reads a body the others refuse.
    for (const model of ["saxby", "saxby/code-model", "code-model"]) {
        for (const [fields, message] of cases) {
            const got = await explainRaw(JSON.stringify({ model, ...fields }));

            assertEquals(got.status, 400, `${model}: ${message}`);
            assertEquals(got.answer.error.message, message, model);
        }
    }
});

//  explain has always asked for `messages`, which the chat route does
//  not: with none there is no decision to explain.
Deno.test("explain — a body with no messages is still a 400", async () => {
    for (const fields of [{}, { messages: null }]) {
        const got = await explainRaw(
            JSON.stringify({ model: "saxby", ...fields }),
        );

        assertEquals(got.status, 400);
        assertStringIncludes(got.answer.error.message, "'messages' array");
    }
});

//  =====================================================================
//  explain weighs what the chat route would send
//  =====================================================================
//  routes/v1/chat.test.js pins the same sizes on the chat route. These
//  pin that explain reports the decision the chat route would make
//  once the time note is counted, and the estimate its row would hold.
//  Through v0.9.10 neither route counted what Saxby adds.

const HELLO = [{ role: "user", content: "hello" }];
const HELLO_TOKENS = 2;

const NOTE_ON = { enabled: true, timezone: "UTC", gap_sentence: true };

//  A default too small for a request once the note is on it: 2 tokens
//  fit in 60, and about 100 more do not.
//
//  The large model is a persona's default, which is what lets routing
//  fall back to it: a model no tier could pick is not a last resort.
function weightConfig(overrides = {}) {
    return {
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

Deno.test("explain — the fit check weighs the time note", async () => {
    const body = { messages: HELLO };
    const curl = { "User-Agent": "curl/8.7.1" };

    const off = await explain(app(weightConfig()), curl, body);

    assertEquals(off.decision.selected_model, "small-model");
    assertEquals(off.evidence.metrics.estimatedTokens, HELLO_TOKENS);

    const on = await explain(
        app(weightConfig({ message_prefix: NOTE_ON })),
        curl,
        body,
    );

    const needed = on.evidence.metrics.estimatedTokens;

    assertEquals(needed > 60, true);
    assertEquals(on.decision.selected_model, "large-model");
    assertEquals(on.skipped, [{
        modelId: "small-model",
        reason: `context 60 < needed ${needed}`,
    }]);
});

Deno.test("explain — a client route is refused for the note too", async () => {
    const config = weightConfig({
        client_routes: { grammarcheck: "small-model" },
        message_prefix: NOTE_ON,
    });

    const got = await explain(
        app(config),
        { "User-Agent": CHECKER },
        { messages: HELLO },
    );

    assertEquals(got.decision.tier, "refused");
    assertStringIncludes(got.decision.refusal, "context window is 60");
    assertStringIncludes(
        got.decision.refusal,
        `about ${got.evidence.metrics.estimatedTokens} tokens`,
    );
});

Deno.test("explain — the estimate holds the system_prefix", async () => {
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

    const got = await explain(
        app(config),
        { "User-Agent": "curl/8.7.1" },
        { messages: HELLO },
    );

    assertEquals(got.decision.selected_model, "large-model");
    assertEquals(
        got.evidence.metrics.estimatedTokens,
        HELLO_TOKENS + Math.ceil(prefix.length / CHARS_PER_TOKEN_PROSE),
    );
});

//  The fit check charges each candidate its own prefix, and explain
//  has to report the decision the chat route would make with it. A
//  window of exactly the estimate takes the request. One token less,
//  and the model's own prefix is what no longer fits: explain names
//  the larger model and the skip, at the size that was weighed.
//  Through v0.9.10 it reported the small model for a request that
//  overflowed it. A client route to that model is refused, with the
//  size and the prefix in the sentence a client would read.
Deno.test("explain — the fit check weighs the system_prefix", async () => {
    const prefix = "Be brief. ".repeat(40);
    const prefixTokens = Math.ceil(prefix.length / CHARS_PER_TOKEN_PROSE);
    const needed = HELLO_TOKENS + prefixTokens;
    const curl = { "User-Agent": "curl/8.7.1" };

    function prefixed(maxContext, overrides = {}) {
        return weightConfig({
            catalog: {
                "small-model": {
                    name: "small-model",
                    max_context: maxContext,
                    system_prefix: prefix,
                },
                "large-model": { name: "large-model", max_context: 32768 },
            },
            ...overrides,
        });
    }

    const fits = await explain(app(prefixed(needed)), curl, {
        messages: HELLO,
    });

    assertEquals(fits.decision.selected_model, "small-model");
    assertEquals(fits.skipped, []);
    assertEquals(fits.evidence.metrics.estimatedTokens, needed);

    const over = await explain(app(prefixed(needed - 1)), curl, {
        messages: HELLO,
    });

    assertEquals(over.decision.selected_model, "large-model");
    assertEquals(over.decision.exhausted, true);
    assertEquals(over.skipped, [{
        modelId: "small-model",
        reason: `context ${needed - 1} < needed ${needed}`,
    }]);

    //  The model it names has no prefix, so the estimate holds none.
    assertEquals(over.evidence.metrics.estimatedTokens, HELLO_TOKENS);

    const routed = prefixed(needed - 1, {
        client_routes: { grammarcheck: "small-model" },
    });

    const refused = await explain(
        app(routed),
        { "User-Agent": CHECKER },
        { messages: HELLO },
    );

    assertEquals(refused.decision.tier, "refused");
    assertEquals(refused.decision.selected_model, null);
    assertStringIncludes(
        refused.decision.refusal,
        `This request is about ${needed} tokens with that model's ` +
            `system_prefix, and that model's context window is ` +
            `${needed - 1}.`,
    );
});

//  explain sizes the note and adds nothing: the prompt it reports is
//  the one the client sent.
Deno.test("explain — the prompt it reports carries no note", async () => {
    const got = await explain(
        app(weightConfig({ message_prefix: NOTE_ON })),
        { "User-Agent": "curl/8.7.1" },
        { messages: HELLO },
    );

    assertEquals(got.intent.clean_prompt, "hello");
    assertEquals(got.evidence.metrics.chars, 5);
});
