import { assertEquals, assertStringIncludes } from "@std/assert";
import { SystemdRunLimiter } from "./systemd-run.js";

//  =====================================================================
//  Fixtures
//  =====================================================================
//  A made-up Linux host. Nothing here starts systemd-run or reads a
//  real file: the run on a Linux machine is still owed (issue #36).

const GIB = 2 ** 30;

const UID = 1000;
const RUNTIME_DIR = "/run/user/1000";
const SOCKET = "/run/user/1000/systemd/private";

const CONTROLLERS = "/sys/fs/cgroup/user.slice/user-1000.slice/" +
    "user@1000.service/cgroup.controllers";

//  What a systemd user manager is handed on a current distribution.
const DELEGATED = "cpuset cpu io memory pids\n";

/**
 * A host where the cap applies, with the parts a test changes.
 * `files` maps a path to its text; a path mapped to null exists but
 * has no text to read.
 */
function fakeHost(overrides = {}) {
    const files = {
        "/usr/bin/systemd-run": null,
        [SOCKET]: null,
        [CONTROLLERS]: DELEGATED,
        ...overrides.files,
    };

    const env = { XDG_RUNTIME_DIR: RUNTIME_DIR, ...overrides.env };

    return {
        env: (name) => env[name],
        exists: (path) => files[path] !== undefined,
        readText: (path) => {
            if (typeof files[path] !== "string") {
                throw new Deno.errors.NotFound(path);
            }

            return files[path];
        },
        uid: overrides.uid ?? (() => UID),
    };
}

//  Where a reservation's ceiling came from, as the reserve reply gives
//  it. The cap is for the first of these and no other.
const CHIP = {
    ceilingBytes: 120 * GIB,
    ceilingSource: "amdgpu card0 mem_info_gtt_total (shared memory)",
};

const NVIDIA_CARD = {
    ceilingBytes: 4 * GIB,
    ceilingSource: "nvidia-smi memory.total",
};

const AMD_CARD = {
    ceilingBytes: 24 * GIB,
    ceilingSource: "amdgpu card0 mem_info_vram_total",
};

const CHIPS_ONLY = "the RAM cap is set only when the ceiling was read " +
    "from a shared-memory chip, where GPU memory is system RAM; " +
    "nothing caps what the job holds on a GPU card";

function wrap(reservedBytes, overrides, ceiling = CHIP) {
    return SystemdRunLimiter.wrap(
        { reservedBytes, ...ceiling },
        fakeHost(overrides),
    );
}

//  =====================================================================
//  When it applies
//  =====================================================================

Deno.test("systemd-run — the job goes in a scope with MemoryMax", () => {
    const got = wrap(12 * GIB);

    assertEquals(got.prefix, [
        "/usr/bin/systemd-run",
        "--user",
        "--scope",
        "--property=MemoryMax=12884901888",
        "--property=MemorySwapMax=0",
        "--",
    ]);
});

Deno.test("systemd-run — the job gets no swap to grow into", () => {
    //  With swap on, MemoryMax alone moves a job at its cap out to
    //  swap, where it keeps growing. The two always go together.
    const sizes = [1, GIB, 12 * GIB, 120 * GIB];

    for (const size of sizes) {
        const got = wrap(size);

        assertEquals(
            got.prefix.includes("--property=MemorySwapMax=0"),
            true,
            String(size),
        );
        assertEquals(got.prefix.at(-1), "--");
    }
});

Deno.test("systemd-run — the message names both limits", () => {
    const got = wrap(GIB);

    assertStringIncludes(
        got.summary,
        "MemoryMax=1073741824 and MemorySwapMax=0",
    );
});

Deno.test("systemd-run — the message says what is capped", () => {
    const got = wrap(GIB);

    assertStringIncludes(got.summary, "MemoryMax=1073741824");
    assertStringIncludes(got.summary, "system RAM");
    assertStringIncludes(got.summary, "shared-memory chip");
});

Deno.test("systemd-run — the cap is the reservation, to the byte", () => {
    const got = wrap(GIB + 1);

    assertEquals(got.prefix[3], "--property=MemoryMax=1073741825");
});

