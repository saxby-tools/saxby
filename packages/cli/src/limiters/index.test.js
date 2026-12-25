import { assert, assertEquals } from "@std/assert";
import { findMemoryLimiters, MEMORY_LIMITERS } from "./index.js";

//  findMemoryLimiters() is given the OS here, so each answer is the
//  same on whatever machine runs the tests.

function idsFor(os) {
    return findMemoryLimiters(os).map((limiter) => limiter.id);
}

Deno.test("limiters — a Mac gets the PyTorch cap and nothing else", () => {
    assertEquals(idsFor("darwin"), ["pytorch-mps"]);
});

Deno.test("limiters — Linux gets the systemd-run cap and no other", () => {
    assertEquals(idsFor("linux"), ["systemd-run"]);
});

Deno.test("limiters — any other OS gets none", () => {
    assertEquals(idsFor("windows"), []);
});

Deno.test("limiters — with no OS given, it is this machine's", () => {
    assertEquals(
        findMemoryLimiters().map((limiter) => limiter.id),
        idsFor(Deno.build.os),
    );
});

Deno.test("limiters — both built limiters are registered", () => {
    assertEquals(
        MEMORY_LIMITERS.map((limiter) => limiter.id),
        ["pytorch-mps", "systemd-run"],
    );
});

Deno.test("limiters — every limiter has a way to cap", () => {
    //  reserve/run.js calls whichever of the two a limiter has. One
    //  with neither would be registered and silently do nothing.
    for (const limiter of MEMORY_LIMITERS) {
        const ways = [limiter.environment, limiter.wrap]
            .filter((way) => typeof way === "function");

        assert(ways.length > 0, `${limiter.id} caps nothing`);
        assertEquals(typeof limiter.displayName, "string");
        assertEquals(typeof limiter.isSupported, "function");
    }
});
