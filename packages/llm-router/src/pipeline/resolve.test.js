//  =====================================================================
//  Routing gauntlet cases
//  =====================================================================
//  Pure unit tests against a FIXTURE catalog. No running daemon, no
//  user config, no network — so these are safe in CI and safe for a
//  contributor whose machine has none of the same models.
//
//  Assertions about real model ids ("multi-file goes to devstral")
//  belong in a personal smoke test, not here: they encode one user's
//  hardware. What belongs here is the ALGORITHM — overlap scoring,
//  tie-break order, persona fallback, capability requirements,
//  context fit, and the Tier 3 threshold.
//
//  Tier 3 is tested with an INJECTED embedder. resolvePipeline takes
//  the embed function off the semantic context, so a test supplies a
//  fake and never touches the network.
//
//  Run:  deno test packages/llm-router/src/pipeline/

import { assert, assertEquals } from "@std/assert";
import { estimatePrefixTokens, withAddedTokens } from "./added-weight.js";
import { resolveIntent, resolvePipeline, selectModel } from "./resolve.js";

//  ---------------------------------------------------------------------
//  Fixtures
//  ---------------------------------------------------------------------

const BIG_CONTEXT = 100000;

//  `specialist` and `generalist-coder` deliberately overlap on
//  TAG_CODER so tie-break behaviour is exercised. Only `specialist`
//  claims TAG_MULTI_FILE. Only `seeing-model` claims TAG_VISION.
//  `fallback-model` and the writer persona claim nothing: writer is
//  a Tier 3 destination, reached by exemplar and by /writer only.
function makeConfig(overrides = {}) {
    return {
        global_default_model: "fallback-model",
        upstream_url: "http://127.0.0.1:11434",
        catalog: {
            "fallback-model": {
                name: "fallback-model",
                max_context: BIG_CONTEXT,
                capabilities: [],
            },
            "generalist-coder": {
                name: "generalist-coder",
                max_context: BIG_CONTEXT,
                capabilities: ["TAG_CODER", "TAG_DEBUG"],
            },
            "specialist": {
                name: "specialist",
                max_context: BIG_CONTEXT,
                capabilities: ["TAG_CODER", "TAG_MULTI_FILE", "TAG_DEBUG"],
            },
            "seeing-model": {
                name: "seeing-model",
                max_context: BIG_CONTEXT,
                capabilities: ["TAG_VISION"],
            },
            "tiny-model": {
                name: "tiny-model",
                max_context: 100,
                capabilities: ["TAG_BACKGROUND"],
            },
        },
        personas: {
            coder: {
                default_model: "generalist-coder",
                tags: ["TAG_CODER"],
            },
            writer: {
                default_model: "fallback-model",
                tags: [],
            },
        },
        ...overrides,
    };
}

//  Minimal shape of what extractIntent returns.
function makeExtracted(tags, options = {}) {
    return {
        override: options.override || null,
        tags,
        cleanPrompt: options.prompt || "test prompt",
        promptIndex: 0,
        features: {},
        metrics: { estimatedTokens: options.tokens ?? 10 },
        histogram: {},
        shape: {},
    };
}

//  ---------------------------------------------------------------------
//  Semantic fixtures
//  ---------------------------------------------------------------------
//  Three orthogonal unit vectors, so a prompt vector's similarity to
//  each is just its own component. That makes every expected score
//  readable by eye instead of needing a calculator.

const CODER_VECTOR = Float32Array.from([1, 0, 0]);
const WRITER_VECTOR = Float32Array.from([0, 1, 0]);

function makeSemantic(promptVector, options = {}) {
    return {
        profile: {
            model: "fake-embedder",
            dim: 3,
            threshold: options.threshold ?? 0.6,
        },
        candidates: [
            { label: "coder", exemplar: "refactor", vector: CODER_VECTOR },
            { label: "writer", exemplar: "summarise", vector: WRITER_VECTOR },
        ],
        upstreamUrl: "http://127.0.0.1:11434",

        //  The injected embedder. Ignores the prompt and returns
        //  whatever vector the test wants to simulate.
        embed: () => {
            if (options.fail) {
                return Promise.reject(new Error(options.fail));
            }

            return Promise.resolve(promptVector);
        },
    };
}

//  ---------------------------------------------------------------------
//  Tier 1 — overrides
//  ---------------------------------------------------------------------

Deno.test("tier 1 — a slash override wins outright", () => {
    const config = makeConfig();
    const extracted = makeExtracted(["TAG_CODER"], { override: "coder" });

    const intent = resolveIntent(extracted, config);

    assertEquals(intent.tier, 1);
    assertEquals(intent.route, "override:coder");
    assertEquals(intent.candidates, ["generalist-coder"]);
});

Deno.test("tier 1 — override beats a stronger structural match", () => {
    const config = makeConfig();

    //  Tags point at `specialist`, but the user asked for `writer`.
    const extracted = makeExtracted(
        ["TAG_CODER", "TAG_MULTI_FILE"],
        { override: "writer" },
    );

    const intent = resolveIntent(extracted, config);

    assertEquals(intent.candidates, ["fallback-model"]);
});

//  ---------------------------------------------------------------------
//  Tier 2a — catalog capability scoring
//  ---------------------------------------------------------------------

Deno.test("tier 2a — higher overlap wins", () => {
    const config = makeConfig();
    const extracted = makeExtracted(["TAG_CODER", "TAG_MULTI_FILE"]);

    const intent = resolveIntent(extracted, config);

    assertEquals(intent.tier, 2);
    assertEquals(intent.candidates[0], "specialist");
});

Deno.test("tier 2a — ties break toward the persona default", () => {
    const config = makeConfig();

    //  Both coder models claim TAG_CODER and TAG_DEBUG: a 2-2 tie.
    //  `generalist-coder` is the coder persona's default_model.
    const extracted = makeExtracted(["TAG_CODER", "TAG_DEBUG"]);

    const intent = resolveIntent(extracted, config);

    assertEquals(intent.candidates[0], "generalist-coder");
});

