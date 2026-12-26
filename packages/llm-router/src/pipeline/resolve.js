//  =====================================================================
//  Routing gauntlet
//  =====================================================================
//  Two phases, deliberately separate:
//
//    resolveIntent(extracted, config)  -> ordered candidate models
//    selectModel(intent, tokens, …)    -> one concrete model id
//
//  Tiers 1 and 2 are synchronous and cost microseconds. Tier 3 makes
//  ONE network call, so it runs only when the cheap tiers abstain —
//  which is why resolveIntent stays sync and the semantic step sits
//  outside it. The fast path never awaits anything.
//
//  EVERY abstention records a reason, and Tier 3 records its score
//  EVEN WHEN IT LOSES. A rejected 0.58 is the single most useful
//  number for tuning the threshold later; throwing it away would
//  leave the threshold a permanent guess.
//
//  A client route (`client_routes` in the config) sits between tiers
//  1 and 2. It names one model for one client, so tiers 2 and 3 never
//  run for that request and selectModel's last resort is never asked:
//  the model takes the request, or the request is refused.
//
//  A model that claims no capabilities, that no persona names and
//  that is not the global default is in the catalog to be asked for
//  by name. No tier proposes it, and the last resort does not either
//  (mayRouteAutomatically).
//
//  The fit check weighs a request as each model would receive it.
//  The estimate it is given is the request as it came, with the time
//  note when that is on. A model's own `system_prefix` is sent to that
//  model and no other, so each model is charged its own (neededFor).
//  Through v0.9.10 no model was: a request passed for a model it
//  would overflow by the length of that model's prefix.

import { bestMatch, normalize } from "../semantic/vector.js";
import { embedOne } from "../semantic/embed.js";
import { estimatePrefixTokens } from "./added-weight.js";

//  Requirements are filters, not scores: a model that cannot see is
//  not a worse choice for an image, it is a broken one.
const REQUIREMENT_TAGS = ["TAG_VISION", "TAG_AUDIO"];

//  What a requirement is about, for the refusal a client reads.
const REQUIREMENT_NOUNS = {
    TAG_VISION: "images",
    TAG_AUDIO: "audio",
};

//  A client route's tier, and the start of its route, as the decision
//  log stores them: tier `client`, route `client:<signature>`. Values
//  of their own, so these rows are a GROUP BY apart from tiers 1 to 3
//  and from `bypass` and `raw`.
const TIER_CLIENT = "client";
const ROUTE_CLIENT_PREFIX = "client:";

//  Why the last resort passed over a model with room for the request,
//  as the decision records it.
const HELD_BACK_REASON = "large enough, but kept out of automatic " +
    "routing: no capabilities, and not a default model";

//  Why Tier 3 did not run for a request that reached it, as the
//  decision records it. Two cases, and a reader must be able to tell
//  them apart: a config that asks for no Tier 3, and a config that
//  asks for one while saxbyd runs none. The second happens when the
//  decision log could not be opened, when no persona has an exemplar,
//  or when the embedder did not answer at boot or at a reload. The
//  resolver is handed the Tier 3 state and not why it is missing, so
//  the reason cannot name which. saxbyd prints that when it happens
//  (main.js and config/reload.js), and the reason points there.
//  Both cases once recorded the first text.
const TIER3_NOT_CONFIGURED = "semantic not configured";
const TIER3_NOT_RUNNING = "semantic configured but not running; see " +
    "saxbyd's output from boot or the last reload";

/**
 * The catalog's entry for a model, or null.
 *
 * Read as an own key only, like every lookup in this file.
 * `constructor` and `toString` are keys every plain object answers
 * to: read as a plain property, such a name passed for a model with
 * no context limit and no capabilities. validateConfig refuses a
 * config that names a model its catalog does not hold, and this
 * holds for a config built another way.
 */
function findModel(modelId, config) {
    if (!Object.hasOwn(config.catalog, modelId)) {
        return null;
    }

    return config.catalog[modelId];
}

