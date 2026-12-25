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

function wrap(reservedBytes, overrides) {
    return SystemdRunLimiter.wrap({ reservedBytes }, fakeHost(overrides));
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
        "--",
    ]);
});

Deno.test("systemd-run — the message says what is not capped", () => {
    const got = wrap(GIB);

    assertStringIncludes(got.summary, "MemoryMax=1073741824");
    assertStringIncludes(got.summary, "system RAM");
    assertStringIncludes(got.summary, "GPU card is not capped");
});

Deno.test("systemd-run — the cap is the reservation, to the byte", () => {
    const got = wrap(GIB + 1);

    assertEquals(got.prefix[3], "--property=MemoryMax=1073741825");
});

//  =====================================================================
//  When it does not: no cap, and the reason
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