//  The bug this guards: ties used to fall to Object.entries order, so
//  reordering the config file changed routing.
Deno.test("tier 2a — catalog key order does not change the winner", () => {
    const forward = makeConfig();

    const reversed = makeConfig({
        catalog: Object.fromEntries(
            Object.entries(forward.catalog).reverse(),
        ),
    });

    const extracted = makeExtracted(["TAG_CODER", "TAG_DEBUG"]);

    const a = resolveIntent(extracted, forward);
    const b = resolveIntent(extracted, reversed);

    assertEquals(a.candidates[0], b.candidates[0]);
});

Deno.test("tier 2a — a specialist tag is not diluted by a generalist", () => {
    const config = makeConfig();
    const extracted = makeExtracted(["TAG_MULTI_FILE"]);

    const intent = resolveIntent(extracted, config);

    //  Only one model claims it, so no tiebreak is involved.
    assertEquals(intent.candidates, ["specialist"]);
});

//  ---------------------------------------------------------------------
//  Capability requirements
//  ---------------------------------------------------------------------
//  TAG_VISION and TAG_AUDIO FILTER the candidate set rather than
//  scoring it. A model that cannot see is not a worse choice for an
//  image prompt, it is a broken one.

Deno.test("requirements — vision removes models that cannot see", () => {
    const config = makeConfig();
    const extracted = makeExtracted(["TAG_VISION"]);

    const intent = resolveIntent(extracted, config);

    assertEquals(intent.candidates, ["seeing-model"]);
});

//  A non-streaming image request carries both tags. `tiny-model`
//  claims TAG_BACKGROUND but cannot see, so it must not be chosen.
Deno.test("requirements — background never outranks vision", () => {
    const config = makeConfig();
    const extracted = makeExtracted(["TAG_VISION", "TAG_BACKGROUND"]);

    const intent = resolveIntent(extracted, config);

    assertEquals(intent.candidates, ["seeing-model"]);
});

//  The case the filter exists for: a high-scoring text model must NOT
//  win an image prompt just because it matched more tags.
Deno.test("requirements — a stronger text match cannot beat vision", () => {
    const config = makeConfig();

    //  `specialist` claims both coder tags and would score 2.
    //  `seeing-model` claims only TAG_VISION and scores 1.
    const extracted = makeExtracted([
        "TAG_VISION",
        "TAG_CODER",
        "TAG_MULTI_FILE",
    ]);

    const intent = resolveIntent(extracted, config);

    assertEquals(intent.candidates, ["seeing-model"]);
});

Deno.test("requirements — no capable model falls through loudly", () => {
    const config = makeConfig();
    const extracted = makeExtracted(["TAG_AUDIO"]);

    const intent = resolveIntent(extracted, config);

    //  Nothing claims TAG_AUDIO, so Tier 2 abstains entirely rather
    //  than routing an audio prompt to a deaf model.
    assertEquals(intent.tier, "fallback");
});

//  Regression: Tier 2b ignored requirements, so an audio prompt that
//  also carried TAG_CODER reached the coder persona's deaf model.
Deno.test("requirements — persona tags cannot bypass them", () => {
    const config = makeConfig();
    const extracted = makeExtracted(["TAG_AUDIO", "TAG_CODER"]);

    const intent = resolveIntent(extracted, config);

    assertEquals(intent.tier, "fallback");

    const tier2 = intent.abstentions.find((a) => a.tier === 2);

    assert(tier2.reason.includes("required [TAG_AUDIO]"));
});

//  ---------------------------------------------------------------------
//  Tier 2b — persona tags as the safety net
//  ---------------------------------------------------------------------

Deno.test("tier 2b — persona tags catch an untagged catalog", () => {
    const config = makeConfig();

    //  Simulate the M3 bug: every catalog entry has empty capabilities.
    for (const model of Object.values(config.catalog)) {
        model.capabilities = [];
    }

    const extracted = makeExtracted(["TAG_CODER"]);
    const intent = resolveIntent(extracted, config);

    assertEquals(intent.tier, 2);
    assertEquals(intent.route, "persona:coder");
    assertEquals(intent.candidates, ["generalist-coder"]);
});

//  ---------------------------------------------------------------------
//  Fallback and abstentions
//  ---------------------------------------------------------------------

Deno.test("fallback — no tags means the global default", () => {
    const config = makeConfig();
    const intent = resolveIntent(makeExtracted([]), config);

    assertEquals(intent.tier, "fallback");
    assertEquals(intent.candidates, ["fallback-model"]);
});

Deno.test("fallback — an unclaimed tag names itself in the abstention", () => {
    const config = makeConfig();
    const intent = resolveIntent(makeExtracted(["TAG_MATH"]), config);

    assertEquals(intent.tier, "fallback");

    const tier2 = intent.abstentions.find((a) => a.tier === 2);

    assert(tier2, "tier 2 must record why it declined");
    assert(
        tier2.reason.includes("TAG_MATH"),
        "the abstention must name the tag that found no home",
    );
});

//  resolveIntent covers tiers 1 and 2 ONLY. Tier 3 makes a network
//  call, so it lives in resolvePipeline and is asserted there.
Deno.test("abstentions — the sync tiers each record a reason", () => {
    const config = makeConfig();
    const intent = resolveIntent(makeExtracted([]), config);

    const tiers = intent.abstentions.map((a) => a.tier);

    assert(tiers.includes(1), "tier 1 abstention missing");
    assert(tiers.includes(2), "tier 2 abstention missing");
});

//  ---------------------------------------------------------------------
//  Tier 3 — semantic fallback
//  ---------------------------------------------------------------------

Deno.test("tier 3 — a match above threshold goes to its persona", async () => {
    const config = makeConfig();

    //  Points straight at the coder exemplar: similarity 1.0.
    const semantic = makeSemantic(Float32Array.from([1, 0, 0]));

    const decision = await resolvePipeline(
        makeExtracted([]),
        config,
        semantic,
    );

    assertEquals(decision.tier, 3);
    assertEquals(decision.route, "semantic:coder");
    assertEquals(decision.model, "generalist-coder");
    assertEquals(decision.semantic.score, 1);
});