/**
 * The config's persona of that name, or null. An own key only, for
 * the reason findModel gives: the name is a /command's word, or a
 * label from Tier 3's vector cache.
 */
function findPersona(name, config) {
    if (!name) {
        return null;
    }

    if (!Object.hasOwn(config.personas, name)) {
        return null;
    }

    return config.personas[name];
}

/**
 * Every model named as a persona's default. Used to break scoring
 * ties toward the model the user explicitly chose for that role.
 */
function collectPersonaDefaults(personas) {
    const defaults = new Set();

    for (const persona of Object.values(personas)) {
        if (!persona.default_model) {
            continue;
        }

        defaults.add(persona.default_model);
    }

    return defaults;
}

/**
 * Orders two equally-scoring models deterministically.
 *
 * Without this, ties fell to catalog key order — meaning routing
 * changed when someone reordered their config file.
 */
function compareCandidates(a, b, personaDefaults) {
    if (b.score !== a.score) {
        return b.score - a.score;
    }

    const aPreferred = personaDefaults.has(a.modelId) ? 1 : 0;
    const bPreferred = personaDefaults.has(b.modelId) ? 1 : 0;

    if (bPreferred !== aPreferred) {
        return bPreferred - aPreferred;
    }

    return a.modelId.localeCompare(b.modelId);
}

/**
 * The requirement tags present in a prompt's tags.
 */
function requiredTags(tags) {
    return REQUIREMENT_TAGS.filter((tag) => tags.includes(tag));
}

/**
 * True when a capability list covers every required tag.
 */
function meetsRequirements(capabilities, required) {
    for (const requirement of required) {
        if (!capabilities.includes(requirement)) {
            return false;
        }
    }

    return true;
}

/**
 * Scores catalog models by how many of the prompt's tags they claim.
 * A model missing a required capability is removed, not scored down.
 */
function scoreCatalogByTags(tags, config) {
    const personaDefaults = collectPersonaDefaults(config.personas);
    const required = requiredTags(tags);
    const scored = [];

    for (const [modelId, model] of Object.entries(config.catalog)) {
        const capabilities = model.capabilities || [];

        if (capabilities.length === 0) {
            continue;
        }

        if (!meetsRequirements(capabilities, required)) {
            continue;
        }

        let overlap = 0;

        for (const tag of tags) {
            if (!capabilities.includes(tag)) {
                continue;
            }

            overlap++;
        }

        if (overlap === 0) {
            continue;
        }

        scored.push({ modelId, score: overlap });
    }

    scored.sort((a, b) => compareCandidates(a, b, personaDefaults));

    return scored;
}

/**
 * Scores personas by tag overlap, for configs that route by persona
 * rather than by per-model capability.
 *
 * Requirements hold here too: a persona whose default_model lacks a
 * required capability is skipped. Before this, an audio prompt that
 * also carried TAG_CODER reached the coder persona's deaf model.
 */
function scorePersonasByTags(tags, config) {
    const required = requiredTags(tags);
    const scored = [];

    for (const [name, persona] of Object.entries(config.personas)) {
        const owned = persona.tags || [];

        if (owned.length === 0) {
            continue;
        }

        const model = findModel(persona.default_model, config);
        const capabilities = model?.capabilities || [];

        if (!meetsRequirements(capabilities, required)) {
            continue;
        }

        let overlap = 0;

        for (const tag of tags) {
            if (!owned.includes(tag)) {
                continue;
            }

            overlap++;
        }

        if (overlap === 0) {
            continue;
        }

        scored.push({ name, persona, score: overlap });
    }

    scored.sort((a, b) => {
        if (b.score !== a.score) {
            return b.score - a.score;
        }

        return a.name.localeCompare(b.name);
    });

    return scored;
}

/**
 * Why Tier 2 found nothing. A missing requirement is named outright:
 * "nothing can see this image" is a different problem from "the
 * catalog has no capabilities set".
 */
