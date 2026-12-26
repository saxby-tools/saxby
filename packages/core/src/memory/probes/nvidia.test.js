import { assertEquals, assertStringIncludes } from "@std/assert";
import { createRunner, NvidiaMemoryProbe, parseCards } from "./nvidia.js";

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
    return {
        code,
        stdout,
        stderr,
        problem: null,
        transient: false,
        stuck: false,
    };
}

//  A run with nothing to read. `transient` is true for one that may
//  work next time: no answer in time, not a missing program. `stuck`
//  is true when a program that could not be stopped is still there.
function failedToRun(problem, transient = false, stuck = false) {
    return { code: -1, stdout: "", stderr: "", problem, transient, stuck };
}

const NO_ANSWER = failedToRun("gave no answer in 5 s", true);

//  What the runner gives back while a program is stuck past SIGKILL:
//  first for the run that got stuck, then for every run after it,
//  which starts nothing. Pinned against the runner itself below.
const GOT_STUCK = failedToRun(
    "gave no answer in 5 s and is still running after SIGKILL",
    true,
    true,
);

const NOT_STARTED = failedToRun(
    "was not started: the one before it gave no answer and is still " +
        "running after SIGKILL",
    true,
    true,
);

//  A runner that records what it was asked to start, and gives the
//  same result every time.
function fakeRun(result, calls = []) {
    return (path, args) => {
        calls.push({ path, args });

        return Promise.resolve(result);
    };
}