//  The score is recorded even when it LOSES. That rejected number is
//  what the threshold gets tuned against later — discarding it would
//  leave the threshold a permanent guess.
Deno.test("tier 3 — a near miss is recorded, not acted on", async () => {
    const config = makeConfig();

    //  Mostly coder, but below a 0.6 threshold.
    const semantic = makeSemantic(Float32Array.from([0.5, 0.866, 0]), {
        threshold: 0.9,
    });

    const decision = await resolvePipeline(
        makeExtracted([]),
        config,
        semantic,
    );

    assertEquals(decision.tier, "fallback");
    assertEquals(decision.model, "fallback-model");

    assert(decision.semantic, "the semantic result must still be recorded");
    assert(decision.semantic.score > 0, "the score must be kept");
    assertEquals(decision.semantic.matched, false);

    const tier3 = decision.abstentions.find((a) => a.tier === 3);

    assert(tier3, "tier 3 must record why it declined");
    assert(
        tier3.reason.includes("threshold"),
        "the abstention must name the threshold it failed",
    );
});

Deno.test("tier 3 — the runner-up and margin are recorded", async () => {
    const config = makeConfig();

    //  Leans coder but close to writer: a small margin.
    const semantic = makeSemantic(Float32Array.from([0.71, 0.70, 0]));

    const decision = await resolvePipeline(
        makeExtracted([]),
        config,
        semantic,
    );

    assertEquals(decision.semantic.label, "coder");
    assertEquals(decision.semantic.runnerUp, "writer");
    assert(
        decision.semantic.margin < 0.05,
        "a near-tie must report a small margin",
    );
});

//  A missing, slow or broken embedder costs semantic routing. It must
//  never cost the request.
Deno.test("tier 3 — an embedder failure degrades to fallback", async () => {
    const config = makeConfig();

    const semantic = makeSemantic(null, { fail: "connection refused" });

    const decision = await resolvePipeline(
        makeExtracted([]),
        config,
        semantic,
    );

    assertEquals(decision.tier, "fallback");
    assertEquals(decision.model, "fallback-model");

    const tier3 = decision.abstentions.find((a) => a.tier === 3);

    assert(tier3, "a failed embedder must still record an abstention");
    assert(
        tier3.reason.includes("connection refused"),
        "the abstention must carry the underlying error",
    );
});

Deno.test("tier 3 — unconfigured semantics abstain cleanly", async () => {
    const config = makeConfig();

    const decision = await resolvePipeline(makeExtracted([]), config, null);

    assertEquals(decision.tier, "fallback");
    assertEquals(decision.semantic, null);

    const tier3 = decision.abstentions.find((a) => a.tier === 3);

    assert(tier3, "tier 3 must say it was not configured");
});

//  saxbyd runs no Tier 3 for two kinds of config: one that asks for
//  none, and one that asks for it when it could not be started, as
//  when the embedder did not answer at boot. Both once recorded
//  "semantic not configured", which sent whoever read it to a config
//  that plainly was.
const SEMANTIC_BLOCK = {
    active: "real",
    profiles: {
        real: { model: "fake-embedder", dim: 3, threshold: 0.6 },
    },
};

function tier3Reasons(decision) {
    return decision.abstentions
        .filter((abstention) => abstention.tier === 3)
        .map((abstention) => abstention.reason);
}

Deno.test("tier 3 — with no semantic block, not configured", async () => {
    const decision = await resolvePipeline(
        makeExtracted([]),
        makeConfig(),
        null,
    );

    assertEquals(tier3Reasons(decision), ["semantic not configured"]);
});

Deno.test("tier 3 — configured and not running says so", async () => {
    const config = makeConfig({ semantic: SEMANTIC_BLOCK });

    const decision = await resolvePipeline(makeExtracted([]), config, null);

    assertEquals(decision.tier, "fallback");
    assertEquals(decision.model, "fallback-model");
    assertEquals(decision.semantic, null);

    assertEquals(tier3Reasons(decision), [
        "semantic configured but not running; see saxbyd's output " +
        "from boot or the last reload",
    ]);
});

Deno.test("tier 3 — neither reason can pass for the other", async () => {
    //  A saved query on the old text must not match the new case.
    const off = await resolvePipeline(
        makeExtracted([]),
        makeConfig({ semantic: SEMANTIC_BLOCK }),
        null,
    );

    assertEquals(tier3Reasons(off)[0].includes("not configured"), false);
});

Deno.test("tier 3 — a running Tier 3 gives neither reason", async () => {
    //  Below the threshold, so Tier 3 abstains with its score.
    const semantic = makeSemantic(Float32Array.from([0, 0, 1]));
    const config = makeConfig({ semantic: SEMANTIC_BLOCK });

    const decision = await resolvePipeline(
        makeExtracted([]),
        config,
        semantic,
    );

    for (const reason of tier3Reasons(decision)) {
        assertEquals(reason.includes("configured"), false, reason);
    }
});

//  Tier 3 is the expensive tier. It must not run when a cheap tier
//  already answered.
Deno.test("tier 3 — does not run when tier 2 matched", async () => {
    const config = makeConfig();

    let embedCalls = 0;

    const semantic = makeSemantic(Float32Array.from([1, 0, 0]));
    const realEmbed = semantic.embed;

    semantic.embed = (...args) => {
        embedCalls++;
        return realEmbed(...args);
    };

    const decision = await resolvePipeline(
        makeExtracted(["TAG_CODER"]),
        config,
        semantic,
    );

    assertEquals(decision.tier, 2);
    assertEquals(embedCalls, 0);
});

//  ---------------------------------------------------------------------
//  Phase 2 — context fit
//  ---------------------------------------------------------------------

