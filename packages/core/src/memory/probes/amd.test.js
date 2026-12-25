import { assertEquals, assertStringIncludes } from "@std/assert";
import { AmdMemoryProbe, isSharedMemoryCeiling } from "./amd.js";

//  =====================================================================
//  Fixtures
//  =====================================================================
//  Made up to fit the kernel's documentation of the amdgpu sysfs files
//  (Documentation/gpu/amdgpu/driver-misc.rst): each file holds one
//  whole number of bytes. NONE of it was read from AMD hardware; there
//  was none at hand (issue #36). Nothing here reads a real file.

const MIB = 2 ** 20;
const GIB = 2 ** 30;

const AMD = "0x1002\n";
const INTEL = "0x8086\n";

//  A -1 printed as an unsigned 64-bit number.
const UINT64_MAX = "18446744073709551615";

//  The machine around the chip below: 125 GiB of RAM that Linux sees.
const RAM_BYTES = 125 * GIB;
const MEMINFO = `MemTotal:       ${RAM_BYTES / 1024} kB\n`;

function bytes(count) {
    return `${count}\n`;
}

//  A card: 24 GiB of its own, in a machine whose GTT, a share of
//  system RAM, is larger. The larger number is not the ceiling.
const CARD = {
    vendor: AMD,
    mem_info_vram_total: bytes(24 * GIB),
    mem_info_vram_used: bytes(3 * GIB),
    mem_info_gtt_total: bytes(32 * GIB),
    mem_info_gtt_used: bytes(1 * GIB),
};

//  A shared-memory chip: a 512 MiB carve-out, and a GTT raised with
//  kernel parameters to most of the machine's RAM.
const CHIP = {
    vendor: AMD,
    mem_info_vram_total: bytes(512 * MIB),
    mem_info_vram_used: bytes(300 * MIB),
    mem_info_gtt_total: bytes(120 * GIB),
    mem_info_gtt_used: bytes(20 * GIB),
};

//  An Intel device has a vendor file and none of amdgpu's.
const INTEL_CARD = { vendor: INTEL };

//  What else sits in /sys/class/drm beside the cards.
const OTHER_NAMES = ["card0-DP-1", "card0-eDP-1", "renderD128", "version"];

/**
 * A fake /sys/class/drm, with /proc/meminfo beside it. `cards` maps a
 * card's name to its device files; a file that is missing rejects as
 * NotFound, and one mapped to an Error rejects with it. `meminfo` is
 * the text of /proc/meminfo, or an Error to reject with.
 */
function fakeSysfs(cards, meminfo = MEMINFO) {
    const listDir = () =>
        Promise.resolve([...OTHER_NAMES, ...Object.keys(cards)]);

    const readText = (path) => {
        if (path === "/proc/meminfo") {
            if (meminfo instanceof Error) {
                return Promise.reject(meminfo);
            }

            return Promise.resolve(meminfo);
        }

        const [, card, file] = path.match(
            /^\/sys\/class\/drm\/(card\d+)\/device\/(\w+)$/,
        );

        const content = cards[card]?.[file];

        if (content === undefined) {
            return Promise.reject(new Deno.errors.NotFound(path));
        }

        if (content instanceof Error) {
            return Promise.reject(content);
        }

        return Promise.resolve(content);
    };

    return [listDir, readText];
}

//  What a look for the NVIDIA driver can see. The look is passed in
//  to every read here, so these tests give the same answer on a
//  machine that has an NVIDIA card.
const NO_NVIDIA = { found: false, problem: null };
const NVIDIA_HERE = { found: true, problem: null };

const NVIDIA_UNSEEN = {
    found: false,
    problem: "/proc/driver/nvidia could not be read (PermissionDenied)",
};

function read(cards, meminfo, nvidia = NO_NVIDIA) {
    return AmdMemoryProbe.read(...fakeSysfs(cards, meminfo), () => nvidia);
}

