import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { gibToBytes } from "@saxby/core";
import {
    computeBudget,
    decideLoad,
    decideReservation,
    describeBudget,
    describeLoadedGap,
    describeMlxGap,
    describePinnedGap,
} from "./budget.js";

//  =====================================================================
//  Fixture
//  =====================================================================
//  Shaped like the M5 Max on 2026-10-27: a 96 GiB ceiling, three
//  pinned models, and Qwen loaded but not pinned. Round sizes keep the
//  arithmetic checkable by eye.

function terms(overrides = {}) {
    return {
        ceilingBytes: gibToBytes(96),
        ceilingSource: "iogpu.wired_limit_mb",
        marginBytes: gibToBytes(8),
        pinned: [
            {
                model: "gemma4:31b-128k",
                bytes: gibToBytes(26),
                source: "loaded",
                runner: null,
            },
            {
                model: "granite4:micro-h",
                bytes: gibToBytes(4),
                source: "measured",
                runner: null,
            },
            {
                model: "bge-m3:latest",
                bytes: gibToBytes(1),
                source: "size_gib",
                runner: null,
            },
        ],
        loaded: [{
            model: "qwen3.8:27b",
            bytes: gibToBytes(25),
            source: "loaded",
            runner: null,
        }],
        reservedBytes: 0,
        unknownLoads: [],
        residencyError: null,
        runnersError: null,
        usedBytes: null,
        usedSource: "vm_stat wired",
        ...overrides,
    };
}

//  96 - 8 - (26 + 4 + 1) - 25 - 0
const FREE_GIB = 32;

//  96 - 8 - 31: what waiting could ever free.
const ROOM_GIB = 57;

//  A forwarded load the backend does not list yet, of no known size.
const NEVER_SEEN = { model: "never-seen:1b", runner: null };

//  A model on Ollama's MLX runner with no size_gib, in each place the
//  budget can meet one. The backend's number for it is not a size, so
//  the broker hands it over with no bytes.
const BARE = "fixture-bare:27b";

const BARE_PINNED = {
    model: BARE,
    bytes: null,
    source: "unknown",
    runner: "mlx",
};

const BARE_LOADED = { ...BARE_PINNED };
const BARE_LOADING = { model: BARE, runner: "mlx" };

const MLX_FIX = "give it size_gib in the config, sized at the context " +
    "length it is loaded with";

//  =====================================================================
//  computeBudget
//  =====================================================================

Deno.test("budget — free is the ceiling less every term", () => {
    const budget = computeBudget(terms());

    assertEquals(budget.freeBytes, gibToBytes(FREE_GIB));
    assertEquals(budget.pinnedBytes, gibToBytes(31));
    assertEquals(budget.loadedBytes, gibToBytes(25));
    assertEquals(budget.unknowns, []);
});

Deno.test("budget — reservations come out of free", () => {
    const budget = computeBudget(terms({ reservedBytes: gibToBytes(10) }));

    assertEquals(budget.freeBytes, gibToBytes(FREE_GIB - 10));
});

Deno.test("budget — an unknown ceiling makes free unknown", () => {
    const budget = computeBudget(terms({
        ceilingBytes: null,
        ceilingSource: "iogpu.wired_limit_mb is 0",
    }));

    assertEquals(budget.freeBytes, null);
    assertStringIncludes(budget.unknowns[0], "iogpu.wired_limit_mb is 0");
});

//  A ceiling the formula cannot use. Each of these is a number a probe
//  or the config could hand over. Before the guard, the first five
//  admitted a job of any size: no request is "more than" NaN, and
//  nothing is more than Infinity or 1.93e25.
const BROKEN_CEILINGS = [
    [NaN, "a ceiling of NaN bytes is not a number"],
    [undefined, "a ceiling of undefined bytes is not a number"],
    ["103079215104", "a ceiling of 103079215104 bytes is not a number"],
    [Infinity, "a ceiling of Infinity bytes is not finite"],
    [
        1.93e25,
        "a ceiling of 1.93e+25 bytes is more than 65536.0 GiB, the most " +
        "the broker takes for one machine",
    ],
    [
        2 ** 46 + 1,
        "a ceiling of 70368744177665 bytes is more than 65536.0 GiB, the " +
        "most the broker takes for one machine",
    ],
    [-Infinity, "a ceiling of -Infinity bytes is not finite"],
    [0, "a ceiling of 0 bytes is not above 0"],
    [-1, "a ceiling of -1 bytes is not above 0"],
];

