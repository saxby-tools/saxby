import { assertEquals, assertStringIncludes } from "@std/assert";
import { Hono } from "@hono/hono";
import { registerExplainRoutes } from "./explain.js";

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