//  A runner that gives the next of `results` each time it is asked.
function fakeRuns(results, calls = []) {
    return (path, args) => {
        calls.push({ path, args });

        return Promise.resolve(results[calls.length - 1]);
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
    //  Neither the sum nor one card is true of a single budget, and
    //  the config can lower a measured ceiling but never raise one.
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

    assertEquals(
        reading.ceilingSource,
        "/usr/bin/nvidia-smi exited 12, tried twice",
    );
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
    const reading = await read(NO_ANSWER);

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
//  read(): one more try
//  =====================================================================
//  A reading that fails in a way the next may not is tried once more
//  before it is called unknown. The probe keeps no total between
//  readings.

const ONE_CARD_READING = {
    ceilingBytes: 4096 * MIB,
    ceilingSource: "nvidia-smi memory.total",
    usedBytes: 312 * MIB,
    usedSource: "nvidia-smi memory.used",
};

Deno.test("nvidia — a card slow to answer once is read again", async () => {
    const calls = [];

    const reading = await NvidiaMemoryProbe.read(
        fakeRuns([NO_ANSWER, ran(ONE_CARD)], calls),
    );

    //  The reading is the card's, with nothing left of the first try.
    assertEquals(reading, ONE_CARD_READING);
    assertEquals(calls.length, 2);
});

Deno.test("nvidia — a run that exits with an error is run again", async () => {
    const calls = [];

    const reading = await NvidiaMemoryProbe.read(
        fakeRuns(
            [ran(DRIVER_NOT_LOADED, DRIVER_NOT_LOADED_CODE), ran(ONE_CARD)],
            calls,
        ),
    );

    assertEquals(reading, ONE_CARD_READING);
    assertEquals(calls.length, 2);
});

Deno.test("nvidia — two failures in a row are a failed reading", async () => {
    const calls = [];
    const reading = await NvidiaMemoryProbe.read(fakeRun(NO_ANSWER, calls));
    const reason = "/usr/bin/nvidia-smi gave no answer in 5 s, tried twice";

    //  Marked as one that may pass: the broker says "try again" for
    //  it, not that the ceiling was never set.
    assertEquals(reading, {
        ceilingBytes: null,
        ceilingSource: reason,
        usedBytes: null,
        usedSource: reason,
        ceilingTransient: true,
    });

    //  Twice, and no third time.
    assertEquals(calls.length, 2);
});

Deno.test("nvidia — an error exit twice is a failed reading too", async () => {
    const reading = await read(
        ran(DRIVER_NOT_LOADED, DRIVER_NOT_LOADED_CODE),
    );

    assertEquals(reading.ceilingTransient, true);
    assertStringIncludes(reading.ceilingSource, "tried twice");
});

Deno.test("nvidia — a missing program is not tried again", async () => {
    const calls = [];

    const reading = await NvidiaMemoryProbe.read(
        fakeRun(failedToRun("is not there"), calls),
    );

    //  It would be missing the second time too, and nothing about it
    //  will pass: memory.ceiling_gib is what fills this gap.
    assertEquals(calls.length, 1);
    assertEquals(reading.ceilingTransient, undefined);
    assertEquals(reading.ceilingSource, "/usr/bin/nvidia-smi is not there");
});

Deno.test("nvidia — unreadable output is not tried again", async () => {
    const calls = [];

    const reading = await NvidiaMemoryProbe.read(
        fakeRun(ran("[N/A], [N/A]\n"), calls),
    );

    assertEquals(calls.length, 1);
    assertEquals(reading.ceilingBytes, null);
    assertEquals(reading.ceilingTransient, undefined);
});

Deno.test("nvidia — more than one card is not a failed reading", async () => {
    const calls = [];

    const reading = await NvidiaMemoryProbe.read(
        fakeRun(ran(TWO_CARDS), calls),
    );

    assertEquals(calls.length, 1);
    assertEquals(reading.ceilingBytes, null);
    assertEquals(reading.ceilingTransient, undefined);
});

Deno.test("nvidia — a second try that cannot start will not pass", async () => {
    const reading = await NvidiaMemoryProbe.read(
        fakeRuns([NO_ANSWER, failedToRun("is not there")]),
    );

    assertEquals(
        reading.ceilingSource,
        "/usr/bin/nvidia-smi is not there, tried twice",
    );
    assertEquals(reading.ceilingTransient, undefined);
});

//  =====================================================================
//  read(): a stuck program in the way
//  =====================================================================
//  The runner starts nothing beside a program it could not stop. A
//  reading made then did not look at the card, and is marked so: the
//  broker must not treat it as a reading that looked and failed.

Deno.test("nvidia — a run that gets stuck is a blocked reading", async () => {
    const calls = [];
    const reading = await NvidiaMemoryProbe.read(fakeRun(GOT_STUCK, calls));

    const reason = "/usr/bin/nvidia-smi gave no answer in 5 s and is " +
        "still running after SIGKILL";

    assertEquals(reading, {
        ceilingBytes: null,
        ceilingSource: reason,
        usedBytes: null,
        usedSource: reason,
        ceilingBlocked: true,
    });

    //  Not run again: beside a stuck one nothing would start, so it
    //  is not said to have been tried twice either.
    assertEquals(calls.length, 1);
});

Deno.test("nvidia — a reading beside a stuck one is blocked too", async () => {
    const calls = [];
    const reading = await NvidiaMemoryProbe.read(fakeRun(NOT_STARTED, calls));

    assertEquals(
        reading.ceilingSource,
        "/usr/bin/nvidia-smi was not started: the one before it gave no " +
            "answer and is still running after SIGKILL",
    );
    assertEquals(reading.ceilingBlocked, true);

    //  "Try again" would not be true: the next reading starts nothing
    //  either.
    assertEquals(reading.ceilingTransient, undefined);
    assertEquals(calls.length, 1);
});

Deno.test("nvidia — a second try that gets stuck was tried twice", async () => {
    const calls = [];

    const reading = await NvidiaMemoryProbe.read(
        fakeRuns([NO_ANSWER, GOT_STUCK], calls),
    );

    //  Two programs were started, so here "tried twice" is true.
    assertEquals(
        reading.ceilingSource,
        "/usr/bin/nvidia-smi gave no answer in 5 s and is still running " +
            "after SIGKILL, tried twice",
    );
    assertEquals(reading.ceilingBlocked, true);
    assertEquals(calls.length, 2);
});

Deno.test("nvidia — a failed reading is not a blocked one", async () => {
    const slow = await read(NO_ANSWER);
    const broken = await read(ran(DRIVER_NOT_LOADED, DRIVER_NOT_LOADED_CODE));

    assertEquals(slow.ceilingTransient, true);
    assertEquals(slow.ceilingBlocked, undefined);
    assertEquals(broken.ceilingTransient, true);
    assertEquals(broken.ceilingBlocked, undefined);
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

Deno.test("nvidia — the config may lower its ceiling", () => {
    assertEquals(NvidiaMemoryProbe.configLowersCeiling, true);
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
//  once with nothing passed in at all. Each test makes its own runner,
//  since a runner remembers a program it could not stop.

const SMI_PATH = "/usr/bin/nvidia-smi";

//  A short limit, so the tests that wait for it are quick.
const SHORT_MS = 10;

//  Long enough that a program which ends a moment after it is told to
//  is seen to end, and short enough to wait out.
const GRACE_MS = 40;

const SHORT_LIMITS = { timeoutMs: SHORT_MS, graceMs: SHORT_MS };

const TERMINATED_CODE = 143;
const KILLED_CODE = 137;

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

//  What the runner gives back for a run with nothing to read. One
//  that got no answer may work next time; one that could not start
//  will not; one with a stuck program still there says so.
function noAnswer(problem) {
    return failedToRun(problem, true);
}

function notStarted(problem) {
    return failedToRun(problem, false);
}

function stuckWith(problem) {
    return failedToRun(problem, true, true);
}

/**
 * A made-up program, as the runner holds one: its output once it
 * ends, and a way to signal it. Every signal it is sent is kept in
 * `signals`. It ends when the test calls `end`, or by itself, a
 * moment after one of the signals in `endsOn` reaches it.
 */
function fakeChild(endsOn = []) {
    const signals = [];

    let end;

    const output = new Promise((resolve) => {
        end = resolve;
    });

    const kill = (signal) => {
        signals.push(signal);

        if (!endsOn.includes(signal)) {
            return;
        }

        const code = signal === "SIGKILL" ? KILLED_CODE : TERMINATED_CODE;

        //  Not at once: a real program takes a moment to go.
        setTimeout(() => end(exited(code, "")), 1);
    };

    return { output, kill, signals, end };
}

//  A program that has already answered.
function answered(output) {
    const child = fakeChild();

    child.end(output);

    return child;
}

//  A start that hands out the given programs, one per call, and keeps
//  what it was asked to start.
function fakeStart(children, calls = []) {
    return (path, args) => {
        calls.push({ path, args });

        return children[calls.length - 1];
    };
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
    const child = answered(exited(0, ONE_CARD, "a warning\n"));
    const run = createRunner(fakeStart([child], calls));

    const result = await run(SMI_PATH, ["--query"]);

    assertEquals(result, {
        code: 0,
        stdout: ONE_CARD,
        stderr: "a warning\n",
        problem: null,
        transient: false,
        stuck: false,
    });
    assertEquals(calls, [{ path: SMI_PATH, args: ["--query"] }]);

    //  It answered in time, so it was not told to stop.
    assertEquals(child.signals, []);
});

Deno.test("nvidia runner — a non-zero exit is passed on as is", async () => {
    const child = answered(exited(9, DRIVER_NOT_LOADED));
    const result = await createRunner(fakeStart([child]))(SMI_PATH, []);

    assertEquals(result.code, DRIVER_NOT_LOADED_CODE);
    assertEquals(result.stdout, DRIVER_NOT_LOADED);
    assertEquals(result.problem, null);
});

Deno.test("nvidia runner — no answer in time ends the wait", async () => {
    //  A program that never answers and never goes: stuck inside the
    //  driver, where no signal reaches it.
    const child = fakeChild();
    const run = createRunner(fakeStart([child]), SHORT_LIMITS);

    const result = await answerOf(run(SMI_PATH, []));

    assertEquals(
        result,
        stuckWith(
            "gave no answer in 0.01 s and is still running after SIGKILL",
        ),
    );

    //  It was told to stop, then made to.
    assertEquals(child.signals, ["SIGTERM", "SIGKILL"]);
});

Deno.test("nvidia runner — the stuck results the probe is fed", async () => {
    //  The probe's own tests above hand it GOT_STUCK and NOT_STARTED.
    //  This is where those two are checked against the real runner,
    //  with its real five seconds caught and shortened.
    const realTimeout = AbortSignal.timeout;

    AbortSignal.timeout = () => realTimeout.call(AbortSignal, SHORT_MS);

    let first;
    let second;

    try {
        const run = createRunner(fakeStart([fakeChild()]));

        first = await answerOf(run(SMI_PATH, []));
        second = await answerOf(run(SMI_PATH, []));
    } finally {
        AbortSignal.timeout = realTimeout;
    }

    assertEquals(first, GOT_STUCK);
    assertEquals(second, NOT_STARTED);
});

Deno.test("nvidia runner — a refused SIGKILL is not called sent", async () => {
    //  If Deno ever refused the signal, as it refuses Deno.kill(pid)
    //  under a run list, "still running after SIGKILL" would be said
    //  of a program that was sent nothing.
    const child = fakeChild();

    child.kill = (signal) => {
        child.signals.push(signal);

        throw new Deno.errors.NotCapable("no");
    };

    const run = createRunner(fakeStart([child]), SHORT_LIMITS);
    const result = await answerOf(run(SMI_PATH, []));

    assertEquals(
        result,
        stuckWith(
            "gave no answer in 0.01 s and is still running: SIGKILL could " +
                "not be sent (NotCapable)",
        ),
    );

    //  And the run after it says the same of the one in its way.
    const next = await answerOf(run(SMI_PATH, []));

    assertEquals(
        next.problem,
        "was not started: the one before it gave no answer and is still " +
            "running: SIGKILL could not be sent (NotCapable)",
    );
});

Deno.test("nvidia runner — stopped by SIGTERM, it is not killed", async () => {
    //  It ends a moment after SIGTERM, inside the grace. A runner with
    //  no grace would have sent SIGKILL at once.
    const child = fakeChild(["SIGTERM"]);

    const run = createRunner(fakeStart([child]), {
        timeoutMs: SHORT_MS,
        graceMs: GRACE_MS,
    });

    const result = await answerOf(run(SMI_PATH, []));

    assertEquals(result, noAnswer("gave no answer in 0.01 s"));
    assertEquals(child.signals, ["SIGTERM"]);
});

Deno.test("nvidia runner — one that ignores SIGTERM is killed", async () => {
    const child = fakeChild(["SIGKILL"]);

    const run = createRunner(fakeStart([child]), {
        timeoutMs: SHORT_MS,
        graceMs: GRACE_MS,
    });

    const result = await answerOf(run(SMI_PATH, []));

    //  Gone after SIGKILL, so it is not called still running.
    assertEquals(result, noAnswer("gave no answer in 0.01 s"));
    assertEquals(child.signals, ["SIGTERM", "SIGKILL"]);
});

Deno.test("nvidia runner — an answer after the limit is not used", async () => {
    //  It prints its numbers as it is told to stop. Output cut short by
    //  a signal is not a reading.
    const child = fakeChild();

    child.kill = (signal) => {
        child.signals.push(signal);
        child.end(exited(0, ONE_CARD));
    };

    const run = createRunner(fakeStart([child]), SHORT_LIMITS);
    const result = await answerOf(run(SMI_PATH, []));

    assertEquals(result, noAnswer("gave no answer in 0.01 s"));
});

Deno.test("nvidia runner — a signal that fails is no error", async () => {
    //  Deno throws when the program has already exited.
    const child = fakeChild();

    child.kill = (signal) => {
        child.signals.push(signal);

        throw new TypeError("Child process has already terminated");
    };

    const run = createRunner(fakeStart([child]), SHORT_LIMITS);
    const result = await answerOf(run(SMI_PATH, []));

    assertStringIncludes(result.problem, "gave no answer in 0.01 s");
    assertEquals(child.signals, ["SIGTERM", "SIGKILL"]);
});

Deno.test("nvidia runner — none is started beside a stuck one", async () => {
    const stuck = fakeChild();
    const next = answered(exited(0, ONE_CARD));
    const calls = [];
    const run = createRunner(fakeStart([stuck, next], calls), SHORT_LIMITS);

    await answerOf(run(SMI_PATH, []));

    //  The stuck one is still there, so a second would only get stuck
    //  beside it.
    const refused = await answerOf(run(SMI_PATH, []));

    assertEquals(
        refused,
        stuckWith(
            "was not started: the one before it gave no answer and is " +
                "still running after SIGKILL",
        ),
    );
    assertEquals(calls.length, 1);

    //  The driver lets go and the stuck one exits: the next run starts.
    stuck.end(exited(KILLED_CODE, ""));
    await pause(0);

    const result = await answerOf(run(SMI_PATH, []));

    assertEquals(result.stdout, ONE_CARD);
    assertEquals(calls.length, 2);
});

Deno.test("nvidia — a card that wakes late is read on try two", async () => {
    //  The whole path, probe and runner: the first nvidia-smi runs out
    //  of time and is stopped, the second answers.
    const slow = fakeChild(["SIGTERM"]);
    const calls = [];

    const run = createRunner(
        fakeStart([slow, answered(exited(0, ONE_CARD))], calls),
        { timeoutMs: SHORT_MS, graceMs: GRACE_MS },
    );

    const reading = await answerOf(NvidiaMemoryProbe.read(run));

    assertEquals(reading, ONE_CARD_READING);
    assertEquals(slow.signals, ["SIGTERM"]);
    assertEquals(calls.length, 2);
});

Deno.test("nvidia — a stuck card costs one process, not two", async () => {
    //  The whole path, probe and runner. The first run outlives
    //  SIGKILL, so no second is started, in this reading or the next,
    //  and each reading says what is in the way.
    const calls = [];
    const run = createRunner(fakeStart([fakeChild()], calls), SHORT_LIMITS);

    const first = await answerOf(NvidiaMemoryProbe.read(run));
    const second = await answerOf(NvidiaMemoryProbe.read(run));

    assertEquals(
        first.ceilingSource,
        "/usr/bin/nvidia-smi gave no answer in 0.01 s and is still " +
            "running after SIGKILL",
    );
    assertEquals(
        second.ceilingSource,
        "/usr/bin/nvidia-smi was not started: the one before it gave " +
            "no answer and is still running after SIGKILL",
    );

    //  Blocked, not "try again", and never "tried twice": one program
    //  was started in all.
    assertEquals(first.ceilingBlocked, true);
    assertEquals(second.ceilingBlocked, true);
    assertEquals(first.ceilingTransient, undefined);
    assertEquals(calls.length, 1);
});

Deno.test("nvidia runner — two askers at once share one run", async () => {
    const child = fakeChild();
    const calls = [];
    const run = createRunner(fakeStart([child], calls));

    const first = run(SMI_PATH, []);
    const second = run(SMI_PATH, []);

    child.end(exited(0, ONE_CARD));

    assertEquals((await first).stdout, ONE_CARD);
    assertEquals((await second).stdout, ONE_CARD);
    assertEquals(calls.length, 1);
});

Deno.test("nvidia runner — a finished run is not shared", async () => {
    const children = [
        answered(exited(0, ONE_CARD)),
        answered(exited(0, TWO_CARDS)),
    ];

    const run = createRunner(fakeStart(children));

    assertEquals((await run(SMI_PATH, [])).stdout, ONE_CARD);
    assertEquals((await run(SMI_PATH, [])).stdout, TWO_CARDS);
});

Deno.test("nvidia runner — the limits are 5 s, then 1 s twice", async () => {
    //  The docs promise an answer or an unknown within five seconds of
    //  a try, and a stuck program a second to stop and a second to be
    //  killed. Each wait is caught here as it is asked for, and a short
    //  one handed back in its place, so the test neither waits seven
    //  seconds nor can hang.
    const realTimeout = AbortSignal.timeout;
    const asked = [];

    AbortSignal.timeout = (ms) => {
        asked.push(ms);

        return realTimeout.call(AbortSignal, SHORT_MS);
    };

    let result;

    try {
        result = await answerOf(
            createRunner(fakeStart([fakeChild()]))(SMI_PATH, []),
        );
    } finally {
        AbortSignal.timeout = realTimeout;
    }

    assertEquals(asked, [5000, 1000, 1000]);
    assertStringIncludes(result.problem, "gave no answer in 5 s");
});

Deno.test("nvidia runner — a late failure is held", async () => {
    //  The program dies after every wait ran out. Nobody is waiting
    //  for it by then, and that must not surface as an unhandled
    //  error, which would fail this test.
    const child = fakeChild();

    child.output = new Promise((_resolve, reject) => {
        setTimeout(() => reject(new Error("died late")), SHORT_MS * 6);
    });

    const calls = [];

    const run = createRunner(
        fakeStart([child, answered(exited(0, ONE_CARD))], calls),
        SHORT_LIMITS,
    );

    const result = await run(SMI_PATH, []);

    assertStringIncludes(result.problem, "gave no answer in 0.01 s");

    await pause(SHORT_MS * 8);

    //  Dead is gone, however it went: the next run is started.
    assertEquals((await run(SMI_PATH, [])).stdout, ONE_CARD);
    assertEquals(calls.length, 2);
});

Deno.test("nvidia runner — a missing program is 'not there'", async () => {
    const child = fakeChild();

    child.output = Promise.reject(new Deno.errors.NotFound("no"));

    const result = await createRunner(fakeStart([child]))(SMI_PATH, []);

    assertEquals(result, notStarted("is not there"));
});

Deno.test("nvidia runner — a program off the run list says so", async () => {
    const start = () => {
        throw new Deno.errors.NotCapable("no");
    };

    const result = await createRunner(start)(SMI_PATH, []);

    assertEquals(result.problem, "is not on the --allow-run list");
});

Deno.test("nvidia runner — any other start error is named", async () => {
    const start = () => {
        throw new Deno.errors.PermissionDenied("x");
    };

    const result = await createRunner(start)(SMI_PATH, []);

    assertEquals(result.problem, "could not be started (PermissionDenied)");
});

Deno.test("nvidia runner — a start that throws is caught", async () => {
    const start = () => {
        throw new Deno.errors.NotFound("no");
    };

    const result = await createRunner(start)(SMI_PATH, []);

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
        const result = await createRunner()(SMI_PATH, ["--version"]);

        assertEquals(result, notStarted("is not on the --allow-run list"));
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