Deno.test("budget — a ceiling that cannot be one is unknown", () => {
    for (const [ceilingBytes, fault] of BROKEN_CEILINGS) {
        const budget = computeBudget(terms({
            ceilingBytes,
            ceilingSource: "fixture",
        }));

        //  Never carried on as a number: the views and the log read it.
        assertEquals(budget.ceilingBytes, null);
        assertEquals(budget.ceilingBroken, true);
        assertEquals(budget.ceilingSource, `${fault}; it came from fixture`);

        assertEquals(budget.freeBytes, null);
        assertEquals(budget.roomBytes, null);
        assertEquals(budget.configGap, true);
        assertEquals(budget.unknowns, [
            `the memory ceiling is unknown: ${fault}; it came from fixture`,
        ]);
    }
});

Deno.test("budget — the largest ceiling it takes is 64 TiB", () => {
    const budget = computeBudget(terms({ ceilingBytes: 2 ** 46 }));

    assertEquals(budget.ceilingBytes, 2 ** 46);
    assertEquals(budget.ceilingSource, "iogpu.wired_limit_mb");
    assertEquals(budget.unknowns, []);
    assertEquals(budget.freeBytes, 2 ** 46 - gibToBytes(96 - FREE_GIB));
});

Deno.test("budget — a pinned model with no size makes free unknown", () => {
    const budget = computeBudget(terms({
        pinned: [{ model: "gemma4:31b-128k", bytes: null, source: "unknown" }],
    }));

    assertEquals(budget.freeBytes, null);
    assertStringIncludes(budget.unknowns[0], "gemma4:31b-128k");
});

Deno.test("budget — a backend that cannot answer makes free unknown", () => {
    const budget = computeBudget(terms({ residencyError: "timed out" }));

    assertEquals(budget.freeBytes, null);
    assertStringIncludes(budget.unknowns[0], "timed out");
});

Deno.test("budget — a load of unknown size makes free unknown", () => {
    const budget = computeBudget(terms({ unknownLoads: [NEVER_SEEN] }));

    assertEquals(budget.freeBytes, null);
    assertEquals(budget.configGap, false);
    assertStringIncludes(
        budget.unknowns[0],
        "'never-seen:1b' is loading with no known size",
    );
});

Deno.test("budget — an MLX pin with no size_gib says what to set", () => {
    const budget = computeBudget(terms({ pinned: [BARE_PINNED] }));

    assertEquals(budget.freeBytes, null);
    assertEquals(budget.configGap, true);
    assertEquals(budget.unknowns, [
        `pinned model '${BARE}' is on Ollama's MLX runner and has no ` +
        `size_gib: what Ollama reports for that runner may be only ` +
        `what it holds so far; ${MLX_FIX}`,
    ]);
});

Deno.test("budget — an MLX pin is not told to load once", () => {
    const text = describePinnedGap(BARE_PINNED);
    const plain = describePinnedGap({ ...BARE_PINNED, runner: null });

    //  No load ever measures a model on the MLX runner.
    assert(!text.includes("load it once"));
    assertStringIncludes(plain, "load it once, whole, or give it size_gib");
});

Deno.test("budget — a loaded MLX model with no size_gib is unknown", () => {
    const qwen = terms().loaded[0];
    const budget = computeBudget(terms({ loaded: [qwen, BARE_LOADED] }));

    assertEquals(budget.freeBytes, null);
    assertEquals(budget.configGap, false);

    //  Never summed as zero: the known model alone is in the total.
    assertEquals(budget.loadedBytes, gibToBytes(25));
    assertEquals(budget.unknowns, [describeLoadedGap(BARE_LOADED)]);
    assertStringIncludes(
        budget.unknowns[0],
        `'${BARE}' is loaded on Ollama's MLX runner and has no size_gib`,
    );
    assertStringIncludes(budget.unknowns[0], MLX_FIX);
});

Deno.test("budget — loaded bytes of null are never free memory", () => {
    const budget = computeBudget(terms({
        loaded: [{ ...BARE_LOADED, runner: "llamacpp" }],
    }));

    assertEquals(budget.freeBytes, null);
    assertEquals(budget.unknowns, [`'${BARE}' is loaded with no known size`]);
});

