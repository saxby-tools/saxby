import { assertEquals, assertStringIncludes } from "@std/assert";
import { formatRow } from "./probe.js";

//  =====================================================================
//  Fixtures
//  =====================================================================
//  Each is an answer from /saxby/v1/explain, cut down to the four
//  fields a probe row reads: `decision.tier`, `decision.refusal`,
//  `semantic` and `abstentions`. They are built by hand, since the CLI
//  does not import the daemon. The tiers, which answers carry a
//  `semantic`, and the two Tier 3 reasons below were read off the real
//  route on Dec. 25, 2026, served in memory against a fixture catalog.

const PROMPT = "hello there";

//  Two spaces, then the prompt in a column 42 wide.
const HEAD = `  ${PROMPT}${" ".repeat(31)}`;

const REFUSAL = "No model in this Saxby catalog fits a request of about " +
    "50000 tokens. The largest context window in the catalog is 32768.";

//  Why Tier 3 is off, as the daemon records it for a request that
//  reached Tier 3 and found none running (pipeline/resolve.js).
const NOT_CONFIGURED = "semantic not configured";

const NOT_RUNNING = "semantic configured but not running; see saxbyd's " +
    "output from boot or the last reload";

//  What Tier 2 records ahead of it on the same answer.
const TIER_2_MISS = { tier: 2, reason: "no structural features detected" };

function answer(tier, semantic = null, refusal = null, abstentions = []) {
    return {
        decision: { tier, refusal },
        semantic,
        abstentions,
    };
}

//  The global fallback with Tier 3 off, as the daemon answers it.
function fallbackWith(reason) {
    return answer("fallback", null, null, [
        TIER_2_MISS,
        { tier: 3, reason },
    ]);
}

function scored(overrides = {}) {
    return {
        matched: true,
        label: "coder",
        score: 0.8123,
        margin: 0.2,
        error: null,
        ...overrides,
    };
}

//  Every decision the explain route gives with no Tier 3 result, apart
//  from a refusal: the tier as the answer carries it, and what the row
//  must say about it. Tiers 1 and 2 arrive as numbers.
const NO_SCORE_CASES = [
    { tier: "bypass", why: "saxby/<model> skips routing" },
    { tier: "raw", why: "a model asked for by name skips routing" },
    { tier: 1, why: "a /command chose the persona" },
    { tier: "client", why: "a client route chose the model" },
    { tier: 2, why: "Tier 2 matched on tags" },
    { tier: "fallback", why: "Tier 3 is off" },
];

//  =====================================================================
//  A decision with no Tier 3 score says why
//  =====================================================================

Deno.test("probe row — each tier with no score gives its own reason", () => {
    for (const { tier, why } of NO_SCORE_CASES) {
        const row = formatRow(PROMPT, answer(tier));

        assertEquals(
            row,
            `${HEAD}tier ${String(tier).padEnd(9)} (no score — ${why})`,
        );
    }
});

Deno.test("probe row — the fallback with Tier 3 off, letter for letter", () => {
    //  The case the old line got most wrong: nothing matched at all,
    //  and it said the lexical tiers had.
    assertEquals(
        formatRow(PROMPT, answer("fallback")),
        "  hello there                               " +
            "tier fallback  (no score — Tier 3 is off)",
    );
});

Deno.test("probe row — no row claims a match that did not happen", () => {
    for (const { tier } of NO_SCORE_CASES) {
        const row = formatRow(PROMPT, answer(tier));

        assertEquals(row.includes("lexical tiers matched"), false);
    }
});

Deno.test("probe row — only Tier 2 says that Tier 2 matched", () => {
    for (const { tier } of NO_SCORE_CASES) {
        const row = formatRow(PROMPT, answer(tier));

        assertEquals(row.includes("Tier 2 matched"), tier === 2);
    }
});

Deno.test("probe row — a tier this build does not know claims little", () => {
    assertEquals(
        formatRow(PROMPT, answer("someday")),
        `${HEAD}tier someday   (no score — the answer holds no Tier 3 ` +
            `result)`,
    );
});

Deno.test("probe row — a tier named like an object key is unknown", () => {
    //  The tier is read from a daemon's answer. A lookup on a plain
    //  object would answer to `constructor`.
    const row = formatRow(PROMPT, answer("constructor"));

    assertStringIncludes(row, "the answer holds no Tier 3 result");
});

