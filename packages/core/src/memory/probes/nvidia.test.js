import { assertEquals, assertStringIncludes } from "@std/assert";
import { NvidiaMemoryProbe, parseCards, runProgram } from "./nvidia.js";

//  =====================================================================
//  Fixtures
//  =====================================================================
//  Written from nvidia-smi's documented output for
//  `--query-gpu=memory.total,memory.used --format=csv,noheader,nounits`.
//  None of it was captured from a card: the run on hardware is still
//  owed (issue #36). Nothing here starts a program.

const MIB = 2 ** 20;

//  A 4 GiB card, the size of a Quadro T2000.
const ONE_CARD = "4096, 312\n";

//  Two 24 GiB cards, one of them nearly full.
const TWO_CARDS = "24576, 1024\n24576, 20480\n";

//  What nvidia-smi prints, with exit code 9, when the kernel module
//  is not loaded.
const DRIVER_NOT_LOADED = "NVIDIA-SMI has failed because it couldn't " +
    "communicate with the NVIDIA driver. Make sure that the latest " +
    "NVIDIA driver is installed and running.\n\n";

const DRIVER_NOT_LOADED_CODE = 9;

function ran(stdout, code = 0, stderr = "") {
    return { code, stdout, stderr, problem: null };
}

function failedToRun(problem) {
    return { code: -1, stdout: "", stderr: "", problem };
}

//  A runner that records what it was asked to start.
function fakeRun(result, calls = []) {
    return (path, args) => {
        calls.push({ path, args });

        return Promise.resolve(result);
    };
}

function read(result) {
    return NvidiaMemoryProbe.read(fakeRun(result));
}

//  =====================================================================
//  Parser
//  =====================================================================

Deno.test("nvidia — a card's MiB read as bytes", () => {
    assertEquals(parseCards(ONE_CARD), [{
        line: "4096, 312",
        totalBytes: 4096 * MIB,
        usedBytes: 312 * MIB,
    }]);
});

Deno.test("nvidia — each line is one card", () => {
    assertEquals(parseCards(TWO_CARDS).length, 2);
});

Deno.test("nvidia — [N/A] reads as null, never as 0", () => {
    const [card] = parseCards("4096, [N/A]\n");

    assertEquals(card.totalBytes, 4096 * MIB);
    assertEquals(card.usedBytes, null);
});

Deno.test("nvidia — a line of the wrong shape reads as null", () => {
    const [card] = parseCards("0, 4096, 312\n");

    assertEquals(card.totalBytes, null);
    assertEquals(card.usedBytes, null);
});

//  =====================================================================
//  read()
//  =====================================================================

Deno.test("nvidia — the query is run by absolute path", async () => {
    const calls = [];

    await NvidiaMemoryProbe.read(fakeRun(ran(ONE_CARD), calls));

    assertEquals(calls, [{
        path: "/usr/bin/nvidia-smi",
        args: [
            "--query-gpu=memory.total,memory.used",
            "--format=csv,noheader,nounits",
        ],
    }]);
});

Deno.test("nvidia — one card's total is the ceiling", async () => {
    assertEquals(await read(ran(ONE_CARD)), {
        ceilingBytes: 4096 * MIB,
        ceilingSource: "nvidia-smi memory.total",
        usedBytes: 312 * MIB,
        usedSource: "nvidia-smi memory.used",
    });
});

Deno.test("nvidia — two cards leave the ceiling unknown", async () => {
    //  Neither the sum nor one card is true of a single budget, and a
    //  measured ceiling could not be corrected from the config.
    const reading = await read(ran(TWO_CARDS));

    assertEquals(reading.ceilingBytes, null);
    assertStringIncludes(reading.ceilingSource, "2 cards");
    assertStringIncludes(reading.ceilingSource, "24.0 GiB, 24.0 GiB");
});

Deno.test("nvidia — two cards' usage is their sum", async () => {
    const reading = await read(ran(TWO_CARDS));

    assertEquals(reading.usedBytes, (1024 + 20480) * MIB);
    assertStringIncludes(reading.usedSource, "summed over 2 cards");
});

Deno.test("nvidia — a total of [N/A] is unknown, not 0", async () => {
    const reading = await read(ran("[N/A], [N/A]\n"));

    assertEquals(reading.ceilingBytes, null);
    assertEquals(reading.usedBytes, null);
    assertStringIncludes(reading.ceilingSource, "[N/A], [N/A]");
});

Deno.test("nvidia — [Not Supported] usage costs usage only", async () => {
    const reading = await read(ran("4096, [Not Supported]\n"));

    assertEquals(reading.ceilingBytes, 4096 * MIB);
    assertEquals(reading.usedBytes, null);
    assertStringIncludes(reading.usedSource, "[Not Supported]");
});