function describeTier2Miss(tags) {
    const required = requiredTags(tags);

    if (required.length > 0) {
        return {
            tier: 2,
            reason: `no catalog model claims required ` +
                `[${required.join(",")}] — nothing here can serve it`,
        };
    }

    return {
        tier: 2,
        reason: `tags [${tags.join(",")}] matched no catalog ` +
            `capability and no persona tags — check that catalog ` +
            `entries have 'capabilities' set`,
    };
}

/**
 * Why Tier 1 did not answer. extractIntent names an override only
 * for a persona the config holds, so the second reason is for a
 * caller that built `extracted` some other way.
 */
function describeTier1Miss(override) {
    if (!override) {
        return { tier: 1, reason: "no /command or explicit model" };
    }

    return { tier: 1, reason: `/${override} names no persona` };
}

/**
 * The catalog model the config routes this client to, or null.
 *
 * Read as an own key only. The signature comes from a header, and
 * `constructor` is a key every plain object answers to.
 */
function findClientRoute(client, config) {
    if (!client) {
        return null;
    }

    const routes = config.client_routes || {};

    if (!Object.hasOwn(routes, client.signature)) {
        return null;
    }

    return routes[client.signature];
}

/**
 * Why no client route applied. The signature is named, so a route
 * keyed on the wrong one shows in explain instead of passing for
 * routing as usual.
 */
function describeClientRouteMiss(client) {
    if (!client) {
        return { tier: TIER_CLIENT, reason: "no client was identified" };
    }

    return {
        tier: TIER_CLIENT,
        reason: `no client route for '${client.signature}'`,
    };
}

/**
 * Phase 1 — tiers 1 and 2, with the client route between them.
 * Synchronous by design.
 *
 * @param {Object} extracted - What extractIntent read from the body.
 * @param {Object} config
 * @param {{signature: string} | null} client - The caller, as
 *     identifyClient names it. Null when the caller is not known, and
 *     then no client route applies.
 * @returns {{tier, route, candidates, scores, abstentions}}
 */
export function resolveIntent(extracted, config, client = null) {
    const abstentions = [];

    //  ---- TIER 1: explicit override ---------------------------------
    const overridden = findPersona(extracted.override, config);

    if (overridden !== null) {
        return {
            tier: 1,
            route: `override:${extracted.override}`,
            candidates: [overridden.default_model],
            scores: [],
            abstentions,
        };
    }

    abstentions.push(describeTier1Miss(extracted.override));

    //  ---- CLIENT ROUTE: the config names this client's model --------
    //  After Tier 1, so what the request itself says still wins.
    //  Before Tier 2, so the text is never read for intent: from a
    //  client such as a grammar checker, the text says nothing about
    //  the job.
    const routedModel = findClientRoute(client, config);

    if (routedModel !== null) {
        return {
            tier: TIER_CLIENT,
            route: `${ROUTE_CLIENT_PREFIX}${client.signature}`,
            candidates: [routedModel],
            scores: [],
            abstentions,
        };
    }

    abstentions.push(describeClientRouteMiss(client));

    //  ---- TIER 2: structural tags -----------------------------------
    if (extracted.tags.length === 0) {
        abstentions.push({
            tier: 2,
            reason: "no structural features detected",
        });
    }

    if (extracted.tags.length > 0) {
        const byModel = scoreCatalogByTags(extracted.tags, config);

        if (byModel.length > 0) {
            return {
                tier: 2,
                route: `tags:[${extracted.tags.join(",")}]`,
                candidates: byModel.map((s) => s.modelId),
                scores: byModel,
                abstentions,
            };
        }

        const byPersona = scorePersonasByTags(extracted.tags, config);

        if (byPersona.length > 0) {
            const best = byPersona[0];

            return {
                tier: 2,
                route: `persona:${best.name}`,
                candidates: [best.persona.default_model],
                scores: [],
                abstentions,
            };
        }

        abstentions.push(describeTier2Miss(extracted.tags));
    }

    return {
        tier: "fallback",
        route: "global_default",
        candidates: [config.global_default_model],
        scores: [],
        abstentions,
    };
}