Deno.test("systemd-run — a chip the config lowered is still a chip", () => {
    //  The broker quotes the chip's source when memory.ceiling_gib is
    //  below it. The machine has not changed.
    const got = wrap(GIB, {}, {
        ceilingBytes: 96 * GIB,
        ceilingSource: "memory.ceiling_gib at 96.0 GiB, below the " +
            "120.0 GiB from amdgpu card0 mem_info_gtt_total (shared memory)",
    });

    assertEquals(got.problem, undefined);
    assertEquals(got.prefix[0], "/usr/bin/systemd-run");
});

//  =====================================================================
//  A machine with a GPU card: no cap, and one line that says so
//  =====================================================================
//  The reservation's size is GPU memory. On a card that is the wrong
//  number for system RAM, and MemoryMax caps nothing on the card.

Deno.test("systemd-run — on an NVIDIA card, no cap is set", () => {
    const got = wrap(GIB, {}, NVIDIA_CARD);

    assertEquals(got.prefix, undefined);
    assertEquals(
        got.problem,
        `the ceiling came from nvidia-smi memory.total, and ${CHIPS_ONLY}`,
    );
});

Deno.test("systemd-run — on an AMD card, no cap is set", () => {
    const got = wrap(GIB, {}, AMD_CARD);

    assertEquals(got.prefix, undefined);
    assertStringIncludes(got.problem, "amdgpu card0 mem_info_vram_total");
    assertStringIncludes(got.problem, CHIPS_ONLY);
});

Deno.test("systemd-run — the reason is one line", () => {
    assertEquals(wrap(GIB, {}, NVIDIA_CARD).problem.includes("\n"), false);
});

Deno.test("systemd-run — a card the config lowered is still a card", () => {
    const got = wrap(GIB, {}, {
        ceilingBytes: 3 * GIB,
        ceilingSource: "memory.ceiling_gib at 3.0 GiB, below the 4.0 GiB " +
            "from nvidia-smi memory.total",
    });

    assertEquals(got.prefix, undefined);
    assertStringIncludes(got.problem, CHIPS_ONLY);
});

Deno.test("systemd-run — a ceiling from the config alone gets no cap", () => {
    //  Nothing was read from the machine, so nothing says its GPU
    //  memory is system RAM. That holds for a chip whose GTT was
    //  refused, too.
    const got = wrap(GIB, {}, {
        ceilingBytes: 16 * GIB,
        ceilingSource: "memory.ceiling_gib, because no NVIDIA driver " +
            "and no AMD device was found",
    });

    assertEquals(got.prefix, undefined);
    assertStringIncludes(got.problem, "the ceiling came from memory.");
    assertStringIncludes(got.problem, CHIPS_ONLY);
});

Deno.test("systemd-run — an unknown ceiling gets no cap", () => {
    //  As --no-broker meets it, when its own reading failed.
    const got = wrap(GIB, {}, {
        ceilingBytes: null,
        ceilingSource: "/usr/bin/nvidia-smi gave no answer in 5 s",
    });

    assertEquals(got.prefix, undefined);
    assertStringIncludes(
        got.problem,
        "the ceiling is unknown (/usr/bin/nvidia-smi gave no answer",
    );
});

Deno.test("systemd-run — no source at all gets no cap", () => {
    const got = wrap(GIB, {}, { ceilingBytes: null, ceilingSource: null });

    assertEquals(got.prefix, undefined);
    assertStringIncludes(
        got.problem,
        "nothing says where the ceiling came from",
    );
});

Deno.test("systemd-run — on a card, the machine is the reason given", () => {
    //  Nothing about systemd matters on a card. Naming a missing
    //  systemd-run would send someone to install it for nothing.
    const got = wrap(
        GIB,
        {
            files: { "/usr/bin/systemd-run": undefined },
            env: { XDG_RUNTIME_DIR: undefined },
        },
        NVIDIA_CARD,
    );

    assertStringIncludes(got.problem, "nvidia-smi memory.total");
});

Deno.test("systemd-run — on a card, a bad size is not the reason", () => {
    const got = wrap(0, {}, NVIDIA_CARD);

    assertStringIncludes(got.problem, CHIPS_ONLY);
});

//  =====================================================================
//  On a chip, when it does not apply: no cap, and the reason
//  =====================================================================