Deno.test("nvidia — one unread card leaves both cards unknown", async () => {
    //  A sum that skipped the unread card would undercount.
    const reading = await read(ran("24576, 1024\n24576, [N/A]\n"));

    assertEquals(reading.ceilingBytes, null);
    assertEquals(reading.usedBytes, null);
});

Deno.test("nvidia — a total of 0 is unknown, not a ceiling", async () => {
    const reading = await read(ran("0, 0\n"));

    assertEquals(reading.ceilingBytes, null);
    assertStringIncludes(reading.ceilingSource, "memory.total of 0");
});

Deno.test("nvidia — a -1 printed as unsigned is no ceiling", async () => {
    //  18446744073709551615 MiB once read as 1.9e25 bytes, and the
    //  broker admitted a 500 GiB job against it.
    const reading = await read(ran("18446744073709551615, 312\n"));

    assertEquals(reading.ceilingBytes, null);
    assertStringIncludes(reading.ceilingSource, "18446744073709551615");

    //  The usage on that line was readable, and is still reported.
    assertEquals(reading.usedBytes, 312 * MIB);
});

Deno.test("nvidia — 400 digits are no ceiling, not Infinity", async () => {
    const reading = await read(ran(`${"9".repeat(400)}, 312\n`));

    assertEquals(reading.ceilingBytes, null);
    assertStringIncludes(reading.ceilingSource, "99999");
    assertEquals(reading.ceilingSource.length < 200, true);
});

Deno.test("nvidia — a total past 1 TiB is not a card", async () => {
    //  4294967295 MiB, a -1 in 32 bits, is 4 PiB: a number JavaScript
    //  holds exactly, and still not one to trust.
    const reading = await read(ran("4294967295, 312\n"));

    assertEquals(reading.ceilingBytes, null);
    assertStringIncludes(reading.ceilingSource, "4294967295, 312");
    assertStringIncludes(reading.ceilingSource, "1024.0 GiB");
    assertEquals(reading.usedBytes, 312 * MIB);
});

Deno.test("nvidia — a total of exactly 1 TiB is still a card", async () => {
    const reading = await read(ran("1048576, 312\n"));

    assertEquals(reading.ceilingBytes, 1048576 * MIB);
});

Deno.test("nvidia — a total 1 MiB past 1 TiB is not", async () => {
    const reading = await read(ran("1048577, 312\n"));

    assertEquals(reading.ceilingBytes, null);
});

Deno.test("nvidia — usage too large to be a card is unknown", async () => {
    const huge = await read(ran("4096, 18446744073709551615\n"));
    const past = await read(ran("4096, 4294967295\n"));

    //  The total on each line was readable, and is still the ceiling.
    assertEquals(huge.ceilingBytes, 4096 * MIB);
    assertEquals(huge.usedBytes, null);
    assertEquals(past.ceilingBytes, 4096 * MIB);
    assertEquals(past.usedBytes, null);
    assertStringIncludes(past.usedSource, "more in use than");
});

Deno.test("nvidia — one card too large leaves both unknown", async () => {
    const reading = await read(ran("24576, 1024\n4294967295, 1024\n"));

    assertEquals(reading.ceilingBytes, null);
    assertStringIncludes(reading.ceilingSource, "4294967295");
});

Deno.test("nvidia — a driver that is not loaded says so", async () => {
    const reading = await read(
        ran(DRIVER_NOT_LOADED, DRIVER_NOT_LOADED_CODE),
    );

    assertEquals(reading.ceilingBytes, null);
    assertEquals(reading.usedBytes, null);
    assertStringIncludes(reading.ceilingSource, "exited 9");
    assertStringIncludes(reading.ceilingSource, "NVIDIA-SMI has failed");
    assertEquals(reading.usedSource, reading.ceilingSource);
});

Deno.test("nvidia — a failed run's numbers are not trusted", async () => {
    //  Readable numbers beside a non-zero exit are still a failure:
    //  the program said so itself.
    const reading = await read(ran(ONE_CARD, 1));

    assertEquals(reading.ceilingBytes, null);
    assertEquals(reading.usedBytes, null);
    assertStringIncludes(reading.ceilingSource, 'exited 1: "4096, 312"');
});

Deno.test("nvidia — an error on stderr is quoted too", async () => {
    const reading = await read(ran("", 255, "Unknown Error\n"));

    assertStringIncludes(reading.ceilingSource, 'exited 255: "Unknown Error"');
});

Deno.test("nvidia — a silent failure still names its exit code", async () => {
    const reading = await read(ran("", 12));

    assertEquals(reading.ceilingSource, "/usr/bin/nvidia-smi exited 12");
});