/**
 * Why Tier 3 is off, for a request that reached it and found no
 * Tier 3 state. The config says which of the two cases this is: with
 * no `semantic` block nobody asked for Tier 3, and with one it was
 * asked for and is not running.
 */
function describeTier3Off(config) {
    if (!config.semantic) {
        return TIER3_NOT_CONFIGURED;
    }

    return TIER3_NOT_RUNNING;
}

/**
 * Tier 3 — semantic similarity against cached persona exemplars.
 *
 * Never throws. A missing, slow or broken embedder must cost a
 * fallback, never a failed request: observability and cleverness are
 * both optional, routing is not.
 *
 * @returns {{matched, label, score, margin, runnerUp, exemplar,
 *            model, dim, error}}
 */
async function resolveSemantic(extracted, semantic) {
    const { profile, candidates, upstreamUrl } = semantic;

    const empty = {
        matched: false,
        label: null,
        score: null,
        margin: null,
        runnerUp: null,
        exemplar: null,
        model: profile.model,
        dim: profile.dim ?? null,
        error: null,
    };

    if (candidates.length === 0) {
        return { ...empty, error: "no exemplars cached" };
    }

    const prompt = extracted.cleanPrompt.trim();

    if (prompt.length === 0) {
        return { ...empty, error: "empty prompt" };
    }
    //  Injectable so Tier 3 can be unit-tested without a network
    //  call or a running embedder. main.js never sets it.
    const embed = semantic.embed || embedOne;

    let raw;

    try {
        raw = await embed(prompt, profile, upstreamUrl);
    } catch (err) {
        return { ...empty, error: err.message };
    }

    let match;

    try {
        match = bestMatch(normalize(raw), candidates);
    } catch (err) {
        //  Dimension mismatch: cached vectors came from a different
        //  model than the one now answering.
        return { ...empty, error: err.message };
    }

    return {
        matched: match.score >= profile.threshold,
        label: match.label,
        score: match.score,
        margin: match.margin,
        runnerUp: match.runnerUp,
        exemplar: match.exemplar,
        model: profile.model,
        dim: raw.length,
        error: null,
    };
}

/**
 * Phase 2 — which concrete model fits this prompt's weight?
 */
/**
 * The size of a request as one model would receive it: the estimate,
 * plus that model's own `system_prefix`. Every place a context window
 * is compared with a size compares it with this.
 *
 * The prefix is sized by the function the chat and explain routes
 * use to add the picked model's prefix to the estimate the row
 * holds, so for the model that is picked this is the row's number.
 * Those routes hand in an estimate with no prefix on it. One that
 * came in with a prefix already added would be charged it twice.
 *
 * @param {string} modelId - a catalog key
 * @param {number} estimatedTokens - the request, before any prefix
 * @param {Object} config
 * @returns {number} whole tokens
 */
function neededFor(modelId, estimatedTokens, config) {
    return estimatedTokens + estimatePrefixTokens(config, modelId);
}

/**
 * True when a model can take the request at all: it fits the payload
 * with the model's own prefix, and meets every requirement.
 */
function canServe(modelId, estimatedTokens, required, config) {
    const model = findModel(modelId, config);

    if (model === null) {
        return false;
    }

    if (model.max_context < neededFor(modelId, estimatedTokens, config)) {
        return false;
    }

    return meetsRequirements(model.capabilities || [], required);
}

/**
 * True when automatic routing may pick this model.
 *
 * It asks what the config claims for the model, three ways: it has
 * any entry in `capabilities`, a persona names it as `default_model`,
 * or it is the global default. A model with none of the three is in
 * the catalog to be asked for by name: as `saxby/<model>`, as a raw
 * model name, or for one client by a client route. Nothing automatic
 * may hand a request to it.
 *
 * It does not ask whether a tier would propose the model for this
 * request. A model whose only tag is one the extractor never emits,
 * or TAG_VISION on a request with no image, is claimed, and so it
 * passes.
 *
 * This is the ONE place that question is answered. The last resort
 * asks it, so running out of candidates cannot reach a model the
 * config leaves unclaimed.
 */