//  =====================================================================
//  read(): one device
//  =====================================================================

Deno.test("amd — a card's ceiling is its VRAM, not its GTT", async () => {
    assertEquals(await read({ card0: CARD }), {
        ceilingBytes: 24 * GIB,
        ceilingSource: "amdgpu card0 mem_info_vram_total",
        usedBytes: 3 * GIB,
        usedSource: "amdgpu card0 mem_info_vram_used",
    });
});

Deno.test("amd — a shared-memory chip's ceiling is its GTT", async () => {
    assertEquals(await read({ card0: CHIP }), {
        ceilingBytes: 120 * GIB,
        ceilingSource: "amdgpu card0 mem_info_gtt_total (shared memory)",
        usedBytes: 300 * MIB + 20 * GIB,
        usedSource: "amdgpu card0 mem_info_vram_used + mem_info_gtt_used",
    });
});

Deno.test("amd — exactly 1 GiB of VRAM reads as a card", async () => {
    const reading = await read({
        card0: { ...CHIP, mem_info_vram_total: bytes(GIB) },
    });

    assertEquals(reading.ceilingBytes, GIB);
});

Deno.test("amd — a VRAM total of 0 is unknown, not a chip", async () => {
    //  0 is under the 1 GiB line, and was once read as a chip: with a
    //  60 GiB GTT beside it, that made a 60 GiB ceiling out of a file
    //  that said nothing.
    const reading = await read({
        card0: {
            ...CARD,
            mem_info_vram_total: bytes(0),
            mem_info_gtt_total: bytes(60 * GIB),
        },
    });

    assertEquals(reading.ceilingBytes, null);
    assertEquals(reading.usedBytes, null);
    assertStringIncludes(reading.ceilingSource, "mem_info_vram_total is 0");
    assertStringIncludes(reading.ceilingSource, "set memory.ceiling_gib");
});

Deno.test("amd — a device reading 0 beside a card is listed", async () => {
    const reading = await read({
        card0: { ...CHIP, mem_info_vram_total: bytes(0) },
        card1: CARD,
    });

    assertEquals(reading.ceilingBytes, null);
    assertStringIncludes(reading.ceilingSource, "card0 unknown");
    assertStringIncludes(reading.ceilingSource, "card1 24.0 GiB");
});

Deno.test("amd — a chip with a large carve-out reads low", async () => {
    //  The known miss: the files do not say this is a chip, so its
    //  4 GiB carve-out is taken for a card's VRAM. Too low, never too
    //  high.
    const reading = await read({
        card0: { ...CHIP, mem_info_vram_total: bytes(4 * GIB) },
    });

    assertEquals(reading.ceilingBytes, 4 * GIB);
    assertEquals(reading.ceilingSource, "amdgpu card0 mem_info_vram_total");
});

Deno.test("amd — an Intel card0 is skipped for the AMD card1", async () => {
    const reading = await read({ card0: INTEL_CARD, card1: CARD });

    assertEquals(reading.ceilingBytes, 24 * GIB);
    assertEquals(reading.ceilingSource, "amdgpu card1 mem_info_vram_total");
});

Deno.test("amd — a card with no vendor file is skipped", async () => {
    //  A device that is not on the PCI bus has no vendor file.
    const reading = await read({ card0: {}, card1: CARD });

    assertEquals(reading.ceilingBytes, 24 * GIB);
    assertEquals(reading.ceilingSource, "amdgpu card1 mem_info_vram_total");
});

Deno.test("amd — a card whose vendor can't be read is no skip", async () => {
    //  It might be a second AMD device: here it is the card, and the
    //  chip's GTT alone would have stood as the ceiling.
    const reading = await read({
        card0: CHIP,
        card1: { ...CARD, vendor: new Deno.errors.PermissionDenied("no") },
    });

    assertEquals(reading.ceilingBytes, null);
    assertEquals(reading.usedBytes, null);
    assertStringIncludes(
        reading.ceilingSource,
        "/sys/class/drm/card1/device/vendor could not be read",
    );
    assertStringIncludes(
        reading.ceilingSource,
        "cannot tell whether card1 is an AMD device",
    );
});

