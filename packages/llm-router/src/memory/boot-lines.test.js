import { assertEquals, assertStringIncludes } from "@std/assert";
import { gibToBytes, RUNNER_MLX } from "@saxby/core";
import {
    describeBackendLine,
    describeCeilingLine,
    describePinnedLine,
    describeUnsizedAtRest,
    warnNoRoom,
    warnSizesUnavailable,
    warnUntilFixed,
    warnWhileLoaded,
} from "./boot-lines.js";
import {
    computeBudget,
    describeLoadedGap,
    describePinnedGap,
} from "./budget.js";
import { createCeilingResolver } from "./ceiling.js";

//  =====================================================================
//  The broker's boot lines
//  =====================================================================
//  Each line saxbyd prints about the memory budget at boot. A line is
//  pinned here whole: its wording is what an operator searches the
//  docs for, and the warnings are the only notice that every job will
//  be refused. The docs quote these lines (docs/memory-broker.md,
//  "Pinned models" and "Config").

function pinnedTerm(model, gib, source) {
    return { model, bytes: gibToBytes(gib), source, runner: null };
}

function unsizedTerm(model, runner = null) {
    return { model, bytes: null, source: "unknown", runner };
}

function answered(overrides = {}) {
    return { residencyError: null, runnersError: null, ...overrides };
}

function atRest(model, overrides = {}) {
    return {
        model,
        runner: RUNNER_MLX,
        pinned: false,
        loaded: false,
        ...overrides,
    };
}

//  ---------------------------------------------------------------------
//  the ceiling and the margin
//  ---------------------------------------------------------------------

//  A budget as the broker's first snapshot has it: one reading, put
//  through the resolver and then the formula, with nothing loaded.
function bootBudget(reading, options = {}) {
    const resolve = createCeilingResolver(
        options.memory ?? {},
        options.lowers === true,
    );

    return computeBudget({
        ...resolve(reading),
        marginBytes: gibToBytes(options.marginGib ?? 8),
        pinned: [],
        loaded: [],
        reservedBytes: 0,
        unknownLoads: [],
        residencyError: null,
        runnersError: null,
        usedBytes: null,
        usedSource: "fixture",
    });
}

function read(ceilingBytes, ceilingSource, marks = {}) {
    return { ceilingBytes, ceilingSource, ...marks };
}

const CARD = read(gibToBytes(4), "nvidia-smi memory.total");

const WIRED = "iogpu.wired_limit_mb";

const DEFAULT_WIRED = read(null, `${WIRED} is 0, the macOS default`);

Deno.test("boot — the first line gives the ceiling and margin", () => {
    assertEquals(
        describeCeilingLine(bootBudget(read(gibToBytes(96), WIRED))),
        "🧮 Memory broker: ceiling 96.0 GiB (iogpu.wired_limit_mb), " +
            "margin 8.0 GiB",
    );
});

Deno.test("boot — a ceiling nobody set is told the setting", () => {
    assertEquals(
        describeCeilingLine(bootBudget(DEFAULT_WIRED)),
        "🧮 Memory broker: ceiling unknown (iogpu.wired_limit_mb is 0, " +
            "the macOS default); set memory.ceiling_gib before using " +
            "saxby reserve, margin 8.0 GiB",
    );
});

Deno.test("boot — a number read wrong is not told the setting", () => {
    //  memory.ceiling_gib does not stand in for one, on macOS or on
    //  Linux, so "set memory.ceiling_gib" would change nothing. Set or
    //  not, the line is the same.
    for (const lowers of [false, true]) {
        for (const memory of [{}, { ceiling_gib: 96 }]) {
            const line = describeCeilingLine(
                bootBudget(read(Infinity, WIRED), { memory, lowers }),
            );

            assertEquals(
                line,
                "🧮 Memory broker: ceiling unknown (a ceiling of " +
                    "Infinity bytes is not finite; it came from " +
                    "iogpu.wired_limit_mb); that reading is wrong, and " +
                    "memory.ceiling_gib does not replace it, so every " +
                    "job is refused until it reads right, margin 8.0 GiB",
            );
        }
    }
});