Deno.test("selectModel — a too-small candidate is skipped, with reason", () => {
    const config = makeConfig();

    const intent = {
        candidates: ["tiny-model", "generalist-coder"],
    };

    const result = selectModel(intent, 5000, config);

    assertEquals(result.model, "generalist-coder");
    assertEquals(result.skipped.length, 1);
    assert(result.skipped[0].reason.includes("context"));
});

Deno.test("selectModel — exhausting every candidate is flagged", () => {
    const config = makeConfig();

    const intent = { candidates: ["tiny-model"] };
    const result = selectModel(intent, 5000, config);

    assertEquals(result.model, "fallback-model");
    assertEquals(result.exhausted, true);
});

Deno.test("selectModel — an uncatalogued candidate skips, not fatal", () => {
    const config = makeConfig();

    const intent = { candidates: ["ghost-model", "generalist-coder"] };
    const result = selectModel(intent, 10, config);

    assertEquals(result.model, "generalist-coder");
    assertEquals(result.skipped[0].reason, "not in catalog");
});

//  ---------------------------------------------------------------------
//  Full pipeline
//  ---------------------------------------------------------------------

Deno.test("pipeline — carries reasoning alongside the answer", async () => {
    const config = makeConfig();
    const extracted = makeExtracted(["TAG_CODER", "TAG_MULTI_FILE"]);

    const decision = await resolvePipeline(extracted, config);

    assertEquals(decision.model, "specialist");
    assertEquals(decision.tier, 2);
    assert(Array.isArray(decision.abstentions));
    assert(Array.isArray(decision.scores));
    assertEquals(decision.exhausted, false);
});

//  ---------------------------------------------------------------------
//  Refusal — nothing in the catalog can serve a requirement
//  ---------------------------------------------------------------------
//  makeConfig has no model claiming TAG_AUDIO. Before refusal, an
//  audio prompt fell through to Tier 3 or the global default, both of
//  which hand it to a model that cannot hear.

Deno.test("refusal — an unmet requirement is refused", async () => {
    const config = makeConfig();

    let embedCalls = 0;

    const semantic = makeSemantic(CODER_VECTOR);

    semantic.embed = () => {
        embedCalls++;
        return Promise.resolve(CODER_VECTOR);
    };

    const decision = await resolvePipeline(
        makeExtracted(["TAG_AUDIO"]),
        config,
        semantic,
    );

    assertEquals(decision.tier, "refused");
    assertEquals(decision.model, null);
    assertEquals(embedCalls, 0);
    assert(decision.refusal.includes("TAG_AUDIO"));
});

Deno.test("refusal — a met requirement still routes", async () => {
    const config = makeConfig();

    const decision = await resolvePipeline(
        makeExtracted(["TAG_VISION"]),
        config,
    );

    assertEquals(decision.tier, 2);
    assertEquals(decision.model, "seeing-model");
    assertEquals(decision.refusal, null);
});

Deno.test("refusal — an explicit /command is honoured", async () => {
    const config = makeConfig();

    const decision = await resolvePipeline(
        makeExtracted(["TAG_AUDIO"], { override: "coder" }),
        config,
    );

    assertEquals(decision.tier, 1);
    assertEquals(decision.model, "generalist-coder");
});

//  ---------------------------------------------------------------------
//  Exhaustion — every candidate too small
//  ---------------------------------------------------------------------
//  Exhaustion used to return the global default unconditionally, even
//  when it had just been skipped as too small, or could not see the
//  image the request carried.

function smallCatalog() {
    return makeConfig({
        global_default_model: "small-blind",
        catalog: {
            "small-blind": {
                name: "small-blind",
                max_context: 100,
                capabilities: ["TAG_CODER"],
            },
            "small-seeing": {
                name: "small-seeing",
                max_context: 100,
                capabilities: ["TAG_VISION"],
            },
            "big-seeing": {
                name: "big-seeing",
                max_context: BIG_CONTEXT,
                capabilities: ["TAG_VISION"],
            },
        },
        personas: {},
    });
}

Deno.test("exhaustion — falls back to a model that can serve it", () => {
    const config = smallCatalog();
    const intent = { candidates: ["small-blind"] };

    const result = selectModel(intent, 5000, config);

    assertEquals(result.model, "big-seeing");
    assertEquals(result.exhausted, true);
});

Deno.test("exhaustion — the fallback must meet requirements too", () => {
    const config = smallCatalog();
    delete config.catalog["big-seeing"];
    config.catalog["big-blind"] = {
        name: "big-blind",
        max_context: BIG_CONTEXT,
        capabilities: ["TAG_CODER"],
    };

    const intent = { candidates: ["small-seeing"] };
    const result = selectModel(intent, 5000, config, ["TAG_VISION"]);

    assertEquals(result.model, null);
    assert(result.refusal.includes("TAG_VISION"));
});

Deno.test("exhaustion — nothing fits, so the pipeline refuses", async () => {
    const config = smallCatalog();
    delete config.catalog["big-seeing"];

    const decision = await resolvePipeline(
        makeExtracted(["TAG_CODER"], { tokens: 5000 }),
        config,
    );

    assertEquals(decision.tier, "refused");
    assertEquals(decision.route, "unmet:context");
    assertEquals(decision.model, null);
    assertEquals(decision.candidates, ["small-blind"]);
    assert(decision.refusal.includes("largest context window"));
});

//  ---------------------------------------------------------------------
//  Exhaustion — a model kept out of routing stays out
//  ---------------------------------------------------------------------
//  `held-back` is the largest model here and claims nothing: it has no
//  capabilities, no persona names it, and it is not the global
//  default. That is how a model is kept in the catalog for requests
//  that ask for it by name and for nothing else. The last resort once
//  chose among every catalog model, so a request too big for the
//  candidates reached it anyway.

function heldBackCatalog() {
    return makeConfig({
        global_default_model: "small-default",
        catalog: {
            "small-default": {
                name: "small-default",
                max_context: 100,
                capabilities: [],
            },
            "held-back": {
                name: "held-back",
                max_context: BIG_CONTEXT,
                capabilities: [],
            },
        },
        personas: {},
    });
}