Deno.test("amd — a vendor id in capitals is still AMD's", async () => {
    const reading = await read({ card0: { ...CARD, vendor: "0X1002\n" } });

    assertEquals(reading.ceilingBytes, 24 * GIB);
});

//  =====================================================================
//  read(): more than one device
//  =====================================================================

Deno.test("amd — two devices leave the ceiling unknown", async () => {
    const reading = await read({ card0: CARD, card1: CHIP });

    assertEquals(reading.ceilingBytes, null);
    assertStringIncludes(reading.ceilingSource, "2 AMD devices");
    assertStringIncludes(reading.ceilingSource, "card0 24.0 GiB");
    assertStringIncludes(reading.ceilingSource, "card1 120.0 GiB shared");
});

Deno.test("amd — two devices' usage is their sum", async () => {
    const reading = await read({ card0: CARD, card1: CHIP });

    assertEquals(reading.usedBytes, 3 * GIB + 300 * MIB + 20 * GIB);
    assertEquals(reading.usedSource, "amdgpu, summed over 2 devices");
});

Deno.test("amd — one unread device leaves the sum unknown", async () => {
    //  A sum that skipped the unread device would undercount.
    const reading = await read({
        card0: CARD,
        card1: { ...CARD, mem_info_vram_used: "?\n" },
    });

    assertEquals(reading.usedBytes, null);
    assertStringIncludes(reading.usedSource, "card1");
});

//  =====================================================================
//  read(): an NVIDIA driver that loaded after the pick
//  =====================================================================

Deno.test("amd — an NVIDIA driver loaded later voids the chip", async () => {
    //  A hybrid laptop that started in integrated mode. The chip's
    //  120 GiB GTT would stand as the ceiling while the backend loads
    //  on a far smaller NVIDIA card, and the config could not lower it.
    const reading = await read({ card0: CHIP }, MEMINFO, NVIDIA_HERE);

    assertEquals(reading.ceilingBytes, null);
    assertEquals(reading.usedBytes, null);
    assertStringIncludes(reading.ceilingSource, "NVIDIA driver is loaded now");
    assertStringIncludes(reading.ceilingSource, "restart saxbyd");
    assertEquals(reading.usedSource, reading.ceilingSource);
});

Deno.test("amd — it voids an AMD card's reading as well", async () => {
    const reading = await read({ card0: CARD }, MEMINFO, NVIDIA_HERE);

    assertEquals(reading.ceilingBytes, null);
});

Deno.test("amd — the NVIDIA driver is looked for at every read", async () => {
    let seen = NO_NVIDIA;

    const [listDir, readText] = fakeSysfs({ card0: CHIP });
    const readNow = () => AmdMemoryProbe.read(listDir, readText, () => seen);

    const before = await readNow();

    //  The driver loads while saxbyd runs.
    seen = NVIDIA_HERE;

    const after = await readNow();

    assertEquals(before.ceilingBytes, 120 * GIB);
    assertEquals(after.ceilingBytes, null);
});

Deno.test("amd — a look that could not be made is unknown too", async () => {
    const reading = await read({ card0: CHIP }, MEMINFO, NVIDIA_UNSEEN);

    assertEquals(reading.ceilingBytes, null);
    assertStringIncludes(
        reading.ceilingSource,
        "could not tell whether the NVIDIA driver is loaded",
    );
    assertStringIncludes(reading.ceilingSource, "/proc/driver/nvidia");
});

//  =====================================================================
//  read(): failures
//  =====================================================================

