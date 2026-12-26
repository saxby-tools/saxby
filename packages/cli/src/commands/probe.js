//  =====================================================================
//  saxby probe — Tier 3 scores without generating a token
//  =====================================================================
//  Scores prompts against an instance's cached exemplars through
//  /saxby/v1/explain. Only the embedder runs: no completion, no chat
//  model loaded.
//
//  It reports scores and margins rather than asserting a model, so
//  it carries no one machine's catalog. What to look for:
//
//    score below threshold   fell through to global_default, correct
//                            for anything genuinely off-topic
//    small margin            the two personas are fighting over it;
//                            their exemplars overlap
//    confident and wrong     the losing persona needs an exemplar
//                            closer to this phrasing
//
//  None of the built-in prompts are exemplars. A prompt that IS an
//  exemplar scores 1.000 and proves nothing.
//
//  Tier 3 runs only when Tier 1, the client route and Tier 2 all
//  abstain, so many decisions carry no score. Each such row says why.
//  Every one of them once read "lexical tiers matched", which was
//  false for the global fallback with Tier 3 off, for a client route
//  and for a refusal.
//
//  When Tier 3 is off, the row also passes on the reason saxbyd
//  recorded for it, word for word. The daemon tells a config that
//  asks for no Tier 3 from one whose Tier 3 did not start, and a row
//  that only said "off" left the reader to guess which.

import { Command } from "@cliffy/command";
import {
    fetchSaxbyStatus,
    instancePhrase,
    loadConfig,
    resolveInstanceName,
} from "@saxby/core";

const PROBE_HOST = "127.0.0.1";
const PROMPT_WIDTH = 40;
const COLUMN_WIDTH = 42;

//  Below this the personas are effectively tied.
const TIGHT_MARGIN = 0.05;

//  `decision.tier` in an explain answer, as text. The values are the
//  daemon's (pipeline/resolve.js and pipeline/model-name.js), the same
//  ones the decision log stores.
const TIER_BYPASS = "bypass";
const TIER_RAW = "raw";
const TIER_OVERRIDE = "1";
const TIER_CLIENT = "client";
const TIER_TAGS = "2";
const TIER_FALLBACK = "fallback";
const TIER_REFUSED = "refused";

//  `tier` on the entry of an explain answer's `abstentions` that
//  Tier 3 wrote. A number there, where `decision.tier` is read as
//  text.
const ABSTAINED_TIER_3 = 3;

//  Why a decision has no Tier 3 score, by the tier that made it. The
//  first five never reach Tier 3. The fallback does reach it, and
//  comes back with no result only when this saxbyd runs no Tier 3:
//  the config asks for none, there is nothing to match or no decision
//  log to keep the vectors in, or the embedder did not answer when
//  saxbyd warmed it. The daemon's own reason, added to the row, says
//  whether the config asked (findTier3Reason).
const NO_SCORE_REASONS = new Map([
    [TIER_BYPASS, "saxby/<model> skips routing"],
    [TIER_RAW, "a model asked for by name skips routing"],
    [TIER_OVERRIDE, "a /command chose the persona"],
    [TIER_CLIENT, "a client route chose the model"],
    [TIER_TAGS, "Tier 2 matched on tags"],
    [TIER_FALLBACK, "Tier 3 is off"],
]);

//  For a tier this build does not know. It claims only what the
//  answer shows.
const NO_SCORE_UNKNOWN = "the answer holds no Tier 3 result";

//  A refusal always carries its message. This stands in for one from
//  a saxbyd that sends none.
const NO_REFUSAL_TEXT = "saxbyd gave no reason";

//  Grouped by the default personas from `config generate`.
const PROMPTS = [
    //  ---- Should lean coder -----------------------------------------
    "the loop runs one too many times",
    "this keeps timing out on bigger inputs",
    "why does it work locally but not in CI",
    "can you simplify this logic",

    //  ---- Should lean writer ----------------------------------------
    "can you make this friendlier",
    "what's the best way to word this",
    "this reads like a robot wrote it",
    "give me a shorter version",

    //  ---- Genuinely ambiguous: expect a small margin ----------------
    "explain how this works",
    "what should I call this",
    "is there a better way to do this",
    "walk me through it",

    //  ---- Off-topic: should land on general -------------------------
    "can you recommend a good podcast",
    "should I bring an umbrella today",
    "how long do I boil an egg",
];

async function explain(baseUrl, prompt) {
    const response = await fetch(`${baseUrl}/saxby/v1/explain`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
            model: "saxby",
            messages: [{ role: "user", content: prompt }],
        }),
    });

    if (!response.ok) {
        await response.body?.cancel();
        throw new Error(`HTTP ${response.status}`);
    }

    return await response.json();
}