function mayRouteAutomatically(modelId, config) {
    const model = findModel(modelId, config);

    if (model === null) {
        return false;
    }

    if (modelId === config.global_default_model) {
        return true;
    }

    const capabilities = model.capabilities || [];

    if (capabilities.length > 0) {
        return true;
    }

    return collectPersonaDefaults(config.personas).has(modelId);
}

/**
 * The model to use once every candidate was skipped, or null.
 *
 * The global default if it can serve the request; otherwise the
 * capable model with the largest context window, for the most
 * headroom. Before this, exhaustion returned the global default
 * unconditionally — even when it had just been skipped as too small,
 * or could not see the image the request carried.
 *
 * Only a model automatic routing may pick is considered. This once
 * chose among every catalog model, so a request too big for its
 * candidates reached a model the config kept out of routing.
 */
function lastResort(estimatedTokens, required, config) {
    const preferred = config.global_default_model;

    if (canServe(preferred, estimatedTokens, required, config)) {
        return preferred;
    }

    const usable = Object.entries(config.catalog)
        .filter(([modelId]) => mayRouteAutomatically(modelId, config))
        .filter(([modelId]) =>
            canServe(modelId, estimatedTokens, required, config)
        )
        .sort(([aId, a], [bId, b]) =>
            b.max_context - a.max_context || aId.localeCompare(bId)
        );

    if (usable.length === 0) {
        return null;
    }

    return usable[0][0];
}

/**
 * The models that could take the request and that automatic routing
 * may not pick, by name. When the last resort finds nothing, these
 * are why: the catalog had room, and the config keeps it for requests
 * that ask by name.
 * @returns {string[]}
 */
function listHeldBack(estimatedTokens, required, config) {
    return Object.entries(config.catalog)
        .filter(([modelId]) => !mayRouteAutomatically(modelId, config))
        .filter(([modelId]) =>
            canServe(modelId, estimatedTokens, required, config)
        )
        .map(([modelId]) => modelId)
        .sort((a, b) => a.localeCompare(b));
}

/**
 * The models that only their own `system_prefix` rules out: each has
 * room for the request as it came and meets every requirement, and
 * is too small once its prefix is counted. Each comes with the size
 * it was weighed at, by name.
 * @returns {Array<{ modelId: string, needed: number }>}
 */
function listOverByPrefix(estimatedTokens, required, config) {
    const found = [];

    for (const [modelId, model] of Object.entries(config.catalog)) {
        const needed = neededFor(modelId, estimatedTokens, config);

        //  The two comparisons the fit check itself makes, so a model
        //  is named here only when the check turned it down.
        const tooSmallAsItCame = model.max_context < estimatedTokens;
        const tooSmallWithPrefix = model.max_context < needed;

        if (tooSmallAsItCame) {
            continue;
        }

        if (!tooSmallWithPrefix) {
            continue;
        }

        if (!meetsRequirements(model.capabilities || [], required)) {
            continue;
        }

        found.push({ modelId, needed });
    }

    found.sort((a, b) => a.modelId.localeCompare(b.modelId));

    return found;
}

/**
 * The sentence a refusal ends with when a prefix ruled a model out,
 * or nothing. Without it the refusal gives the request's size beside
 * a window that is larger, and reads as a mistake.
 * @returns {string}
 */
function describeOverByPrefix(estimatedTokens, required, config) {
    const over = listOverByPrefix(estimatedTokens, required, config);

    if (over.length === 0) {
        return "";
    }

    const sizes = over
        .map((entry) => `about ${entry.needed} tokens for '${entry.modelId}'`)
        .join(", ");

    return ` A model's own system_prefix is counted with the request, ` +
        `which makes it ${sizes}.`;
}

/**
 * What a client reads when no model routing may pick can take the
 * request. With a model held back that could have, the catalog is not
 * too small, and the message says what is true instead: the model is
 * named, with why routing did not use it.
 */