Deno.test("amd — no AMD device is unknown", async () => {
    assertEquals(await read({ card0: INTEL_CARD }), {
        ceilingBytes: null,
        ceilingSource: "no AMD device under /sys/class/drm",
        usedBytes: null,
        usedSource: "no AMD device under /sys/class/drm",
    });
});

Deno.test("amd — a /sys/class/drm that can't be listed says so", async () => {
    const reading = await AmdMemoryProbe.read(
        () => Promise.reject(new Deno.errors.NotFound("no drm")),
        () => Promise.reject(new Error("unreachable")),
        () => NO_NVIDIA,
    );

    assertEquals(reading.ceilingBytes, null);
    assertEquals(reading.usedBytes, null);
    assertStringIncludes(reading.ceilingSource, "/sys/class/drm");
    assertStringIncludes(reading.ceilingSource, "NotFound");
});

Deno.test("amd — missing memory files name the file", async () => {
    //  An AMD device on another driver has the vendor id and none of
    //  amdgpu's files.
    const reading = await read({ card0: { vendor: AMD } });

    assertEquals(reading.ceilingBytes, null);
    assertEquals(reading.usedBytes, null);
    assertStringIncludes(
        reading.ceilingSource,
        "/sys/class/drm/card0/device/mem_info_vram_total is not there",
    );
});

Deno.test("amd — an unreadable total is unknown, not 0", async () => {
    const reading = await read({
        card0: {
            ...CARD,
            mem_info_vram_total: new Deno.errors.PermissionDenied("no"),
        },
    });

    assertEquals(reading.ceilingBytes, null);
    assertEquals(reading.usedBytes, null);
    assertStringIncludes(reading.ceilingSource, "could not be read");
    assertStringIncludes(reading.ceilingSource, "PermissionDenied");
});

Deno.test("amd — an unreadable usage costs usage only", async () => {
    const reading = await read({
        card0: {
            ...CARD,
            mem_info_vram_used: new Deno.errors.PermissionDenied("no"),
        },
    });

    assertEquals(reading.ceilingBytes, 24 * GIB);
    assertEquals(reading.usedBytes, null);
    assertStringIncludes(reading.usedSource, "mem_info_vram_used");
});

Deno.test("amd — a total that is not a number is unknown", async () => {
    for (const content of ["garbage\n", "", "24 GiB\n", "-5\n", "1.5e10\n"]) {
        const reading = await read({
            card0: { ...CARD, mem_info_vram_total: content },
        });

        assertEquals(reading.ceilingBytes, null);
        assertStringIncludes(reading.ceilingSource, "mem_info_vram_total");
        assertStringIncludes(
            reading.ceilingSource,
            `holds "${content.trim()}", which is not a byte count to trust`,
        );
    }
});

//  =====================================================================
//  read(): numbers too large to be real
//  =====================================================================

Deno.test("amd — a -1 printed as unsigned is no ceiling", async () => {
    const reading = await read({
        card0: { ...CARD, mem_info_vram_total: `${UINT64_MAX}\n` },
    });

    assertEquals(reading.ceilingBytes, null);
    assertStringIncludes(reading.ceilingSource, UINT64_MAX);
    assertEquals(reading.usedBytes, null);
});

Deno.test("amd — 400 digits are no ceiling, not Infinity", async () => {
    const reading = await read({
        card0: { ...CARD, mem_info_vram_total: `${"9".repeat(400)}\n` },
    });

    assertEquals(reading.ceilingBytes, null);
    assertEquals(reading.ceilingSource.length < 250, true);
});

Deno.test("amd — a count JavaScript would round is no ceiling", async () => {
    //  2^53 + 1 reads as 2^53: close, and not what the file says.
    const reading = await read({
        card0: { ...CARD, mem_info_vram_total: "9007199254740993\n" },
    });

    assertEquals(reading.ceilingBytes, null);
});