Deno.test("budget — an MLX load with no size_gib is unknown", () => {
    const budget = computeBudget(terms({ unknownLoads: [BARE_LOADING] }));

    assertEquals(budget.freeBytes, null);
    assertEquals(budget.configGap, false);
    assertStringIncludes(
        budget.unknowns[0],
        `'${BARE}' is loading on Ollama's MLX runner and has no size_gib`,
    );
    assertStringIncludes(budget.unknowns[0], MLX_FIX);
});

//  A size_gib the config gives the same name in another case. The
//  broker hands the spelling over as `alias` on a model it could not
//  size, and every sentence about that model ends by naming it.
const ALIAS = "Fixture-Bare:27B";

const ALIAS_HINT = `; the config gives size_gib to '${ALIAS}', which ` +
    `differs only in case, so spell the two the same way`;

Deno.test("budget — a size_gib in another case is named", () => {
    const pinned = { ...BARE_PINNED, alias: ALIAS };
    const loaded = { ...BARE_LOADED, alias: ALIAS };
    const loading = { ...BARE_LOADING, alias: ALIAS };

    const budget = computeBudget(terms({
        pinned: [pinned],
        loaded: [loaded],
        unknownLoads: [loading],
    }));

    assertEquals(budget.freeBytes, null);
    assertEquals(budget.unknowns, [
        describePinnedGap(BARE_PINNED) + ALIAS_HINT,
        describeLoadedGap(BARE_LOADED) + ALIAS_HINT,
        `'${BARE}' is loading on Ollama's MLX runner and has no ` +
        `size_gib: what Ollama reports for that runner may be only ` +
        `what it holds so far; ${MLX_FIX}${ALIAS_HINT}`,
    ]);
});

Deno.test("budget — off the MLX runner it is named the same way", () => {
    const plain = { model: BARE, bytes: null, source: "unknown", runner: null };

    assertEquals(
        describePinnedGap({ ...plain, alias: ALIAS }),
        `pinned model '${BARE}' has no known size; load it once, whole, ` +
            `or give it size_gib${ALIAS_HINT}`,
    );

    const budget = computeBudget(terms({
        unknownLoads: [{ model: BARE, runner: null, alias: ALIAS }],
    }));

    assertEquals(budget.unknowns, [
        `'${BARE}' is loading with no known size: it has not been seen ` +
        `loaded and has no size_gib${ALIAS_HINT}`,
    ]);
});

Deno.test("budget — with no other spelling nothing is added", () => {
    assert(!describePinnedGap(BARE_PINNED).includes("differs only in case"));
    assert(!describeLoadedGap(BARE_LOADED).includes("differs only in case"));
});

//  A size_gib on a semantic profile that is not the active one. It
//  counts only once the model is loaded, so a load of the model is of
//  unknown size, and the sentence must not say it has no size_gib.
const PROFILE_GAP = "the size_gib on its semantic profile counts only " +
    "once the model is loaded, because that profile is not the active one";

Deno.test("budget — a profile's size_gib is not called missing", () => {
    const onMlx = computeBudget(terms({
        unknownLoads: [{ ...BARE_LOADING, profileSized: true }],
    }));

    const plain = computeBudget(terms({
        unknownLoads: [{ ...NEVER_SEEN, profileSized: true }],
    }));

    assertEquals(onMlx.freeBytes, null);
    assertEquals(onMlx.unknowns, [
        `'${BARE}' is loading on Ollama's MLX runner, where only a ` +
        `size_gib sizes a model, and ${PROFILE_GAP}`,
    ]);

    assertEquals(plain.freeBytes, null);
    assertEquals(plain.unknowns, [
        `'never-seen:1b' is loading with no known size: it has not ` +
        `been seen loaded, and ${PROFILE_GAP}`,
    ]);

    //  Still waited on: the load ends with its request.
    assertEquals(onMlx.configGap, false);
    assertEquals(plain.configGap, false);
});

Deno.test("budget — runners that cannot be read make free unknown", () => {
    const budget = computeBudget(terms({ runnersError: "timed out" }));

    assertEquals(budget.freeBytes, null);
    assertEquals(budget.configGap, false);
    assertEquals(budget.unknowns, [
        "the backend could not say which runner serves each model: " +
        "timed out",
    ]);
});

