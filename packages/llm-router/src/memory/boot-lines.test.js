import { assertEquals } from "@std/assert";
import { gibToBytes, RUNNER_MLX } from "@saxby/core";
import {
    describeBackendLine,
    describePinnedLine,
    describeUnsizedAtRest,
    warnSizesUnavailable,
    warnUntilFixed,
    warnWhileLoaded,
} from "./boot-lines.js";
import { describeLoadedGap, describePinnedGap } from "./budget.js";

//  =====================================================================
//  The broker's boot lines
//  =====================================================================
//  Each line saxbyd prints about the memory budget at boot, except the
//  first, which main.js builds. A line is pinned here whole: its
//  wording is what an operator searches the docs for, and the two
//  warnings are the only notice that every job will be refused. The
//  docs quote these lines (docs/memory-broker.md, "Pinned models").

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