/**
 * The reason Tier 3 recorded on an explain answer, or null. Read
 * with care, since the answer is another program's: an older saxbyd
 * may send no list, and nothing but text is passed on to a row.
 */
function findTier3Reason(result) {
    const abstentions = result.abstentions;

    if (!Array.isArray(abstentions)) {
        return null;
    }

    for (const abstention of abstentions) {
        if (abstention?.tier !== ABSTAINED_TIER_3) {
            continue;
        }

        if (typeof abstention.reason !== "string") {
            continue;
        }

        return abstention.reason;
    }

    return null;
}

/**
 * Why a decision has no Tier 3 score. For the fallback, saxbyd's own
 * reason for Tier 3 follows when the answer carries one. No other
 * tier takes it: Tier 3 never ran for them, so its reason would not
 * be theirs.
 */
function describeNoScore(tier, result) {
    const why = NO_SCORE_REASONS.get(tier) ?? NO_SCORE_UNKNOWN;

    if (tier !== TIER_FALLBACK) {
        return why;
    }

    const recorded = findTier3Reason(result);

    if (recorded === null) {
        return why;
    }

    return `${why}: ${recorded}`;
}

/**
 * One line of probe output for one answer from /saxby/v1/explain: the
 * prompt, then the tier, persona, score and margin. A decision with
 * no Tier 3 score says why it has none, with saxbyd's own reason
 * when Tier 3 is off, and a refused one prints the message the
 * client would get. A refusal is checked first: its
 * answer never carries a score, even when Tier 3 ran before it.
 * @param {string} prompt - What was asked, cut to the column's width.
 * @param {Object} result - The explain answer.
 * @returns {string}
 */
export function formatRow(prompt, result) {
    const tier = String(result.decision.tier);
    const semantic = result.semantic;

    const head = `  ${prompt.slice(0, PROMPT_WIDTH).padEnd(COLUMN_WIDTH)}`;

    if (tier === TIER_REFUSED) {
        const refusal = result.decision.refusal ?? NO_REFUSAL_TEXT;

        return `${head}REFUSED ${refusal}`;
    }

    if (!semantic) {
        return `${head}tier ${tier.padEnd(9)} ` +
            `(no score — ${describeNoScore(tier, result)})`;
    }

    if (semantic.error) {
        return `${head}ERROR ${semantic.error}`;
    }

    const score = semantic.score.toFixed(3);

    const margin = semantic.margin === null
        ? "n/a"
        : semantic.margin.toFixed(3);

    const isTight = semantic.margin !== null &&
        semantic.margin < TIGHT_MARGIN;

    const flag = isTight ? "  ⚠ TIGHT" : "";

    return `${head}tier ${tier.padEnd(9)} ${semantic.label.padEnd(8)} ` +
        `${score}  margin ${margin}${flag}`;
}

/**
 * `saxby probe [prompts...]`: scores each prompt against the
 * instance's Tier 3 exemplars through /saxby/v1/explain and prints
 * the tier, persona, score and margin. With no prompts it runs the
 * built-in set. Only the embedder runs; no completion is generated.
 */
export const probeCommand = new Command()
    .description(
        "Score prompts against Tier 3 exemplars without generating.",
    )
    .arguments("[...prompts:string]")
    .action(async (options, ...custom) => {
        let config;
        let instance;

        try {
            instance = resolveInstanceName(options.instance);
            config = await loadConfig(instance);
        } catch (err) {
            console.error(err.message);
            Deno.exit(1);
        }

        const port = config.listen_port;
        const baseUrl = `http://${PROBE_HOST}:${port}`;

        //  One clear line instead of fifteen identical fetch errors,
        //  and never a probe of the wrong instance's exemplars.
        const holder = await fetchSaxbyStatus(port);

        if (!holder) {
            console.error(`❌ No saxbyd is answering on :${port}.`);
            Deno.exit(1);
        }

        if (holder.instance !== instance) {
            console.error(
                `❌ :${port} is held by ${instancePhrase(holder.instance)}, ` +
                    `not ${instancePhrase(instance)}.`,
            );
            Deno.exit(1);
        }
        const prompts = custom.length > 0 ? custom : PROMPTS;

        console.log(`\n🧭 Probing ${baseUrl}/saxby/v1/explain`);
        console.log("   (no tokens generated)\n");

        for (const prompt of prompts) {
            const label = prompt.slice(0, PROMPT_WIDTH).padEnd(COLUMN_WIDTH);

            try {
                const result = await explain(baseUrl, prompt);
                console.log(formatRow(prompt, result));
            } catch (err) {
                console.log(`  ${label}FAILED ${err.message}`);
            }
        }

        console.log("");
    });
