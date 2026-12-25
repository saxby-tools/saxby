import { assertEquals, assertStringIncludes } from "@std/assert";
import { LinuxMemoryProbe, parseMeminfo } from "./linux.js";

//  The usual first lines of /proc/meminfo on a 64 GiB machine.
const MEMINFO = `MemTotal:       65536000 kB
MemFree:        20000000 kB
MemAvailable:   40000000 kB
Buffers:          500000 kB
HugePages_Total:       0
`;

Deno.test("meminfo kB fields read as bytes", () => {
    const fields = parseMeminfo(MEMINFO);

    assertEquals(fields.MemTotal, 65536000 * 1024);
    assertEquals(fields.MemAvailable, 40000000 * 1024);
});

Deno.test("meminfo lines without a kB unit are skipped", () => {
    assertEquals(parseMeminfo(MEMINFO).HugePages_Total, undefined);
});

//  What a look for a GPU can see. The looks are passed in, so these
//  tests give the same answer on a machine that has a GPU.
const FOUND = { found: true, problem: null };
const NOT_FOUND = { found: false, problem: null };

function unseen(problem) {
    return { found: false, problem };
}

function seeing(nvidia, amd) {
    return () => ({ nvidia, amd });
}

function read(look, meminfo = MEMINFO) {
    return LinuxMemoryProbe.read(() => Promise.resolve(meminfo), look);
}

Deno.test("Linux reports usage but never a ceiling", async () => {
    assertEquals(await read(seeing(NOT_FOUND, NOT_FOUND)), {
        ceilingBytes: null,
        ceilingSource: "no NVIDIA driver and no AMD device was found",
        usedBytes: (65536000 - 40000000) * 1024,
        usedSource: "meminfo MemTotal - MemAvailable",
    });
});

Deno.test("an unreadable meminfo costs usage only", async () => {
    const reading = await LinuxMemoryProbe.read(
        () => Promise.reject(new Error("denied")),
        seeing(NOT_FOUND, NOT_FOUND),
    );

    assertEquals(reading.ceilingBytes, null);
    assertEquals(reading.usedBytes, null);
});

Deno.test("a /proc it could not read is not called 'no GPU'", async () => {
    const reading = await read(seeing(
        unseen("/proc/driver/nvidia could not be read (PermissionDenied)"),
        NOT_FOUND,
    ));

    assertEquals(reading.ceilingBytes, null);
    assertEquals(
        reading.ceilingSource,
        "Saxby could not look for a GPU: /proc/driver/nvidia could not " +
            "be read (PermissionDenied)",
    );
});

Deno.test("both looks failing are both named", async () => {
    const reading = await read(seeing(
        unseen("/proc/driver/nvidia could not be read (NotCapable)"),
        unseen("/sys/class/drm could not be read (NotCapable)"),
    ));

    assertStringIncludes(reading.ceilingSource, "/proc/driver/nvidia");
    assertStringIncludes(reading.ceilingSource, "/sys/class/drm");
});

Deno.test("an NVIDIA driver loaded after the pick says restart", async () => {
    const reading = await read(seeing(FOUND, NOT_FOUND));

    assertEquals(reading.ceilingBytes, null);
    assertStringIncludes(reading.ceilingSource, "NVIDIA driver is loaded now");
    assertStringIncludes(reading.ceilingSource, "restart saxbyd");
});

Deno.test("an AMD device seen after the pick says restart", async () => {
    const reading = await read(seeing(NOT_FOUND, FOUND));

    assertEquals(reading.ceilingBytes, null);
    assertStringIncludes(reading.ceilingSource, "AMD device is here now");
    assertStringIncludes(reading.ceilingSource, "restart saxbyd");
});

Deno.test("the look is made again at every reading", async () => {
    let looks = 0;

    const look = () => {
        looks += 1;

        return { nvidia: NOT_FOUND, amd: NOT_FOUND };
    };

    await read(look);
    await read(look);

    assertEquals(looks, 2);
});