function describeNoFit(estimatedTokens, required, config, heldBack) {
    const needs = required.length > 0
        ? ` and claims ${required.join(" and ")}`
        : "";

    //  The size named is the request before any prefix: there is no
    //  one model here to name a prefix of. A model its prefix alone
    //  ruled out is named after, with the size it was weighed at.
    const overByPrefix = describeOverByPrefix(
        estimatedTokens,
        required,
        config,
    );

    if (heldBack.length > 0) {
        const names = heldBack.map((modelId) => `'${modelId}'`).join(", ");

        return `No model that automatic routing may pick fits a ` +
            `request of about ${estimatedTokens} tokens${needs}. Large ` +
            `enough, but reachable by name only: ${names}. A model ` +
            `with no capabilities that is not a default model is kept ` +
            `out of automatic routing.${overByPrefix}`;
    }

    const largest = Math.max(
        ...Object.values(config.catalog).map((model) => model.max_context),
    );

    return `No model in this Saxby catalog fits a request of about ` +
        `${estimatedTokens} tokens${needs}. The largest context ` +
        `window in the catalog is ${largest}.${overByPrefix}`;
}

/**
 * Picks the first candidate that fits, falling back to a last resort
 * that can still serve the request, or refusing when no model routing
 * may pick can.
 *
 * `skipped` names every model that was considered and turned down,
 * each with its reason: the candidates, and on a refusal any model
 * with room that the last resort may not pick. A reason for size
 * gives the size that candidate was weighed at, its own prefix
 * included.
 * @param {number} estimatedTokens - The request, with no model's
 *     `system_prefix` on it. Each model is charged its own here.
 * @param {string[]} required - Requirement tags the model must meet.
 */
export function selectModel(intent, estimatedTokens, config, required = []) {
    const skipped = [];

    for (const modelId of intent.candidates) {
        const model = findModel(modelId, config);

        if (!model) {
            skipped.push({ modelId, reason: "not in catalog" });
            continue;
        }

        const needed = neededFor(modelId, estimatedTokens, config);

        if (model.max_context < needed) {
            skipped.push({
                modelId,
                reason: `context ${model.max_context} < needed ${needed}`,
            });
            continue;
        }

        return { model: modelId, skipped };
    }

    const fallback = lastResort(estimatedTokens, required, config);

    if (fallback) {
        return { model: fallback, skipped, exhausted: true };
    }

    //  Nothing routing may pick can take it. A model that could, and
    //  is kept for requests by name, is recorded with that reason, so
    //  the refusal never reads as a catalog with no room.
    const heldBack = listHeldBack(estimatedTokens, required, config);

    for (const modelId of heldBack) {
        skipped.push({ modelId, reason: HELD_BACK_REASON });
    }

    return {
        model: null,
        skipped,
        exhausted: true,
        refusal: describeNoFit(estimatedTokens, required, config, heldBack),
    };
}

/**
 * Required tags that no catalog model claims. When this is not empty,
 * nothing in the catalog can serve the request.
 */
function unmetRequirements(tags, config) {
    const models = Object.values(config.catalog);

    return requiredTags(tags).filter((tag) =>
        !models.some((model) => (model.capabilities || []).includes(tag))
    );
}

function describeRefusal(unmet) {
    const nouns = unmet.map((tag) => REQUIREMENT_NOUNS[tag]).join(" or ");
    const tags = unmet.join(" or ");

    return `No model in this Saxby catalog claims ${tags}, so nothing ` +
        `here can handle ${nouns}. Add ${unmet.join(" and ")} to the ` +
        `capabilities of a model that can.`;
}

/**
 * A refused decision. `skipped` lists the models that were considered
 * and rejected: the candidates, and any model the last resort had to
 * pass over. A refusal before any were tried lists none, so the
 * decision never names a model that was not considered.
 */
function refuse(intent, extracted, route, refusal, skipped = []) {
    return {
        tier: "refused",
        route,
        model: null,
        candidates: skipped.map((entry) => entry.modelId),
        scores: [],
        abstentions: intent.abstentions,
        skipped,
        exhausted: skipped.length > 0,
        prompt: extracted.cleanPrompt,
        semantic: null,
        refusal,
    };
}