Deno.test("systemd-run — no systemd-run, no cap", () => {
    const got = wrap(GIB, { files: { "/usr/bin/systemd-run": undefined } });

    assertEquals(got.prefix, undefined);
    assertEquals(got.problem, "/usr/bin/systemd-run is not there");
});

Deno.test("systemd-run — no XDG_RUNTIME_DIR, no cap", () => {
    const got = wrap(GIB, { env: { XDG_RUNTIME_DIR: undefined } });

    assertStringIncludes(got.problem, "XDG_RUNTIME_DIR is not set");
});

Deno.test("systemd-run — no user manager socket, no cap", () => {
    const got = wrap(GIB, { files: { [SOCKET]: undefined } });

    assertStringIncludes(got.problem, "no systemd user manager");
    assertStringIncludes(got.problem, SOCKET);
});

Deno.test("systemd-run — no memory controller, no cap", () => {
    //  systemd would make the scope and the kernel would enforce
    //  nothing: a cap in name only.
    const got = wrap(GIB, { files: { [CONTROLLERS]: "cpu pids\n" } });

    assertStringIncludes(got.problem, "memory controller is not handed");
    assertStringIncludes(got.problem, CONTROLLERS);
    assertStringIncludes(got.problem, "would not be enforced");
});

Deno.test("systemd-run — a name that only holds 'memory' is no cap", () => {
    //  The controllers file is a list of names. "memory" has to be one
    //  of them, whole: a longer name with those letters in it is some
    //  other controller, and nothing would enforce the cap.
    const lists = [
        "cpu nomemory pids\n",
        "cpu memory.something pids\n",
        "cpu memoryx pids\n",
        "hugememory\n",
    ];

    for (const list of lists) {
        const got = wrap(GIB, { files: { [CONTROLLERS]: list } });

        assertEquals(got.prefix, undefined, list);
        assertStringIncludes(got.problem, "memory controller is not handed");
    }
});

Deno.test("systemd-run — 'memory' is found wherever it sits", () => {
    const lists = [
        "memory\n",
        "memory pids\n",
        "cpu io memory\n",
        "cpuset\tcpu  memory\n",
    ];

    for (const list of lists) {
        const got = wrap(GIB, { files: { [CONTROLLERS]: list } });

        assertEquals(got.problem, undefined, list);
    }
});

Deno.test("systemd-run — an empty controller list is no cap", () => {
    const got = wrap(GIB, { files: { [CONTROLLERS]: "\n" } });

    assertStringIncludes(got.problem, "memory controller is not handed");
});

Deno.test("systemd-run — no controllers file is no cap", () => {
    //  The legacy (v1) cgroup hierarchy has no such file.
    const got = wrap(GIB, { files: { [CONTROLLERS]: undefined } });

    assertStringIncludes(got.problem, CONTROLLERS);
    assertStringIncludes(got.problem, "could not be read");
});

Deno.test("systemd-run — a user id that can't be read is no cap", () => {
    const got = wrap(GIB, {
        uid: () => {
            throw new Deno.errors.NotCapable("sys");
        },
    });

    assertStringIncludes(got.problem, "user id could not be read");
});

Deno.test("systemd-run — a reservation of 0 bytes is not sent", () => {
    //  MemoryMax=0 would stop the job at once.
    const got = wrap(0);

    assertStringIncludes(got.problem, "MemoryMax of 0");
});

Deno.test("systemd-run — a size that is not whole bytes is not sent", () => {
    const got = wrap(1.5);

    assertStringIncludes(got.problem, "not a whole number of bytes");
});

Deno.test("systemd-run — the first failed check is the one named", () => {
    const got = wrap(GIB, {
        files: { "/usr/bin/systemd-run": undefined, [SOCKET]: undefined },
        env: { XDG_RUNTIME_DIR: undefined },
    });

    assertEquals(got.problem, "/usr/bin/systemd-run is not there");
});

//  =====================================================================
//  Which OS it is for
//  =====================================================================

Deno.test("systemd-run — it is for Linux, and for nothing else", () => {
    assertEquals(SystemdRunLimiter.isSupported("linux"), true);
    assertEquals(SystemdRunLimiter.isSupported("darwin"), false);
    assertEquals(SystemdRunLimiter.isSupported("windows"), false);
});