Deno.test("amd — a card's VRAM past 1 TiB is not a card", async () => {
    //  4 PiB: a number JavaScript holds exactly, and still not one to
    //  trust.
    const reading = await read({
        card0: { ...CARD, mem_info_vram_total: bytes(4 * 2 ** 50) },
    });

    assertEquals(reading.ceilingBytes, null);
    assertStringIncludes(reading.ceilingSource, "mem_info_vram_total");
    assertStringIncludes(reading.ceilingSource, "past the 1024.0 GiB");

    //  The usage was readable, and is still reported.
    assertEquals(reading.usedBytes, 3 * GIB);
});

Deno.test("amd — a card of exactly 1 TiB is still a card", async () => {
    const reading = await read({
        card0: { ...CARD, mem_info_vram_total: bytes(1024 * GIB) },
    });

    assertEquals(reading.ceilingBytes, 1024 * GIB);
});

Deno.test("amd — a card's usage too large is unknown", async () => {
    const huge = await read({
        card0: { ...CARD, mem_info_vram_used: `${UINT64_MAX}\n` },
    });

    const past = await read({
        card0: { ...CARD, mem_info_vram_used: bytes(4 * 2 ** 50) },
    });

    assertEquals(huge.ceilingBytes, 24 * GIB);
    assertEquals(huge.usedBytes, null);
    assertEquals(past.ceilingBytes, 24 * GIB);
    assertEquals(past.usedBytes, null);
    assertStringIncludes(past.usedSource, "more in use than");
});

//  A usage count just under the largest number JavaScript holds
//  exactly. One of these is read; two of them added are not exact.
const NEARLY_UNSAFE = "9007199254740000\n";

Deno.test("amd — a chip's usage that adds past exact is not", async () => {
    //  Each file is a count to trust. Their sum is not, and a sum that
    //  JavaScript has rounded is not what the chip holds.
    const reading = await read({
        card0: {
            ...CHIP,
            mem_info_vram_used: NEARLY_UNSAFE,
            mem_info_gtt_used: NEARLY_UNSAFE,
        },
    });

    assertEquals(reading.usedBytes, null);
    assertStringIncludes(reading.usedSource, "card0");
    assertStringIncludes(reading.usedSource, "is not a byte count to trust");

    //  The ceiling does not come from usage, and is still read.
    assertEquals(reading.ceilingBytes, 120 * GIB);
});

Deno.test("amd — devices' usage that adds past exact is not", async () => {
    //  Each device's own usage is exact here. The total over both is
    //  not.
    const busy = {
        ...CHIP,
        mem_info_vram_used: bytes(0),
        mem_info_gtt_used: NEARLY_UNSAFE,
    };

    const reading = await read({ card0: busy, card1: busy });

    assertEquals(reading.usedBytes, null);
    assertStringIncludes(reading.usedSource, "summed over 2 devices");
    assertStringIncludes(reading.usedSource, "is not a byte count to trust");
});

Deno.test("amd — a chip's GTT of -1 as unsigned is no ceiling", async () => {
    const reading = await read({
        card0: { ...CHIP, mem_info_gtt_total: `${UINT64_MAX}\n` },
    });

    assertEquals(reading.ceilingBytes, null);
    assertStringIncludes(reading.ceilingSource, UINT64_MAX);
});

Deno.test("amd — a chip's GTT past the machine's RAM is not", async () => {
    //  GTT is system RAM. A limit set above the RAM there is cannot be
    //  what the GPU could hold.
    const reading = await read({
        card0: { ...CHIP, mem_info_gtt_total: bytes(256 * GIB) },
    });

    assertEquals(reading.ceilingBytes, null);
    assertStringIncludes(reading.ceilingSource, "mem_info_gtt_total");
    assertStringIncludes(reading.ceilingSource, "256.0 GiB");
    assertStringIncludes(reading.ceilingSource, "125.0 GiB of RAM");
});

Deno.test("amd — a chip's GTT of all the RAM is still read", async () => {
    const reading = await read({
        card0: { ...CHIP, mem_info_gtt_total: bytes(RAM_BYTES) },
    });

    assertEquals(reading.ceilingBytes, RAM_BYTES);
});