/**
 * What stops a client route's model from taking a request: the two
 * checks every routed request gets, the payload's size and the
 * required capabilities. `reasons` are the short lines the decision
 * records, `sentences` the same facts for the client to read, and
 * both are empty when the model can take it.
 *
 * The size is the request with this model's own `system_prefix`, and
 * the sentence says so when the model has one: the route has one
 * model, so there is one prefix to name.
 *
 * validateConfig refuses a route to a model outside the catalog. The
 * first guard is for a config built some other way, so it is refused
 * here instead of crashing the request.
 */
function describeClientRouteProblems(modelId, tokens, required, config) {
    const model = findModel(modelId, config);

    if (!model) {
        return {
            reasons: ["not in catalog"],
            sentences: [`'${modelId}' is not in the catalog.`],
            tooSmall: false,
        };
    }

    const reasons = [];
    const sentences = [];

    const needed = neededFor(modelId, tokens, config);
    const tooSmall = model.max_context < needed;

    if (tooSmall) {
        const withPrefix = needed > tokens
            ? " with that model's system_prefix"
            : "";

        reasons.push(`context ${model.max_context} < needed ${needed}`);

        sentences.push(
            `This request is about ${needed} tokens${withPrefix}, and ` +
                `that model's context window is ${model.max_context}.`,
        );
    }

    const capabilities = model.capabilities || [];
    const missing = required.filter((tag) => !capabilities.includes(tag));

    if (missing.length > 0) {
        const nouns = missing.map((tag) => REQUIREMENT_NOUNS[tag]);

        reasons.push(`does not claim ${missing.join(",")}`);

        sentences.push(
            `That model does not claim ${missing.join(" or ")}, so it ` +
                `cannot handle ${nouns.join(" or ")}.`,
        );
    }

    return { reasons, sentences, tooSmall };
}

/**
 * Decides a request a client route claimed.
 *
 * The route names one model, so there is no next candidate and no
 * last resort: the model takes the request, or the request is refused
 * with the config line named. selectModel is not used, because on a
 * miss it moves the request to another model, and a quiet move is the
 * misroute a client route exists to stop.
 */
function resolveClientRoute(intent, extracted, config, client) {
    const modelId = intent.candidates[0];

    const problems = describeClientRouteProblems(
        modelId,
        extracted.metrics.estimatedTokens,
        requiredTags(extracted.tags),
        config,
    );

    if (problems.reasons.length === 0) {
        return {
            tier: intent.tier,
            route: intent.route,
            model: modelId,
            candidates: intent.candidates,
            scores: intent.scores,
            abstentions: intent.abstentions,
            skipped: [],
            exhausted: false,
            prompt: extracted.cleanPrompt,
            semantic: null,
            refusal: null,
        };
    }

    //  The config line to change, named twice: whoever reads this 400
    //  did not choose the model, the route did.
    const line = `client_routes.${client.signature}`;

    const refusal = `The client route ${line} sends this client to ` +
        `'${modelId}' and nowhere else. ${problems.sentences.join(" ")} ` +
        `Point ${line} at a model that can take the request, or ` +
        `remove it.`;

    const refused = refuse(intent, extracted, intent.route, refusal, [
        { modelId, reason: problems.reasons.join("; ") },
    ]);

    //  `exhausted` says the context check ran out of candidates, and
    //  the chat route warns "too small" on it. A model refused only
    //  for a capability it lacks was not too small.
    refused.exhausted = problems.tooSmall;

    return refused;
}

