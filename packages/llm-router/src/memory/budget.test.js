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

Deno.test("load — a pinned model fits even with no budget", () => {
    const budget = computeBudget(terms({ ceilingBytes: null }));
    const got = decideLoad(budget, target({ pinned: true }));

    assert(got.fits);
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

Deno.test("load — a model bigger than the room never fits", () => {
    const got = decideLoad(
        computeBudget(terms()),
        target({ bytes: gibToBytes(ROOM_GIB + 1) }),
    );

    assert(got.neverFits);
});