//  =====================================================================
//  The fallback says why Tier 3 is off
//  =====================================================================
//  saxbyd runs no Tier 3 when the config asks for none, and when it
//  asks for one that could not be started. The daemon records which,
//  and the row passes its words on, so the two never fall out of step.

Deno.test("probe row — Tier 3 off because the config asks for none", () => {
    assertEquals(
        formatRow(PROMPT, fallbackWith(NOT_CONFIGURED)),
        `${HEAD}tier fallback  (no score — Tier 3 is off: ` +
            `semantic not configured)`,
    );
});

Deno.test("probe row — Tier 3 off though the config asks for it", () => {
    const row = formatRow(PROMPT, fallbackWith(NOT_RUNNING));

    assertEquals(
        row,
        `${HEAD}tier fallback  (no score — Tier 3 is off: ` +
            `semantic configured but not running; see saxbyd's output ` +
            `from boot or the last reload)`,
    );

    //  The line that sent a reader to a config that was plainly
    //  configured.
    assertEquals(row.includes("not configured"), false);
});

Deno.test("probe row — only Tier 3's own reason is passed on", () => {
    //  Tier 2's reason sits ahead of it in the list and is about
    //  something else.
    const row = formatRow(PROMPT, fallbackWith(NOT_CONFIGURED));

    assertEquals(row.includes(TIER_2_MISS.reason), false);
});

Deno.test("probe row — with no Tier 3 reason sent, no more is said", () => {
    //  A saxbyd that sends no list, an empty one, or one whose Tier 3
    //  entry is not text.
    const answers = [
        { decision: { tier: "fallback" }, semantic: null },
        answer("fallback", null, null, []),
        answer("fallback", null, null, [TIER_2_MISS]),
        answer("fallback", null, null, "semantic not configured"),
        answer("fallback", null, null, [null, { tier: 3 }]),
        answer("fallback", null, null, [{ tier: 3, reason: { why: 1 } }]),
    ];

    for (const result of answers) {
        assertEquals(
            formatRow(PROMPT, result),
            `${HEAD}tier fallback  (no score — Tier 3 is off)`,
        );
    }
});

Deno.test("probe row — no other tier borrows a Tier 3 reason", () => {
    //  Tier 3 did not run for these, so a Tier 3 line on the answer
    //  would not be why they have no score.
    const stray = [{ tier: 3, reason: NOT_CONFIGURED }];

    for (const { tier, why } of NO_SCORE_CASES) {
        if (tier === "fallback") {
            continue;
        }

        assertEquals(
            formatRow(PROMPT, answer(tier, null, null, stray)),
            `${HEAD}tier ${String(tier).padEnd(9)} (no score — ${why})`,
        );
    }
});

//  =====================================================================
//  A refusal
//  =====================================================================

Deno.test("probe row — a refusal prints the message the client gets", () => {
    assertEquals(
        formatRow(PROMPT, answer("refused", null, REFUSAL)),
        `${HEAD}REFUSED ${REFUSAL}`,
    );
});

Deno.test("probe row — a refusal with no message still says refused", () => {
    assertEquals(
        formatRow(PROMPT, answer("refused")),
        `${HEAD}REFUSED saxbyd gave no reason`,
    );
});

//  =====================================================================
//  Rows that do carry a Tier 3 result, as before
//  =====================================================================

Deno.test("probe row — a match prints persona, score and margin", () => {
    assertEquals(
        formatRow(PROMPT, answer(3, scored())),
        `${HEAD}tier 3         coder    0.812  margin 0.200`,
    );
});

Deno.test("probe row — below the threshold the score still prints", () => {
    //  The fallback, with Tier 3 on and nothing close enough.
    const semantic = scored({ matched: false, score: 0.4, margin: 0.01 });

    assertEquals(
        formatRow(PROMPT, answer("fallback", semantic)),
        `${HEAD}tier fallback  coder    0.400  margin 0.010  ⚠ TIGHT`,
    );
});

Deno.test("probe row — an embedder that fails prints its error", () => {
    const semantic = scored({
        matched: false,
        label: null,
        score: null,
        margin: null,
        error: "fetch failed",
    });

    assertEquals(
        formatRow(PROMPT, answer("fallback", semantic)),
        `${HEAD}ERROR fetch failed`,
    );
});

Deno.test("probe row — a long prompt is cut to the column", () => {
    const long = "p".repeat(60);
    const row = formatRow(long, answer(2));

    assertEquals(row.startsWith(`  ${"p".repeat(40)}  tier 2`), true);
});