/**
 * The full pipeline: tiers 1 and 2 synchronously, then Tier 3 only
 * when both abstained, then the context-fit check that picks the
 * model.
 *
 * A client route, when the config has one for this client, answers
 * after Tier 1 and ends the pipeline there: no Tier 2, no Tier 3, no
 * embedding, and a refusal instead of a fallback.
 *
 * A required capability no catalog model claims is refused before
 * Tier 3 runs. Tier 3 and the global default are skipped on purpose:
 * any model chosen from there would be a broken one, and a silent
 * fallback hides the config gap that caused it.
 * @param {Object} extracted - What extractIntent read from the body.
 * @param {Object} config
 * @param {Object | null} semantic - {profile, candidates, upstreamUrl},
 *     or null when Tier 3 is unconfigured or failed to warm. The
 *     recorded reason says which, read from `config.semantic`.
 * @param {{signature: string} | null} client - The caller, as
 *     identifyClient names it. Null when the caller is not known, and
 *     then no client route applies.
 * @returns {Promise<{tier, route, model, candidates, scores,
 *     abstentions, skipped, exhausted, prompt, semantic, refusal}>}
 *     `model` is null and `refusal` says why when no model routing
 *     may pick can serve the request.
 */
export async function resolvePipeline(
    extracted,
    config,
    semantic = null,
    client = null,
) {
    let intent = resolveIntent(extracted, config, client);
    let semanticResult = null;

    //  A client route is the whole answer. Nothing below runs for it:
    //  not Tier 3, and not the fallbacks to another model.
    if (intent.tier === TIER_CLIENT) {
        return resolveClientRoute(intent, extracted, config, client);
    }

    //  Only when the cheap tiers found nothing: an explicit Tier 1
    //  choice is the user's and stands.
    if (intent.tier === "fallback") {
        const unmet = unmetRequirements(extracted.tags, config);

        if (unmet.length > 0) {
            intent.abstentions.push({
                tier: 3,
                reason: "skipped — no catalog model can serve a " +
                    "required capability",
            });

            return refuse(
                intent,
                extracted,
                `unmet:[${unmet.join(",")}]`,
                describeRefusal(unmet),
            );
        }
    }

    //  Tier 3 runs ONLY when the cheap tiers found nothing. A prompt
    //  Tier 2 could read does not need an embedding.
    const cheapTiersAbstained = intent.tier === "fallback";

    if (cheapTiersAbstained) {
        if (!semantic) {
            intent.abstentions.push({
                tier: 3,
                reason: describeTier3Off(config),
            });
        }

        if (semantic) {
            semanticResult = await resolveSemantic(extracted, semantic);

            if (semanticResult.error) {
                intent.abstentions.push({
                    tier: 3,
                    reason: `semantic unavailable: ${semanticResult.error}`,
                });
            }

            if (semanticResult.matched) {
                const persona = findPersona(semanticResult.label, config);

                //  A persona can be deleted while its vectors remain
                //  cached until the next warm-up prunes them.
                if (persona) {
                    intent = {
                        tier: 3,
                        route: `semantic:${semanticResult.label}`,
                        candidates: [persona.default_model],
                        scores: [],
                        abstentions: intent.abstentions,
                    };
                }

                if (!persona) {
                    intent.abstentions.push({
                        tier: 3,
                        reason: `matched persona '${semanticResult.label}' ` +
                            `no longer exists in config`,
                    });
                }
            }

            //  Below threshold. Recorded, not acted on — this is the
            //  number the threshold gets tuned against.
            if (!semanticResult.matched) {
                if (!semanticResult.error) {
                    intent.abstentions.push({
                        tier: 3,
                        reason: `best match '${semanticResult.label}' scored ` +
                            `${semanticResult.score.toFixed(3)}, below ` +
                            `threshold ${semantic.profile.threshold}`,
                    });
                }
            }
        }
    }

    const selection = selectModel(
        intent,
        extracted.metrics.estimatedTokens,
        config,
        requiredTags(extracted.tags),
    );

    if (selection.refusal) {
        return refuse(
            intent,
            extracted,
            "unmet:context",
            selection.refusal,
            selection.skipped,
        );
    }

    return {
        tier: intent.tier,
        route: intent.route,
        model: selection.model,
        candidates: intent.candidates,
        scores: intent.scores,
        abstentions: intent.abstentions,
        skipped: selection.skipped,
        exhausted: Boolean(selection.exhausted),
        prompt: extracted.cleanPrompt,
        semantic: semanticResult,
        refusal: null,
    };
}