Deno.test("budget — a backend that is down is said once", () => {
    const budget = computeBudget(terms({
        residencyError: "connection refused",
        runnersError: "connection refused",
    }));

    assertEquals(budget.unknowns, [
        "the backend could not say what is loaded: connection refused",
    ]);
});

Deno.test("budget — the description shows every term", () => {
    const text = describeBudget(computeBudget(terms()));

    assertEquals(
        text,
        "32.0 GiB free (ceiling 96.0 GiB - margin 8.0 GiB - pinned " +
            "31.0 GiB - loaded 25.0 GiB - reserved 0.0 GiB)",
    );
});

//  =====================================================================
//  decideReservation
//  =====================================================================

Deno.test("reserve — a job that fits is admitted", () => {
    const got = decideReservation(computeBudget(terms()), gibToBytes(30));

    assert(got.fits);
});

Deno.test("reserve — a job bigger than free waits", () => {
    const got = decideReservation(computeBudget(terms()), gibToBytes(40));

    assert(!got.fits);
    assert(!got.neverFits);
    assertStringIncludes(got.reason, "40.0 GiB wanted");
});

Deno.test("reserve — a job bigger than the room never fits", () => {
    const got = decideReservation(
        computeBudget(terms()),
        gibToBytes(ROOM_GIB + 1),
    );

    assert(!got.fits);
    assert(got.neverFits);
});

Deno.test("reserve — a pinned model's space is held while unloaded", () => {
    //  Nothing loaded at all: the pinned 31 GiB still counts.
    const budget = computeBudget(terms({ loaded: [] }));
    const got = decideReservation(budget, gibToBytes(ROOM_GIB + 1));

    assert(got.neverFits);
});

Deno.test("reserve — a config gap refuses without waiting", () => {
    const budget = computeBudget(terms({ ceilingBytes: null }));
    const got = decideReservation(budget, gibToBytes(1));

    assert(!got.fits);
    assert(got.neverFits);
});

Deno.test("reserve — a ceiling that cannot be one admits no job", () => {
    for (const [ceilingBytes] of BROKEN_CEILINGS) {
        const budget = computeBudget(terms({ ceilingBytes }));

        //  1 GiB, which fits under any real ceiling, and 500, which a
        //  ceiling of 1.93e25 bytes once let in.
        for (const gib of [1, 500]) {
            const got = decideReservation(budget, gibToBytes(gib));

            assert(!got.fits);

            //  No ceiling is a config gap: refused at once.
            assert(got.neverFits);
            assertStringIncludes(got.reason, "the memory ceiling is unknown");
        }
    }
});

Deno.test("reserve — a pinned model with no size is a config gap", () => {
    const budget = computeBudget(terms({
        pinned: [{ model: "gemma4:31b-128k", bytes: null, source: "unknown" }],
    }));
    const got = decideReservation(budget, gibToBytes(1));

    assert(!got.fits);
    assert(got.neverFits);
});

Deno.test("reserve — a backend that did not answer is waited on", () => {
    const budget = computeBudget(terms({ residencyError: "timed out" }));
    const got = decideReservation(budget, gibToBytes(1));

    assert(!got.fits);
    assert(!got.neverFits);
});

Deno.test("reserve — a loaded MLX model with no size is waited on", () => {
    const budget = computeBudget(terms({ loaded: [BARE_LOADED] }));
    const got = decideReservation(budget, gibToBytes(1));

    //  The backend may unload it within the wait.
    assert(!got.fits);
    assert(!got.neverFits);
    assertStringIncludes(got.reason, "1.0 GiB wanted, but free memory is");
    assertStringIncludes(got.reason, MLX_FIX);
});

Deno.test("reserve — an MLX pin with no size is a config gap", () => {
    const budget = computeBudget(terms({ pinned: [BARE_PINNED] }));
    const got = decideReservation(budget, gibToBytes(1));

    assert(!got.fits);
    assert(got.neverFits);
    assertStringIncludes(got.reason, MLX_FIX);
});

Deno.test("reserve — runners that cannot be read are waited on", () => {
    const budget = computeBudget(terms({ runnersError: "timed out" }));
    const got = decideReservation(budget, gibToBytes(1));

    assert(!got.fits);
    assert(!got.neverFits);
});

