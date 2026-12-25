import { assertEquals } from "@std/assert";
import { MAX_CARD_BYTES, parseCount, quote } from "./count.js";

const MIB = 2 ** 20;

//  A -1 printed as an unsigned 64-bit number.
const UINT64_MAX = "18446744073709551615";

Deno.test("count — digits read as a number", () => {
    assertEquals(parseCount("4096"), 4096);
    assertEquals(parseCount("0"), 0);
});

Deno.test("count — a unit is applied", () => {
    assertEquals(parseCount("4096", MIB), 4096 * MIB);
});

Deno.test("count — anything but digits is null", () => {
    const notCounts = [
        "",
        " 4096",
        "-1",
        "+4096",
        "4096.0",
        "4e3",
        "0x1000",
        "4096 MiB",
        "[N/A]",
        "４０９６",
    ];

    for (const text of notCounts) {
        assertEquals(parseCount(text), null, text);
    }
});

Deno.test("count — a -1 printed as unsigned is null, not 1.8e19", () => {
    assertEquals(parseCount(UINT64_MAX), null);
    assertEquals(parseCount(UINT64_MAX, MIB), null);
});

Deno.test("count — 400 digits are null, not Infinity", () => {
    assertEquals(parseCount("9".repeat(400)), null);
});

Deno.test("count — the largest safe integer is the last one read", () => {
    assertEquals(parseCount("9007199254740991"), Number.MAX_SAFE_INTEGER);
    assertEquals(parseCount("9007199254740992"), null);
    assertEquals(parseCount("9007199254740993"), null);
});

Deno.test("count — a count that is safe only before its unit is null", () => {
    //  9007199254740991 MiB would be rounded once it became bytes.
    assertEquals(parseCount("9007199254740991", MIB), null);
});

Deno.test("count — a safe integer can still be past the card bound", () => {
    //  4294967295 MiB, a -1 in 32 bits, is 4 PiB: read, then refused
    //  by the probe that compares it with MAX_CARD_BYTES.
    const bytes = parseCount("4294967295", MIB);

    assertEquals(Number.isSafeInteger(bytes), true);
    assertEquals(bytes > MAX_CARD_BYTES, true);
});

Deno.test("count — the card bound is 1 TiB", () => {
    assertEquals(MAX_CARD_BYTES, 1024 * 2 ** 30);
});

Deno.test("count — a short text is quoted whole", () => {
    assertEquals(quote("4096, [N/A]"), '"4096, [N/A]"');
});

Deno.test("count — a long text is cut short in quotes", () => {
    const quoted = quote("9".repeat(400));

    assertEquals(quoted.length, 83);
    assertEquals(quoted.endsWith('…"'), true);
});