Deno.test("exhaustion — a model kept out of routing is not picked", () => {
    const config = heldBackCatalog();
    const intent = { candidates: ["small-default"] };

    const result = selectModel(intent, 5000, config);

    assertEquals(result.model, null);
    assertEquals(result.exhausted, true);

    //  The decision records why the one model with room was passed
    //  over, beside the candidate that was too small.
    assertEquals(result.skipped, [
        { modelId: "small-default", reason: "context 100 < needed 5000" },
        {
            modelId: "held-back",
            reason: "large enough, but kept out of automatic routing: " +
                "no capabilities, and not a default model",
        },
    ]);

    //  The refusal does not say the catalog is too small. It is not.
    assert(result.refusal.includes("automatic routing may pick"));
    assert(result.refusal.includes("reachable by name only: 'held-back'"));
    assert(!result.refusal.includes("largest context window"));
});

Deno.test("exhaustion — a smaller model routing can reach wins", () => {
    const config = heldBackCatalog();

    config.catalog["mid-tagged"] = {
        name: "mid-tagged",
        max_context: 10000,
        capabilities: ["TAG_CODER"],
    };

    const intent = { candidates: ["small-default"] };
    const result = selectModel(intent, 5000, config);

    //  `held-back` is ten times larger and still not chosen.
    assertEquals(result.model, "mid-tagged");

    //  Nothing was refused, so the model passed over needs no reason.
    assertEquals(result.skipped.length, 1);
});

Deno.test("exhaustion — a persona's default model can be reached", () => {
    const config = heldBackCatalog();

    config.personas = { writer: { default_model: "held-back", tags: [] } };

    const intent = { candidates: ["small-default"] };
    const result = selectModel(intent, 5000, config);

    assertEquals(result.model, "held-back");
});

Deno.test("exhaustion — the global default can always be reached", () => {
    const config = heldBackCatalog();

    config.global_default_model = "held-back";

    const intent = { candidates: ["small-default"] };
    const result = selectModel(intent, 5000, config);

    assertEquals(result.model, "held-back");
});

//  A client route reaches one model for one client. It does not make
//  the model a fallback for everyone else.
Deno.test("exhaustion — a client route's model stays held back", () => {
    const config = heldBackCatalog();

    config.client_routes = { "grammar-check": "held-back" };

    const intent = { candidates: ["small-default"] };
    const result = selectModel(intent, 5000, config);

    assertEquals(result.model, null);
});

Deno.test("exhaustion — the pipeline's refusal keeps the reason", async () => {
    const config = heldBackCatalog();

    const decision = await resolvePipeline(
        makeExtracted([], { tokens: 5000 }),
        config,
    );

    assertEquals(decision.tier, "refused");
    assertEquals(decision.route, "unmet:context");
    assertEquals(decision.model, null);
    assertEquals(decision.exhausted, true);

    const heldBack = decision.skipped.find((s) => s.modelId === "held-back");

    assert(heldBack.reason.includes("kept out of automatic routing"));
    assert(decision.refusal.includes("'held-back'"));
});

Deno.test("exhaustion — a held-back model too small is not named", () => {
    const config = heldBackCatalog();

    config.catalog["held-back"].max_context = 200;

    const intent = { candidates: ["small-default"] };
    const result = selectModel(intent, 5000, config);

    assertEquals(result.model, null);
    assertEquals(result.skipped.length, 1);
    assert(result.refusal.includes("largest context window"));
    assert(!result.refusal.includes("held-back"));
});

//  ---------------------------------------------------------------------
//  Client routes — the config names one model for one client
//  ---------------------------------------------------------------------
//  A client such as a grammar checker sends text that is not about
//  the job: prose that talks about code is still a grammar check. The
//  route sits after Tier 1 and before Tier 2, and it never falls back:
//  a request its model cannot take is refused.

const CHECKER = { signature: "grammar-check" };

function routedConfig(modelId) {
    return makeConfig({ client_routes: { "grammar-check": modelId } });
}

//  An embedder that counts its calls, pointed at the coder exemplar so
//  Tier 3 would match if it ran.
function countingSemantic() {
    const semantic = makeSemantic(CODER_VECTOR);

    semantic.calls = 0;

    semantic.embed = () => {
        semantic.calls++;
        return Promise.resolve(CODER_VECTOR);
    };

    return semantic;
}

Deno.test("client route — the named client goes to its model", () => {
    const config = routedConfig("fallback-model");

    //  Code-shaped text, a background request, and plain prose. Tier 2
    //  would send the first two elsewhere.
    const tagSets = [["TAG_CODER", "TAG_MULTI_FILE"], ["TAG_BACKGROUND"], []];

    for (const tags of tagSets) {
        const intent = resolveIntent(makeExtracted(tags), config, CHECKER);

        assertEquals(intent.tier, "client", tags.join(","));
        assertEquals(intent.route, "client:grammar-check");
        assertEquals(intent.candidates, ["fallback-model"]);
    }
});

Deno.test("client route — a /command still wins", () => {
    const config = routedConfig("fallback-model");
    const extracted = makeExtracted([], { override: "coder" });

    const intent = resolveIntent(extracted, config, CHECKER);

    assertEquals(intent.tier, 1);
    assertEquals(intent.route, "override:coder");
    assertEquals(intent.candidates, ["generalist-coder"]);
});

Deno.test("client route — any other client is routed as before", () => {
    const config = routedConfig("fallback-model");
    const extracted = makeExtracted(["TAG_CODER", "TAG_MULTI_FILE"]);

    const other = resolveIntent(extracted, config, { signature: "curl" });
    const nobody = resolveIntent(extracted, config);

    assertEquals(other.tier, 2);
    assertEquals(other.candidates[0], "specialist");
    assertEquals(nobody.tier, 2);

    //  The miss names the signature it looked up, so a route keyed on
    //  the wrong one can be seen.
    const missed = other.abstentions.find((a) => a.tier === "client");
    const unnamed = nobody.abstentions.find((a) => a.tier === "client");

    assertEquals(missed.reason, "no client route for 'curl'");
    assertEquals(unnamed.reason, "no client was identified");
});