Deno.test("reserve — a load of unknown size is waited on", () => {
    const budget = computeBudget(terms({ unknownLoads: [NEVER_SEEN] }));
    const got = decideReservation(budget, gibToBytes(1));

    assert(!got.fits);
    assert(!got.neverFits);
    assertStringIncludes(got.reason, "'never-seen:1b' is loading");
});

//  =====================================================================
//  decideLoad
//  =====================================================================

function target(overrides = {}) {
    return {
        model: "voxtral:32k",
        pinned: false,
        bytes: gibToBytes(10),
        source: "measured",
        runner: null,
        ...overrides,
    };
}

Deno.test("load — a model that fits is admitted", () => {
    const got = decideLoad(computeBudget(terms()), target());

    assert(got.fits);
});

Deno.test("load — a model bigger than free waits", () => {
    const budget = computeBudget(terms({ reservedBytes: gibToBytes(30) }));
    const got = decideLoad(budget, target());

    assert(!got.fits);
    assert(!got.neverFits);
    assertStringIncludes(got.reason, "'voxtral:32k' needs 10.0 GiB");
});

Deno.test("load — a config gap refuses a load without waiting", () => {
    const budget = computeBudget(terms({ ceilingBytes: null }));
    const got = decideLoad(budget, target());

    assert(!got.fits);
    assert(got.neverFits);
});

Deno.test("load — a ceiling that cannot be one admits no load", () => {
    for (const [ceilingBytes] of BROKEN_CEILINGS) {
        const budget = computeBudget(terms({ ceilingBytes }));
        const got = decideLoad(budget, target());

        assert(!got.fits);
        assert(got.neverFits);
        assertStringIncludes(got.reason, "the memory ceiling is unknown");
    }
});

Deno.test("load — a pinned model fits even with no budget", () => {
    const budget = computeBudget(terms({ ceilingBytes: null }));
    const got = decideLoad(budget, target({ pinned: true }));

    assert(got.fits);
});

Deno.test("load — a pinned model with no known size is refused", () => {
    const gemma = {
        model: "gemma4:31b-128k",
        bytes: null,
        source: "unknown",
        runner: null,
    };

    const budget = computeBudget(terms({ pinned: [gemma] }));
    const got = decideLoad(budget, target({ ...gemma, pinned: true }));

    //  No space was held for it, so "its space is already held" would
    //  be false. A config gap, refused at once.
    assert(!got.fits);
    assert(got.neverFits);
    assertEquals(
        got.reason,
        "'gemma4:31b-128k' is pinned, but no space is held for it: it " +
            "has no known size; give it size_gib, or load it once, whole, " +
            "while no job holds memory",
    );
});

Deno.test("load — a pinned MLX model with no size_gib is refused", () => {
    const budget = computeBudget(terms({ pinned: [BARE_PINNED] }));
    const got = decideLoad(budget, target({ ...BARE_PINNED, pinned: true }));

    assert(!got.fits);
    assert(got.neverFits);
    assertEquals(
        got.reason,
        `'${BARE}' is pinned, but no space is held for it: ` +
            describeMlxGap(BARE),
    );

    //  No load ever measures a model on the MLX runner.
    assert(!got.reason.includes("load it once"));
});

Deno.test("load — a pinned model of known size fits beside a gap", () => {
    //  Another pinned model has no size, so the budget is unknown.
    //  This one's own space is still held, and it is let through.
    const budget = computeBudget(terms({
        pinned: [...terms().pinned, BARE_PINNED],
    }));

    const got = decideLoad(budget, target({ pinned: true }));

    assertEquals(budget.freeBytes, null);
    assert(got.fits);
});

Deno.test("load — a pinned model waits while the budget is over", () => {
    //  32 GiB free with nothing reserved, so 60 reserved is 28 over.
    //  The pinned models' 31 GiB are counted, but 28 of what is
    //  counted is not there.
    const budget = computeBudget(terms({ reservedBytes: gibToBytes(60) }));
    const got = decideLoad(budget, target({ pinned: true }));

    assertEquals(budget.freeBytes, gibToBytes(FREE_GIB - 60));
    assert(!got.fits);

    //  Waited on: a job may end, or a model unload.
    assert(!got.neverFits);
    assertEquals(
        got.reason,
        "'voxtral:32k' is pinned, but the budget is over by 28.0 GiB, " +
            "so its space is not free; -28.0 GiB free (ceiling 96.0 GiB - " +
            "margin 8.0 GiB - pinned 31.0 GiB - loaded 25.0 GiB - " +
            "reserved 60.0 GiB)",
    );
});

