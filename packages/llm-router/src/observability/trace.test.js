import { assertEquals, assertMatch } from "@std/assert";
import { initTracing, startTrace } from "./trace.js";

//  =====================================================================
//  The AUDIO line
//  =====================================================================
//  The level is module state, and `deno test` gives each test file its
//  own copy, so turning verbose on here changes no other file. One
//  test holds both levels, in order, because nothing here can turn
//  verbose off again: with no flag initTracing reads the environment,
//  which the test task does not allow.

const AUDIO_LINE = /^\[req_[0-9a-f]{4}\] AUDIO {3}moved first messages=2$/;

function printedBy(fn) {
    const original = console.log;
    const lines = [];

    console.log = (line) => lines.push(line);

    try {
        fn();
    } finally {
        console.log = original;
    }

    return lines;
}

Deno.test("trace — a reorder is printed when verbose, as a count", () => {
    const quiet = printedBy(() => startTrace("chat").audio(2));

    assertEquals(quiet, []);

    initTracing(["--verbose"]);

    const verbose = printedBy(() => startTrace("chat").audio(2));

    assertEquals(verbose.length, 1);
    assertMatch(verbose[0], AUDIO_LINE);
});