Deno.test("nvidia — a long error is cut short in the reason", async () => {
    const reading = await read(ran(`${"x".repeat(500)}\n`, 255));

    assertEquals(reading.ceilingSource.length < 200, true);
});

Deno.test("nvidia — a missing program names the path it tried", async () => {
    const reading = await read(failedToRun("is not there"));

    assertEquals(reading, {
        ceilingBytes: null,
        ceilingSource: "/usr/bin/nvidia-smi is not there",
        usedBytes: null,
        usedSource: "/usr/bin/nvidia-smi is not there",
    });
});

Deno.test("nvidia — no answer in time is unknown", async () => {
    const reading = await read(failedToRun("gave no answer in 5 s"));

    assertEquals(reading.ceilingBytes, null);
    assertStringIncludes(reading.ceilingSource, "gave no answer in 5 s");
});

Deno.test("nvidia — garbage is unknown and quoted", async () => {
    const reading = await read(ran("<html>502 Bad Gateway</html>\n"));

    assertEquals(reading.ceilingBytes, null);
    assertEquals(reading.usedBytes, null);
    assertStringIncludes(reading.ceilingSource, "502 Bad Gateway");
});

Deno.test("nvidia — numbers with units are not trusted", async () => {
    //  Without `nounits` the MiB would be in the field. A number the
    //  probe did not ask for in this form is not read at all.
    const reading = await read(ran("4096 MiB, 312 MiB\n"));

    assertEquals(reading.ceilingBytes, null);
    assertEquals(reading.usedBytes, null);
});

Deno.test("nvidia — no card listed is unknown", async () => {
    const reading = await read(ran("\n"));

    assertEquals(reading, {
        ceilingBytes: null,
        ceilingSource: "nvidia-smi listed no card",
        usedBytes: null,
        usedSource: "nvidia-smi listed no card",
    });
});

//  =====================================================================
//  isSupported()
//  =====================================================================

const DRIVER_FOUND = { found: true, problem: null };
const DRIVER_NOT_FOUND = { found: false, problem: null };

const DRIVER_UNSEEN = {
    found: false,
    problem: "/proc/driver/nvidia could not be read (PermissionDenied)",
};

function supported(os, sighting) {
    return NvidiaMemoryProbe.isSupported(os, () => sighting);
}

Deno.test("nvidia — picked on Linux with the driver loaded", () => {
    assertEquals(supported("linux", DRIVER_FOUND), true);
});

Deno.test("nvidia — not picked on Linux without the driver", () => {
    assertEquals(supported("linux", DRIVER_NOT_FOUND), false);
});

Deno.test("nvidia — not picked when it could not look", () => {
    //  The fallback probe carries the reason; see linux.test.js.
    assertEquals(supported("linux", DRIVER_UNSEEN), false);
});

Deno.test("nvidia — never picked off Linux, driver unasked", () => {
    let asked = false;

    const picked = NvidiaMemoryProbe.isSupported("darwin", () => {
        asked = true;

        return DRIVER_FOUND;
    });

    assertEquals(picked, false);
    assertEquals(asked, false);
});

//  =====================================================================
//  The runner
//  =====================================================================
//  read() above is handed a made-up result. These run the real
//  runner, with the one call that starts a program passed in, and
//  once with nothing passed in at all.

const SMI_PATH = "/usr/bin/nvidia-smi";

//  A short limit, so the tests that wait for it are quick.
const SHORT_MS = 10;

//  True when this test run may start nvidia-smi, as under `-A`. The
//  suite's own task grants /bin/kill and nothing else.
const MAY_RUN_SMI = Deno.permissions.querySync({
    name: "run",
    command: SMI_PATH,
}).state === "granted";

function bytes(text) {
    return new TextEncoder().encode(text);
}

function exited(code, stdout, stderr = "") {
    return { code, stdout: bytes(stdout), stderr: bytes(stderr) };
}