Deno.test("load — a pinned model fits with nothing left over", () => {
    //  Free at exactly zero: everything counted fits, to the byte.
    const full = computeBudget(terms({
        reservedBytes: gibToBytes(FREE_GIB),
    }));

    const over = computeBudget(terms({
        reservedBytes: gibToBytes(FREE_GIB) + 1,
    }));

    assertEquals(full.freeBytes, 0);
    assert(decideLoad(full, target({ pinned: true })).fits);

    assertEquals(over.freeBytes, -1);
    assert(!decideLoad(over, target({ pinned: true })).fits);
});

//  An unknown term leaves free unknown. The terms that are known may
//  still add up to more than fits, and an unknown one can only add
//  to them. Each of these makes free null in its own way.
function unknownTerms() {
    return [
        { residencyError: "timed out" },
        { runnersError: "timed out" },
        { unknownLoads: [NEVER_SEEN] },
        { loaded: [terms().loaded[0], BARE_LOADED] },
        { pinned: [...terms().pinned, BARE_PINNED] },
    ];
}

Deno.test("load — a pinned model waits when what is known is over", () => {
    for (const unknown of unknownTerms()) {
        //  60 reserved is 28 over, on the known terms alone.
        const budget = computeBudget(terms({
            reservedBytes: gibToBytes(60),
            ...unknown,
        }));

        const got = decideLoad(budget, target({ pinned: true }));

        assertEquals(budget.freeBytes, null);
        assert(!got.fits);

        //  Waited on, even where the unknown is a config gap: the
        //  overrun may end with the job.
        assert(!got.neverFits);
        assertStringIncludes(
            got.reason,
            "'voxtral:32k' is pinned, but the budget is over by at least " +
                "28.0 GiB, so its space is not free; that counts only " +
                "what is known (ceiling 96.0 GiB - margin 8.0 GiB - pinned " +
                "31.0 GiB - loaded 25.0 GiB - reserved 60.0 GiB), and free " +
                "memory is unknown: ",
        );
    }

    //  The unknown itself closes the sentence.
    const budget = computeBudget(terms({
        reservedBytes: gibToBytes(60),
        residencyError: "timed out",
    }));

    const got = decideLoad(budget, target({ pinned: true }));

    assert(
        got.reason.endsWith(
            "free memory is unknown: the backend could not say what is " +
                "loaded: timed out",
        ),
    );
});

Deno.test("load — an unknown alone does not hold a pinned model", () => {
    //  The known terms fit, with 22 GiB to spare. A missing term is
    //  not counted as anything, so nothing says the budget is over.
    for (const unknown of unknownTerms()) {
        const budget = computeBudget(terms({
            reservedBytes: gibToBytes(10),
            ...unknown,
        }));

        assertEquals(budget.freeBytes, null);
        assert(decideLoad(budget, target({ pinned: true })).fits);
    }
});

Deno.test("load — with no ceiling nothing is called over", () => {
    const budget = computeBudget(terms({
        ceilingBytes: null,
        reservedBytes: gibToBytes(500),
    }));

    assert(decideLoad(budget, target({ pinned: true })).fits);
});

Deno.test("load — a tiny overrun is given in bytes", () => {
    const TERMS = "(ceiling 96.0 GiB - margin 8.0 GiB - pinned 31.0 GiB - " +
        "loaded 25.0 GiB - reserved 32.0 GiB)";

    //  How far over, and what the two figures in the reason must read.
    //  One decimal of a GiB shows nothing under about 51 MiB.
    const cases = [
        [1, "1 byte", "-1 byte"],
        [5 * 2 ** 20, "5242880 bytes", "-5242880 bytes"],
    ];

    for (const [bytes, over, free] of cases) {
        const budget = computeBudget(terms({
            reservedBytes: gibToBytes(FREE_GIB) + bytes,
        }));

        const got = decideLoad(budget, target({ pinned: true }));

        //  The decision is the one a whole GiB over gets.
        assert(!got.fits);
        assert(!got.neverFits);
        assertEquals(
            got.reason,
            `'voxtral:32k' is pinned, but the budget is over by ${over}, ` +
                `so its space is not free; ${free} free ${TERMS}`,
        );

        //  A job refused against the same budget reads the same way.
        const job = decideReservation(budget, gibToBytes(1));

        assertEquals(job.reason, `1.0 GiB wanted; ${free} free ${TERMS}`);
    }
});