//  A signature comes from a header. `constructor` is a key every
//  plain object answers to, and it must not read as a route.
Deno.test("client route — only a key the config holds is a route", () => {
    const config = routedConfig("fallback-model");
    const client = { signature: "constructor" };

    const intent = resolveIntent(makeExtracted([]), config, client);

    assertEquals(intent.tier, "fallback");
});

Deno.test("client route — tiers 2 and 3 do not run", async () => {
    const config = routedConfig("fallback-model");
    const semantic = countingSemantic();

    //  No tags: without the route this prompt reaches Tier 3.
    const decision = await resolvePipeline(
        makeExtracted([]),
        config,
        semantic,
        CHECKER,
    );

    assertEquals(decision.tier, "client");
    assertEquals(decision.route, "client:grammar-check");
    assertEquals(decision.model, "fallback-model");
    assertEquals(decision.candidates, ["fallback-model"]);
    assertEquals(decision.semantic, null);
    assertEquals(decision.refusal, null);
    assertEquals(decision.exhausted, false);
    assertEquals(semantic.calls, 0);

    //  Tier 1 declined. Tiers 2 and 3 were never asked.
    assertEquals(decision.abstentions.map((a) => a.tier), [1]);
});

Deno.test("client route — the pipeline keeps a /command first", async () => {
    const config = routedConfig("fallback-model");

    const decision = await resolvePipeline(
        makeExtracted([], { override: "coder" }),
        config,
        null,
        CHECKER,
    );

    assertEquals(decision.tier, 1);
    assertEquals(decision.model, "generalist-coder");
});

Deno.test("client route — a model that can take it is used", async () => {
    const config = routedConfig("seeing-model");

    const decision = await resolvePipeline(
        makeExtracted(["TAG_VISION"]),
        config,
        null,
        CHECKER,
    );

    assertEquals(decision.tier, "client");
    assertEquals(decision.model, "seeing-model");
    assertEquals(decision.refusal, null);
});

//  `tiny-model` holds 100 tokens. Every other tier would move a
//  5,000-token request to a bigger model; the route refuses it.
Deno.test("client route — too small a model refuses, never moves", async () => {
    const config = routedConfig("tiny-model");
    const semantic = countingSemantic();

    const decision = await resolvePipeline(
        makeExtracted([], { tokens: 5000 }),
        config,
        semantic,
        CHECKER,
    );

    assertEquals(decision.tier, "refused");
    assertEquals(decision.route, "client:grammar-check");
    assertEquals(decision.model, null);
    assertEquals(decision.candidates, ["tiny-model"]);
    assertEquals(decision.exhausted, true);
    assertEquals(semantic.calls, 0);

    assertEquals(decision.skipped, [
        { modelId: "tiny-model", reason: "context 100 < needed 5000" },
    ]);

    //  The message names the line to change, the model and the sizes.
    assert(decision.refusal.includes("client_routes.grammar-check"));
    assert(decision.refusal.includes("'tiny-model'"));
    assert(decision.refusal.includes("about 5000 tokens"));
    assert(decision.refusal.includes("context window is 100"));
});

//  `fallback-model` claims neither requirement. `seeing-model` could
//  take the image, and the route must not hand it over.
Deno.test("client route — a missing requirement refuses", async () => {
    const config = routedConfig("fallback-model");

    const cases = [
        ["TAG_VISION", "images"],
        ["TAG_AUDIO", "audio"],
    ];

    for (const [tag, noun] of cases) {
        const decision = await resolvePipeline(
            makeExtracted([tag]),
            config,
            null,
            CHECKER,
        );

        assertEquals(decision.tier, "refused", tag);
        assertEquals(decision.route, "client:grammar-check", tag);
        assertEquals(decision.model, null, tag);
        assertEquals(decision.candidates, ["fallback-model"], tag);

        assertEquals(decision.skipped, [
            { modelId: "fallback-model", reason: `does not claim ${tag}` },
        ]);

        //  Not too small, so the chat route's "too small" warning,
        //  which reads this flag, stays quiet.
        assertEquals(decision.exhausted, false, tag);

        assert(decision.refusal.includes("client_routes.grammar-check"), tag);
        assert(decision.refusal.includes(`does not claim ${tag}`), tag);
        assert(decision.refusal.includes(`cannot handle ${noun}`), tag);
    }
});

Deno.test("client route — every problem is named at once", async () => {
    const config = routedConfig("tiny-model");

    const decision = await resolvePipeline(
        makeExtracted(["TAG_VISION"], { tokens: 5000 }),
        config,
        null,
        CHECKER,
    );

    assertEquals(decision.tier, "refused");
    assertEquals(decision.exhausted, true);

    assertEquals(
        decision.skipped[0].reason,
        "context 100 < needed 5000; does not claim TAG_VISION",
    );

    assert(decision.refusal.includes("context window is 100"));
    assert(decision.refusal.includes("cannot handle images"));
});

//  validateConfig refuses this config. One built without it must be
//  refused here too, not crash the request.
Deno.test("client route — a model outside the catalog refuses", async () => {
    const config = routedConfig("ghost-model");

    const decision = await resolvePipeline(
        makeExtracted([]),
        config,
        null,
        CHECKER,
    );

    assertEquals(decision.tier, "refused");
    assertEquals(decision.model, null);
    assert(decision.refusal.includes("'ghost-model' is not in the catalog"));
});