function pause(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

//  A runner that lost its time limit would never answer, and a plain
//  await on it would hang the whole suite. This gives up instead, so
//  the test fails.
const STILL_WAITING = "the runner is still waiting";
const GIVE_UP_MS = 2000;

async function answerOf(running) {
    let timer = null;

    const gaveUp = new Promise((resolve) => {
        timer = setTimeout(() => resolve(STILL_WAITING), GIVE_UP_MS);
    });

    try {
        return await Promise.race([running, gaveUp]);
    } finally {
        clearTimeout(timer);
    }
}

Deno.test("nvidia runner — output comes back as text", async () => {
    const calls = [];

    const start = (path, args, signal) => {
        calls.push({ path, args, signal });

        return Promise.resolve(exited(0, ONE_CARD, "a warning\n"));
    };

    const result = await runProgram(SMI_PATH, ["--query"], start);

    assertEquals(result, {
        code: 0,
        stdout: ONE_CARD,
        stderr: "a warning\n",
        problem: null,
    });
    assertEquals(calls[0].path, SMI_PATH);
    assertEquals(calls[0].args, ["--query"]);

    //  It answered in time, so it was not told to stop.
    assertEquals(calls[0].signal.aborted, false);
});

Deno.test("nvidia runner — a non-zero exit is passed on as is", async () => {
    const start = () => Promise.resolve(exited(9, DRIVER_NOT_LOADED));
    const result = await runProgram(SMI_PATH, [], start);

    assertEquals(result.code, DRIVER_NOT_LOADED_CODE);
    assertEquals(result.stdout, DRIVER_NOT_LOADED);
    assertEquals(result.problem, null);
});

Deno.test("nvidia runner — no answer in time ends the wait", async () => {
    let signal = null;

    //  A program that never answers: stuck inside the driver.
    const start = (_path, _args, given) => {
        signal = given;

        return new Promise(() => {});
    };

    const result = await answerOf(
        runProgram(SMI_PATH, [], start, SHORT_MS),
    );

    assertEquals(result, {
        code: -1,
        stdout: "",
        stderr: "",
        problem: "gave no answer in 0.01 s",
    });

    //  And the program was told to stop.
    assertEquals(signal.aborted, true);
});

Deno.test("nvidia runner — with no limit given, it is 5 s", async () => {
    //  The docs promise an answer or an unknown within five seconds.
    //  The runner's own limit is caught here as it is asked for, and
    //  a short one handed back in its place, so the test neither
    //  waits five seconds nor can hang.
    const realTimeout = AbortSignal.timeout;
    const asked = [];

    AbortSignal.timeout = (ms) => {
        asked.push(ms);

        return realTimeout.call(AbortSignal, SHORT_MS);
    };

    let result;

    try {
        result = await answerOf(
            runProgram(SMI_PATH, [], () => new Promise(() => {})),
        );
    } finally {
        AbortSignal.timeout = realTimeout;
    }

    assertEquals(asked, [5000]);
    assertEquals(result.problem, "gave no answer in 5 s");
});

Deno.test("nvidia runner — a late failure is held", async () => {
    //  The program dies after the time ran out. Nobody is waiting for
    //  it by then, and that must not surface as an unhandled error,
    //  which would fail this test.
    const start = () =>
        new Promise((_resolve, reject) => {
            setTimeout(() => reject(new Error("died late")), SHORT_MS * 2);
        });

    const result = await runProgram(SMI_PATH, [], start, SHORT_MS);

    await pause(SHORT_MS * 3);

    assertEquals(result.problem, "gave no answer in 0.01 s");
});

Deno.test("nvidia runner — a missing program is 'not there'", async () => {
    const start = () => Promise.reject(new Deno.errors.NotFound("no"));
    const result = await runProgram(SMI_PATH, [], start);

    assertEquals(result, {
        code: -1,
        stdout: "",
        stderr: "",
        problem: "is not there",
    });
});

Deno.test("nvidia runner — a program off the run list says so", async () => {
    const start = () => Promise.reject(new Deno.errors.NotCapable("no"));
    const result = await runProgram(SMI_PATH, [], start);

    assertEquals(result.problem, "is not on the --allow-run list");
});

Deno.test("nvidia runner — any other start error is named", async () => {
    const start = () => Promise.reject(new Deno.errors.PermissionDenied("x"));
    const result = await runProgram(SMI_PATH, [], start);

    assertEquals(result.problem, "could not be started (PermissionDenied)");
});

Deno.test("nvidia runner — a start that throws is caught", async () => {
    const start = () => {
        throw new Deno.errors.NotFound("no");
    };

    const result = await runProgram(SMI_PATH, [], start);

    assertEquals(result.problem, "is not there");
});

Deno.test({
    name: "nvidia runner — the real one is refused off the run list",
    ignore: MAY_RUN_SMI,
    fn: async () => {
        //  Nothing passed in: Deno itself is asked to start nvidia-smi
        //  and says no, because this test run was not given leave. Deno
        //  checks its run list before it looks for the program, so the
        //  answer is the same whether or not the machine has one.
        const result = await runProgram(SMI_PATH, ["--version"]);

        assertEquals(result, {
            code: -1,
            stdout: "",
            stderr: "",
            problem: "is not on the --allow-run list",
        });
    },
});

Deno.test({
    name: "nvidia — read() with nothing passed in says why it can't run",
    ignore: MAY_RUN_SMI,
    fn: async () => {
        const reason = "/usr/bin/nvidia-smi is not on the --allow-run list";

        assertEquals(await NvidiaMemoryProbe.read(), {
            ceilingBytes: null,
            ceilingSource: reason,
            usedBytes: null,
            usedSource: reason,
        });
    },
});