Deno.test("amd — a chip's GTT one byte past the RAM is not", async () => {
    const reading = await read({
        card0: { ...CHIP, mem_info_gtt_total: bytes(RAM_BYTES + 1) },
    });

    assertEquals(reading.ceilingBytes, null);
});

Deno.test("amd — sizes that round alike are given in bytes", async () => {
    //  One byte over reads "125.0 GiB, more than 125.0 GiB" in GiB,
    //  which says the opposite of what happened.
    const reading = await read({
        card0: { ...CHIP, mem_info_gtt_total: bytes(RAM_BYTES + 1) },
    });

    assertEquals(
        reading.ceilingSource,
        "/sys/class/drm/card0/device/mem_info_gtt_total is " +
            `${RAM_BYTES + 1} bytes, more than this machine's ` +
            `${RAM_BYTES} bytes of RAM`,
    );
});

Deno.test("amd — sizes that round apart stay in GiB", async () => {
    //  128 GiB set on a machine sold as 128 GB, where Linux sees less.
    const reading = await read(
        { card0: { ...CHIP, mem_info_gtt_total: bytes(128 * GIB) } },
        "MemTotal:       131000000 kB\n",
    );

    assertEquals(reading.ceilingBytes, null);
    assertEquals(
        reading.ceilingSource,
        "/sys/class/drm/card0/device/mem_info_gtt_total is 128.0 GiB, " +
            "more than this machine's 124.9 GiB of RAM",
    );
});

Deno.test("amd — a chip with no readable meminfo is unknown", async () => {
    //  Without the machine's RAM the GTT cannot be checked, and an
    //  unchecked total is not a ceiling.
    const reading = await read(
        { card0: CHIP },
        new Deno.errors.PermissionDenied("no"),
    );

    assertEquals(reading.ceilingBytes, null);
    assertStringIncludes(reading.ceilingSource, "/proc/meminfo");
    assertStringIncludes(reading.ceilingSource, "PermissionDenied");

    //  Usage needs no bound from meminfo, and is still reported.
    assertEquals(reading.usedBytes, 300 * MIB + 20 * GIB);
});

Deno.test("amd — a chip with no MemTotal is unknown", async () => {
    const reading = await read({ card0: CHIP }, "MemFree: 1 kB\n");

    assertEquals(reading.ceilingBytes, null);
    assertStringIncludes(reading.ceilingSource, "no MemTotal");
});

Deno.test("amd — a MemTotal too large to hold is not a bound", async () => {
    const reading = await read(
        { card0: CHIP },
        `MemTotal: ${"9".repeat(400)} kB\n`,
    );

    assertEquals(reading.ceilingBytes, null);
    assertStringIncludes(reading.ceilingSource, "no MemTotal to trust");
});

Deno.test("amd — a card is read without /proc/meminfo", async () => {
    //  A card's memory is its own, so the machine's RAM bounds nothing.
    const reading = await read(
        { card0: CARD },
        new Deno.errors.PermissionDenied("no"),
    );

    assertEquals(reading.ceilingBytes, 24 * GIB);
});

Deno.test("amd — a chip with no GTT total is unknown", async () => {
    const { mem_info_gtt_total: _gone, ...files } = CHIP;
    const reading = await read({ card0: files });

    assertEquals(reading.ceilingBytes, null);
    assertStringIncludes(reading.ceilingSource, "mem_info_gtt_total");
});

Deno.test("amd — a chip with a GTT total of 0 is unknown", async () => {
    const reading = await read({
        card0: { ...CHIP, mem_info_gtt_total: bytes(0) },
    });

    assertEquals(reading.ceilingBytes, null);
    assertStringIncludes(reading.ceilingSource, "is 0");
});