Deno.test("boot — a config that cannot be one is told to fix it", () => {
    for (const lowers of [false, true]) {
        const line = describeCeilingLine(
            bootBudget(DEFAULT_WIRED, {
                memory: { ceiling_gib: Infinity },
                lowers,
            }),
        );

        assertEquals(
            line,
            "🧮 Memory broker: ceiling unknown (a ceiling of Infinity " +
                "bytes is not finite; it came from memory.ceiling_gib, " +
                "because iogpu.wired_limit_mb is 0, the macOS default); " +
                "set memory.ceiling_gib to what the GPU holds before " +
                "using saxby reserve, margin 8.0 GiB",
        );
    }
});

Deno.test("boot — a config that rounds to nothing is told too", () => {
    //  Above 0, so the schema takes it, and 0 whole bytes. It is the
    //  smaller of the two on Linux, so it is the number that counts.
    const line = describeCeilingLine(
        bootBudget(CARD, { memory: { ceiling_gib: 1e-12 }, lowers: true }),
    );

    assertStringIncludes(line, "a ceiling of 0 bytes is not above 0");
    assertStringIncludes(line, "set memory.ceiling_gib to what the GPU holds");
});

Deno.test("boot — a failed and a blocked reading say what is next", () => {
    const failed = read(null, "nvidia-smi exited 9, tried twice", {
        ceilingTransient: true,
    });

    const blocked = read(null, "nvidia-smi was not started", {
        ceilingBlocked: true,
    });

    const options = { lowers: true, marginGib: 0.5 };

    assertEquals(
        describeCeilingLine(bootBudget(failed, options)),
        "🧮 Memory broker: ceiling not read this time (nvidia-smi exited " +
            "9, tried twice); it is read again for every job, and if it " +
            "keeps failing, set memory.ceiling_gib, margin 0.5 GiB",
    );
    assertEquals(
        describeCeilingLine(bootBudget(blocked, options)),
        "🧮 Memory broker: ceiling not read (nvidia-smi was not started); " +
            "it is read again once the stuck program is gone, or after a " +
            "restart, margin 0.5 GiB",
    );
});

Deno.test("boot — a margin with no room under it is warned about", () => {
    assertEquals(
        warnNoRoom(bootBudget(CARD, { lowers: true })),
        "⚠️  Jobs will be refused until this is fixed: memory.margin_gib " +
            "(8.0 GiB) is at or above the memory ceiling (4.0 GiB), which " +
            "leaves no room for any job; set memory.margin_gib below the " +
            "ceiling",
    );
});

Deno.test("boot — a margin that leaves room gets no warning", () => {
    assertEquals(warnNoRoom(bootBudget(CARD, { marginGib: 0.5 })), null);

    //  With no ceiling there is nothing to judge a margin by.
    assertEquals(warnNoRoom(bootBudget(DEFAULT_WIRED)), null);
});

//  ---------------------------------------------------------------------
//  pinned
//  ---------------------------------------------------------------------

Deno.test("boot — the pinned line gives each size and its source", () => {
    const line = describePinnedLine([
        pinnedTerm("big:31b", 26, "loaded"),
        pinnedTerm("small:3b", 4.5, "size_gib"),
        pinnedTerm("embed:1b", 1, "measured"),
    ]);

    assertEquals(
        line,
        "   pinned: big:31b 26.0 GiB (loaded), small:3b 4.5 GiB " +
            "(size_gib), embed:1b 1.0 GiB (measured)",
    );
});

Deno.test("boot — a pinned model with no size is named as such", () => {
    const line = describePinnedLine([
        unsizedTerm("big:31b"),
        pinnedTerm("small:3b", 4.5, "size_gib"),
    ]);

    assertEquals(
        line,
        "   pinned: big:31b (size unknown), small:3b 4.5 GiB (size_gib)",
    );
});

Deno.test("boot — with nothing pinned there is no pinned line", () => {
    assertEquals(describePinnedLine([]), null);
});

//  ---------------------------------------------------------------------
//  backend not answering
//  ---------------------------------------------------------------------

Deno.test("boot — a backend that is not up yet is noted", () => {
    const line = describeBackendLine(
        answered({ residencyError: "Connection refused" }),
    );

    assertEquals(line, "   backend not answering yet: Connection refused");
});

Deno.test("boot — unread runners are noted the same way", () => {
    const line = describeBackendLine(
        answered({ runnersError: "/api/tags answered 500" }),
    );

    assertEquals(line, "   backend not answering yet: /api/tags answered 500");
});