Deno.test("load — an overrun that shows in GiB stays in GiB", () => {
    const tenth = computeBudget(terms({
        reservedBytes: gibToBytes(FREE_GIB + 0.1),
    }));

    const got = decideLoad(tenth, target({ pinned: true }));

    assertStringIncludes(got.reason, "over by 0.1 GiB");
    assertStringIncludes(got.reason, "-0.1 GiB free");

    //  Nothing left over is still "0.0 GiB free", not bytes.
    const full = computeBudget(terms({
        reservedBytes: gibToBytes(FREE_GIB),
    }));

    assertStringIncludes(describeBudget(full), "0.0 GiB free (");
    assert(!describeBudget(full).includes("-0.0"));

    //  So is a little left over. Bytes are for a budget that is over,
    //  where "0.0" would hide why something was refused.
    const near = computeBudget(terms({
        reservedBytes: gibToBytes(FREE_GIB) - 5 * 2 ** 20,
    }));

    assertEquals(near.freeBytes, 5 * 2 ** 20);
    assertStringIncludes(describeBudget(near), "0.0 GiB free (");
    assert(!describeBudget(near).includes("bytes"));
});

Deno.test("load — a model of unknown size waits", () => {
    const got = decideLoad(
        computeBudget(terms()),
        target({ bytes: null, source: "unknown" }),
    );

    assert(!got.fits);
    assertStringIncludes(got.reason, "no known size");
});

Deno.test("load — an MLX model with no size_gib waits, with the fix", () => {
    const got = decideLoad(
        computeBudget(terms()),
        target({ bytes: null, source: "unknown", runner: "mlx" }),
    );

    //  Waited on: it is let through once no job holds a reservation.
    assert(!got.fits);
    assert(!got.neverFits);
    assertEquals(got.reason, describeMlxGap("voxtral:32k"));
    assertStringIncludes(
        got.reason,
        "'voxtral:32k' is on Ollama's MLX runner and has no size_gib",
    );
    assertStringIncludes(got.reason, MLX_FIX);
});

Deno.test("load — a profile's size_gib is not called missing", () => {
    const unknown = { bytes: null, source: "unknown", profileSized: true };

    const plain = decideLoad(computeBudget(terms()), target(unknown));
    const onMlx = decideLoad(
        computeBudget(terms()),
        target({ ...unknown, runner: "mlx" }),
    );

    //  Waited on, like any load of unknown size.
    assert(!plain.fits);
    assert(!plain.neverFits);
    assert(!onMlx.fits);
    assert(!onMlx.neverFits);

    assertEquals(
        plain.reason,
        `'voxtral:32k' has no known size: it has not been seen loaded, ` +
            `and ${PROFILE_GAP}`,
    );
    assertEquals(
        onMlx.reason,
        `'voxtral:32k' is on Ollama's MLX runner, where only a size_gib ` +
            `sizes a model, and ${PROFILE_GAP}`,
    );
});

Deno.test("load — a size_gib in another case is named to a load", () => {
    const unknown = { bytes: null, source: "unknown", alias: ALIAS };

    const plain = decideLoad(computeBudget(terms()), target(unknown));
    const onMlx = decideLoad(
        computeBudget(terms()),
        target({ ...unknown, runner: "mlx" }),
    );

    assertEquals(
        plain.reason,
        `'voxtral:32k' has no known size: it has not been seen loaded ` +
            `and has no size_gib${ALIAS_HINT}`,
    );
    assertEquals(onMlx.reason, describeMlxGap("voxtral:32k") + ALIAS_HINT);

    //  A pinned target, which is refused at once.
    const pinned = decideLoad(
        computeBudget(terms()),
        target({ ...unknown, pinned: true }),
    );

    assert(!pinned.fits);
    assertStringIncludes(pinned.reason, "while no job holds memory");
    assert(pinned.reason.endsWith(ALIAS_HINT));
});

Deno.test("load — a model bigger than the room never fits", () => {
    const got = decideLoad(
        computeBudget(terms()),
        target({ bytes: gibToBytes(ROOM_GIB + 1) }),
    );

    assert(got.neverFits);
});