Deno.test("amd — a chip missing one usage file has no usage", async () => {
    //  VRAM used alone would undercount what the chip holds.
    const { mem_info_gtt_used: _gone, ...files } = CHIP;
    const reading = await read({ card0: files });

    assertEquals(reading.ceilingBytes, 120 * GIB);
    assertEquals(reading.usedBytes, null);
});

//  =====================================================================
//  isSharedMemoryCeiling()
//  =====================================================================
//  The systemd-run limiter caps system RAM only when this says yes,
//  and a ceiling's source is all it has to go on.

Deno.test("amd — a chip's ceiling is known as shared memory", async () => {
    const reading = await read({ card0: CHIP });

    assertEquals(isSharedMemoryCeiling(reading.ceilingSource), true);
});

Deno.test("amd — a card's ceiling is not shared memory", async () => {
    const reading = await read({ card0: CARD });

    assertEquals(isSharedMemoryCeiling(reading.ceilingSource), false);
});

Deno.test("amd — a chip's source inside a longer one still counts", () => {
    //  The broker quotes the reading's source when memory.ceiling_gib
    //  differs from it. The machine is a chip either way.
    const lowered = "memory.ceiling_gib, set below the 120.0 GiB from " +
        "amdgpu card0 mem_info_gtt_total (shared memory)";

    assertEquals(isSharedMemoryCeiling(lowered), true);
});

Deno.test("amd — a chip whose GTT was refused is not one", async () => {
    //  Nothing was read from the chip, so its ceiling can only come
    //  from the config, and the reason is not a chip's source.
    const reading = await read({
        card0: { ...CHIP, mem_info_gtt_total: bytes(128 * GIB) },
    });

    assertEquals(reading.ceilingBytes, null);
    assertEquals(isSharedMemoryCeiling(reading.ceilingSource), false);
    assertEquals(
        isSharedMemoryCeiling(
            `memory.ceiling_gib, because ${reading.ceilingSource}`,
        ),
        false,
    );
});

Deno.test("amd — a chip beside a card is not shared memory", async () => {
    const reading = await read({ card0: CHIP, card1: CARD });

    assertEquals(isSharedMemoryCeiling(reading.ceilingSource), false);
});

Deno.test("amd — no other source is shared memory", () => {
    const sources = [
        "nvidia-smi memory.total",
        "iogpu.wired_limit_mb",
        "memory.ceiling_gib, because no NVIDIA driver and no AMD " +
        "device was found",
        "",
        null,
        undefined,
    ];

    for (const source of sources) {
        assertEquals(isSharedMemoryCeiling(source), false, String(source));
    }
});

//  =====================================================================
//  isSupported()
//  =====================================================================

const DEVICE_FOUND = { found: true, problem: null };
const DEVICE_NOT_FOUND = { found: false, problem: null };

const DEVICE_UNSEEN = {
    found: false,
    problem: "/sys/class/drm could not be read (PermissionDenied)",
};

function supported(os, sighting) {
    return AmdMemoryProbe.isSupported(os, () => sighting);
}

Deno.test("amd — picked on Linux with an AMD device", () => {
    assertEquals(supported("linux", DEVICE_FOUND), true);
});

Deno.test("amd — not picked on Linux without one", () => {
    assertEquals(supported("linux", DEVICE_NOT_FOUND), false);
});

Deno.test("amd — not picked when it could not look", () => {
    //  The fallback probe carries the reason; see linux.test.js.
    assertEquals(supported("linux", DEVICE_UNSEEN), false);
});

Deno.test("amd — the config may lower its ceiling", () => {
    assertEquals(AmdMemoryProbe.configLowersCeiling, true);
});

Deno.test("amd — never picked off Linux, sysfs unread", () => {
    let asked = false;

    const picked = AmdMemoryProbe.isSupported("darwin", () => {
        asked = true;

        return DEVICE_FOUND;
    });

    assertEquals(picked, false);
    assertEquals(asked, false);
});
