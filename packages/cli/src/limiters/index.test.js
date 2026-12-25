import { assert, assertEquals } from "@std/assert";
import { MEMORY_LIMITERS } from "./index.js";

//  Which limiters findMemoryLimiters() returns depends on the OS the
//  tests run on, so the whole list is checked instead.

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