//  ---------------------------------------------------------------------
//  The fit check counts a model's own system_prefix
//  ---------------------------------------------------------------------
//  A model's `system_prefix` is sent with every request to it, so it
//  takes room in that model's window and in no other's. The check
//  once weighed every candidate with one number, worked out before
//  any model was picked: a request passed for a model it would
//  overflow by the length of that model's own prefix, and the row
//  then held an estimate above the window with no skip recorded.
//
//  `wordy` holds 150 tokens and its prefix takes 100 of them.

const WORDY_PREFIX = "Be brief. ".repeat(40);
const WORDY_PREFIX_TOKENS = 100;
const WORDY_CONTEXT = 150;

function prefixedConfig(overrides = {}) {
    return makeConfig({
        global_default_model: "roomy",
        catalog: {
            "wordy": {
                name: "wordy",
                max_context: WORDY_CONTEXT,
                capabilities: ["TAG_CODER"],
                system_prefix: WORDY_PREFIX,
            },
            "roomy": {
                name: "roomy",
                max_context: BIG_CONTEXT,
                capabilities: [],
            },
        },
        personas: {},
        ...overrides,
    });
}

Deno.test("prefix fit — the fixture's prefix is 100 tokens", () => {
    assertEquals(
        estimatePrefixTokens(prefixedConfig(), "wordy"),
        WORDY_PREFIX_TOKENS,
    );
});

//  60 tokens fit in 150. With the 100 the model's own prefix adds,
//  they do not.
Deno.test("prefix fit — a model too small with its prefix is skipped", () => {
    const config = prefixedConfig();
    const intent = { candidates: ["wordy"] };

    const result = selectModel(intent, 60, config);

    assertEquals(result.model, "roomy");
    assertEquals(result.exhausted, true);
    assertEquals(result.skipped, [
        { modelId: "wordy", reason: "context 150 < needed 160" },
    ]);
});

//  The chat and explain routes add the picked model's prefix to the
//  estimate the row holds, with the two functions used here. That sum
//  has to be the number the check weighed for the same model: a
//  window of exactly that size takes the request, and one token less
//  does not. Counted twice, the first of these would be skipped.
Deno.test("prefix fit — the size weighed is the row's size", async () => {
    const config = prefixedConfig();
    const extracted = makeExtracted(["TAG_CODER"], { tokens: 50 });

    const decision = await resolvePipeline(extracted, config);

    const onTheRow = withAddedTokens(
        extracted,
        estimatePrefixTokens(config, decision.model),
    ).metrics.estimatedTokens;

    assertEquals(decision.model, "wordy");
    assertEquals(decision.skipped, []);
    assertEquals(onTheRow, WORDY_CONTEXT);

    const oneMore = await resolvePipeline(
        makeExtracted(["TAG_CODER"], { tokens: 51 }),
        config,
    );

    assertEquals(oneMore.model, "roomy");
    assertEquals(oneMore.skipped, [
        { modelId: "wordy", reason: `context 150 < needed ${onTheRow + 1}` },
    ]);
});

//  A model with no prefix is weighed as it always was.
Deno.test("prefix fit — a model with no prefix is charged nothing", () => {
    const config = prefixedConfig();
    const intent = { candidates: ["roomy"] };

    assertEquals(selectModel(intent, BIG_CONTEXT, config), {
        model: "roomy",
        skipped: [],
    });
});

//  The last resort asks the same question of the global default and
//  of every model it may fall back to.
Deno.test("prefix fit — the last resort counts the prefix too", () => {
    const config = prefixedConfig({ global_default_model: "wordy" });

    config.catalog["tiny-coder"] = {
        name: "tiny-coder",
        max_context: 100,
        capabilities: ["TAG_CODER"],
    };

    const intent = { candidates: ["tiny-coder"] };

    //  120 tokens: too many for `tiny-coder`, and for the default once
    //  its prefix is on them. `roomy` claims nothing and no persona
    //  names it, so with `wordy` as the default it is held back.
    const refused = selectModel(intent, 120, config);

    assertEquals(refused.model, null);

    config.catalog.roomy.capabilities = ["TAG_DATA"];

    const moved = selectModel(intent, 120, config);

    assertEquals(moved.model, "roomy");
    assertEquals(moved.exhausted, true);
});

//  A refusal that gave only the request's size and the largest window
//  would read as a mistake here: 60 tokens, and a window of 150.
Deno.test("prefix fit — a refusal says the prefix is why", () => {
    const config = prefixedConfig({ global_default_model: "wordy" });

    delete config.catalog.roomy;

    const result = selectModel({ candidates: ["wordy"] }, 60, config);

    assertEquals(result.model, null);
    assertEquals(result.skipped, [
        { modelId: "wordy", reason: "context 150 < needed 160" },
    ]);

    assertEquals(
        result.refusal,
        "No model in this Saxby catalog fits a request of about 60 " +
            "tokens. The largest context window in the catalog is 150. " +
            "A model's own system_prefix is counted with the request, " +
            "which makes it about 160 tokens for 'wordy'.",
    );
});

//  With no prefix in the way the refusal is word for word what it was.
Deno.test("prefix fit — a refusal without one says nothing of it", () => {
    const config = prefixedConfig({ global_default_model: "wordy" });

    delete config.catalog.roomy;

    const result = selectModel({ candidates: ["wordy"] }, 5000, config);

    assertEquals(
        result.refusal,
        "No model in this Saxby catalog fits a request of about 5000 " +
            "tokens. The largest context window in the catalog is 150.",
    );
});

//  The added sentence is for a model its prefix ALONE ruled out. A
//  model that cannot see the image was never going to take the
//  request, and naming its prefix as the reason would send whoever
//  reads the refusal to shorten a prefix that is not in the way.
Deno.test("prefix fit — a model short a requirement is not named", () => {
    const config = prefixedConfig({ global_default_model: "wordy" });

    delete config.catalog.roomy;

    const result = selectModel({ candidates: [] }, 60, config, [
        "TAG_VISION",
    ]);

    assertEquals(
        result.refusal,
        "No model in this Saxby catalog fits a request of about 60 " +
            "tokens and claims TAG_VISION. The largest context window " +
            "in the catalog is 150.",
    );
});