//  Both questions go to one backend. Said twice, the same failure
//  would bury the lines under it, so what is loaded stands for both.
Deno.test("boot — one backend line, even when both reads failed", () => {
    const line = describeBackendLine({
        residencyError: "Connection refused",
        runnersError: "Connection refused too",
    });

    assertEquals(line, "   backend not answering yet: Connection refused");
});

Deno.test("boot — a backend that answered gets no line", () => {
    assertEquals(describeBackendLine(answered()), null);
});

//  ---------------------------------------------------------------------
//  on the MLX runner with no size_gib, refusing nothing yet
//  ---------------------------------------------------------------------

Deno.test("boot — MLX models with no size_gib are named at rest", () => {
    const lines = describeUnsizedAtRest([
        atRest("mlx-a:27b"),
        atRest("mlx-b:30b"),
    ]);

    assertEquals(lines, [
        "   on Ollama's MLX runner with no size_gib: mlx-a:27b, mlx-b:30b",
        "   jobs are refused while one of them is loaded; give each " +
        "size_gib (docs/memory-broker.md)",
    ]);
});

//  A pinned or loaded one is refusing jobs now. It gets a warning, and
//  a note under it that says "while one of them is loaded" would read
//  as if nothing were refused yet.
Deno.test("boot — one that refuses jobs now is not listed at rest", () => {
    const lines = describeUnsizedAtRest([
        atRest("mlx-pinned:27b", { pinned: true }),
        atRest("mlx-loaded:30b", { loaded: true }),
        atRest("mlx-idle:9b"),
    ]);

    assertEquals(
        lines[0],
        "   on Ollama's MLX runner with no size_gib: mlx-idle:9b",
    );
    assertEquals(lines.length, 2);
});

Deno.test("boot — with none at rest there are no such lines", () => {
    assertEquals(describeUnsizedAtRest([]), []);
    assertEquals(
        describeUnsizedAtRest([
            atRest("mlx-pinned:27b", { pinned: true }),
            atRest("mlx-both:30b", { pinned: true, loaded: true }),
        ]),
        [],
    );
});

//  ---------------------------------------------------------------------
//  the warnings
//  ---------------------------------------------------------------------

Deno.test("boot — a pinned model with no size is warned about", () => {
    const line = warnUntilFixed(describePinnedGap(unsizedTerm("big:31b")));

    assertEquals(
        line,
        "⚠️  Jobs will be refused until this is fixed: pinned model " +
            "'big:31b' has no known size; load it once, whole, or give " +
            "it size_gib",
    );
});

Deno.test("boot — a pinned MLX model with no size_gib is too", () => {
    const line = warnUntilFixed(
        describePinnedGap(unsizedTerm("big:31b", RUNNER_MLX)),
    );

    assertEquals(
        line,
        "⚠️  Jobs will be refused until this is fixed: pinned model " +
            "'big:31b' is on Ollama's MLX runner and has no size_gib: " +
            "what Ollama reports for that runner may be only what it " +
            "holds so far; give it size_gib in the config, sized at the " +
            "context length it is loaded with",
    );
});

Deno.test("boot — a loaded model with no size is warned about", () => {
    const line = warnWhileLoaded(describeLoadedGap(unsizedTerm("stray:7b")));

    assertEquals(
        line,
        "⚠️  Jobs will be refused while this is loaded: 'stray:7b' is " +
            "loaded with no known size",
    );
});

Deno.test("boot — a loaded MLX model with no size_gib is too", () => {
    const line = warnWhileLoaded(
        describeLoadedGap(unsizedTerm("stray:7b", RUNNER_MLX)),
    );

    assertEquals(
        line,
        "⚠️  Jobs will be refused while this is loaded: 'stray:7b' is " +
            "loaded on Ollama's MLX runner and has no size_gib: what " +
            "Ollama reports for that runner may be only what it holds " +
            "so far; give it size_gib in the config, sized at the " +
            "context length it is loaded with",
    );
});

Deno.test("boot — unread model sizes are warned about", () => {
    const line = warnSizesUnavailable(new Error("no such table: model_sizes"));

    assertEquals(
        line,
        "⚠️  Model sizes unavailable: no such table: model_sizes",
    );
});
