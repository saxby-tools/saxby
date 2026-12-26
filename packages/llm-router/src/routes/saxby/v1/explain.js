//  =====================================================================
//  POST /saxby/v1/explain  —  non-destructive routing audit
//  =====================================================================
//  Takes the same body as /v1/chat/completions, runs the full
//  extract -> resolve pipeline, and returns the decision as JSON.
//
//  It NEVER contacts the upstream. No tokens are generated, no model
//  is loaded, no VRAM moves. That makes it safe to run as a test
//  suite over a table of prompts, and it is the only honest way to
//  assert routing behaviour — asserting on a model's prose output
//  would be testing the model, not the router.
//
//  It is also the reason routing tests do not need realistic paths:
//  Saxby never touches the filesystem. `src/main.js` is a
//  path-SHAPED token, matched by string structure alone. Nothing is
//  resolved, opened, or read.
//
//  It reads the `model` field the way the chat route does. Only
//  `saxby` runs the tiers; `saxby/<model>` and any other name are
//  reported as `bypass` and `raw`, exactly as the decision log
//  records them.
//
//  It names the caller the way the chat route does too, with the same
//  function, because `client_routes` makes the decision depend on who
//  asks. The answer says who that was, so a route that did not apply
//  can be told from a signature that did not match. To ask as another
//  client, send its signature in an `X-Title` header.
//
//  A body Saxby cannot read gets a 400 that names the field that is
//  wrong (pipeline/body-check.js). Through v0.9.10 a null entry in
//  `messages`, or a `model` that was not a string, was a 500 here.
//
//  It weighs the request the way the chat route does too, with the
//  same functions (pipeline/added-weight.js): the time note is in the
//  size the fit check weighs, and the picked model's system_prefix is
//  in the estimate it reports. Nothing is added to the body here. The
//  note is only sized, as of now, so a request the note would push
//  out of a model's window is explained as the chat route would
//  decide it.

import { checkChatBody } from "../../../pipeline/body-check.js";
import {
    estimateNoteTokens,
    estimatePrefixTokens,
    withAddedTokens,
} from "../../../pipeline/added-weight.js";
import { extractIntent } from "../../../pipeline/extract.js";
import { resolvePipeline } from "../../../pipeline/resolve.js";
import { classifyModel } from "../../../pipeline/model-name.js";
import { identifyClient } from "../../../log/client.js";

/**
 * The caller as the answer reports it. `id` and `signature` are what
 * the decision log stores as client_id and client_signature. `source`
 * says which header they were read from, and the log does not keep
 * it. The raw User-Agent, which the log does keep, is left out here.
 */
function describeClient(client) {
    return {
        id: client.id,
        signature: client.signature,
        source: client.source,
    };
}

/**
 * Explains a request that skips routing. Nothing is extracted and no
 * embedding is made, because the chat route does neither for it.
 */
function explainPassthrough(body, requested, client) {
    return {
        requested_model: body.model || null,
        client: describeClient(client),
        decision: {
            tier: requested.mode,
            route: requested.mode,
            selected_model: requested.target,
            candidates: [requested.target],
            scores: [],
            exhausted: false,
            refusal: null,
        },
        intent: {
            override: null,
            tags: [],
            clean_prompt: null,
        },
        evidence: null,
        abstentions: [],
        semantic: null,
        skipped: [],
    };
}

/**
 * Registers POST /saxby/v1/explain on the Hono app. The body is a
 * chat completion request; the answer is the routing decision as
 * JSON, with no upstream call.
 * @param {import("hono").Hono} app
 * @returns {void}
 */
export function registerExplainRoutes(app) {
    app.post("/saxby/v1/explain", async (c) => {
        const config = c.get("config");

        let body;

        try {
            body = await c.req.json();
        } catch {
            return c.json(
                { error: { message: "Body must be valid JSON." } },
                400,
            );
        }

        const problem = checkChatBody(body);

        if (problem) {
            return c.json({ error: { message: problem.message } }, 400);
        }

        if (!Array.isArray(body.messages)) {
            return c.json(
                {
                    error: {
                        message: "Body must include a 'messages' array, same " +
                            "shape as /v1/chat/completions.",
                    },
                },
                400,
            );
        }

        const requested = classifyModel(body.model);

        const client = identifyClient(
            (name) => c.req.header(name),
            config,
        );

        if (requested.mode !== "route") {
            return c.json(explainPassthrough(body, requested, client));
        }

        const semantic = c.get("semantic");

        const extracted = withAddedTokens(
            extractIntent(body, config),
            estimateNoteTokens(body, config, new Date().toISOString()),
        );

        const decision = await resolvePipeline(
            extracted,
            config,
            semantic,
            client,
        );

        //  What the decision log's est_tokens would hold: the size the
        //  fit check was handed, plus the picked model's system_prefix.
        //  The check charged each candidate its own prefix, so this is
        //  the size it weighed for the model it picked.
        const sent = withAddedTokens(
            extracted,
            estimatePrefixTokens(config, decision.model),
        );

        return c.json({
            requested_model: body.model || null,
            client: describeClient(client),
            decision: {
                tier: decision.tier,
                route: decision.route,
                selected_model: decision.model,
                candidates: decision.candidates,
                scores: decision.scores,
                exhausted: decision.exhausted,
                //  Set only when tier is "refused": the message the
                //  client would get in a 400.
                refusal: decision.refusal,
            },
            intent: {
                override: extracted.override,
                tags: extracted.tags,
                clean_prompt: extracted.cleanPrompt,
            },
            evidence: {
                features: extracted.features,
                metrics: sent.metrics,
                histogram: extracted.histogram,
                request_shape: extracted.shape,
            },
            //  Why each tier declined. This is the field that turns a
            //  surprising route into an explainable one.
            abstentions: decision.abstentions,
            semantic: decision.semantic,
            skipped: decision.skipped,
        });
    });
}