//  Two models ruled out by their prefixes are named in name order,
//  whichever the catalog lists first. Catalog key order must never
//  change what Saxby says, any more than what it picks.
Deno.test("prefix fit — the models named do not follow key order", () => {
    const wordy = {
        max_context: WORDY_CONTEXT,
        capabilities: ["TAG_CODER"],
        system_prefix: WORDY_PREFIX,
    };

    const orders = [["alpha", "zeta"], ["zeta", "alpha"]];

    for (const order of orders) {
        const catalog = {};

        for (const name of order) {
            catalog[name] = { name, ...wordy };
        }

        const config = prefixedConfig({
            global_default_model: "alpha",
            catalog,
        });

        const result = selectModel({ candidates: [] }, 60, config);

        assertEquals(
            result.refusal,
            "No model in this Saxby catalog fits a request of about 60 " +
                "tokens. The largest context window in the catalog is " +
                "150. A model's own system_prefix is counted with the " +
                "request, which makes it about 160 tokens for 'alpha', " +
                "about 160 tokens for 'zeta'.",
            order.join(),
        );
    }
});

//  A model kept out of routing is named as large enough only when it
//  is, prefix and all.
Deno.test("prefix fit — a held-back model is sized with its prefix", () => {
    const config = prefixedConfig({ global_default_model: "small-default" });

    config.catalog = {
        "small-default": { name: "small-default", max_context: 40 },
        "held-back": {
            name: "held-back",
            max_context: WORDY_CONTEXT,
            system_prefix: WORDY_PREFIX,
        },
    };

    const intent = { candidates: ["small-default"] };

    const fits = selectModel(intent, 50, config);

    assert(fits.refusal.includes("reachable by name only: 'held-back'"));

    const tooBig = selectModel(intent, 60, config);

    assert(!tooBig.refusal.includes("reachable by name only"));
    assert(tooBig.refusal.includes("about 160 tokens for 'held-back'"));
});

//  A client route has one model and no fallback, so the prefix turns
//  a request that fit into a refusal that names both sizes.
Deno.test("prefix fit — a client route is refused for it", async () => {
    const config = prefixedConfig({
        client_routes: { "grammar-check": "wordy" },
    });

    const fits = await resolvePipeline(
        makeExtracted([], { tokens: 50 }),
        config,
        null,
        CHECKER,
    );

    assertEquals(fits.model, "wordy");

    const decision = await resolvePipeline(
        makeExtracted([], { tokens: 60 }),
        config,
        null,
        CHECKER,
    );

    assertEquals(decision.tier, "refused");
    assertEquals(decision.route, "client:grammar-check");
    assertEquals(decision.model, null);
    assertEquals(decision.exhausted, true);

    assertEquals(decision.skipped, [
        { modelId: "wordy", reason: "context 150 < needed 160" },
    ]);

    assert(decision.refusal.includes("client_routes.grammar-check"));

    assert(
        decision.refusal.includes(
            "This request is about 160 tokens with that model's " +
                "system_prefix, and that model's context window is 150.",
        ),
    );
});

//  ---------------------------------------------------------------------
//  Names every object answers to
//  ---------------------------------------------------------------------
//  `catalog` and `personas` are plain objects, and a name such as
//  `constructor` or `toString` is a key every one of them answers to.
//  Read as a plain property, such a name passed for a model with no
//  context limit, or for a persona with no model. validateConfig and
//  extractIntent keep these names out; the reads here hold on their
//  own, for a config or a request built some other way.

const BUILT_INS = ["constructor", "toString", "hasOwnProperty", "valueOf"];

Deno.test("own keys — a built-in's name is not a catalog model", () => {
    const config = makeConfig();

    for (const name of BUILT_INS) {
        const intent = { candidates: [name, "generalist-coder"] };
        const result = selectModel(intent, 10, config);

        assertEquals(result.model, "generalist-coder", name);

        assertEquals(result.skipped, [
            { modelId: name, reason: "not in catalog" },
        ], name);
    }
});

Deno.test("own keys — a built-in's name is not the global default", () => {
    for (const name of BUILT_INS) {
        const config = makeConfig({ global_default_model: name });
        const result = selectModel(
            { candidates: ["tiny-model"] },
            5000,
            config,
        );

        assert(result.model !== name, name);
        assert(Object.hasOwn(config.catalog, result.model), name);
    }
});

Deno.test("own keys — a built-in's name is not a persona", () => {
    const config = makeConfig();
    const extracted = makeExtracted([], { override: "constructor" });

    const intent = resolveIntent(extracted, config);

    assertEquals(intent.tier, "fallback");
    assertEquals(intent.candidates, ["fallback-model"]);

    const tier1 = intent.abstentions.find((a) => a.tier === 1);

    assertEquals(tier1.reason, "/constructor names no persona");
});

//  Tier 3's labels come from the vector cache, which can outlive the
//  persona they were cached for.
Deno.test("own keys — a cached label is no persona by its name", async () => {
    const config = makeConfig();
    const semantic = makeSemantic(CODER_VECTOR);

    semantic.candidates = [
        { label: "constructor", exemplar: "refactor", vector: CODER_VECTOR },
    ];

    const decision = await resolvePipeline(
        makeExtracted([]),
        config,
        semantic,
    );

    assertEquals(decision.tier, "fallback");
    assertEquals(decision.model, "fallback-model");
    assertEquals(decision.exhausted, false);

    const tier3 = decision.abstentions.find((a) => a.tier === 3);

    assert(tier3.reason.includes("'constructor' no longer exists"));
});

Deno.test("own keys — a route to a built-in's name refuses", async () => {
    for (const name of BUILT_INS) {
        const decision = await resolvePipeline(
            makeExtracted([]),
            routedConfig(name),
            null,
            CHECKER,
        );

        assertEquals(decision.tier, "refused", name);
        assertEquals(decision.model, null, name);
        assert(decision.refusal.includes("is not in the catalog"), name);
    }
});
