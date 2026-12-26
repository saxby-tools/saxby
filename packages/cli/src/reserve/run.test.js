import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { SystemdRunLimiter } from "../limiters/systemd-run.js";
import { BrokerUnreachable } from "./client.js";
import {
    EXIT_INTERRUPTED,
    EXIT_NOT_FOUND,
    EXIT_TEMPFAIL,
    EXIT_UNAVAILABLE,
    RESERVED_BYTES_VAR,
    runReserved,
} from "./run.js";

//  =====================================================================
//  Harness
//  =====================================================================
//  A fake client, spawner, signal table and timer. Nothing here makes
//  a request or starts a process.

const GIB = 2 ** 30;
const WRAPPER = 4242;
const CHILD = 4243;

const RESERVATION = {
    id: "0b6c1a6e-8f8e-4c55-9d1a-2f4f6f0e9a11",
    bytes: GIB,
};

const ADMITTED = {
    status: 201,
    body: {
        reservation: RESERVATION,
        heartbeat_interval_s: 10,
        ceiling_bytes: 96 * GIB,
        ceiling_source: "iogpu.wired_limit_mb",
        waited_ms: 0,
    },
};

function plan(overrides = {}) {
    return {
        gib: 1,
        timeoutS: 120,
        label: "sleep",
        command: "sleep",
        args: ["5"],
        useBroker: true,
        ...overrides,
    };
}

const FAKE_LIMITER = {
    displayName: "Fake cap",
    environment: ({ reservedBytes, ceilingBytes, ceilingSource }) => ({
        env: {
            FAKE_RATIO: String(reservedBytes / ceilingBytes),
            FAKE_SOURCE: ceilingSource,
        },
    }),
};

//  A limiter that caps by wrapping: its program and arguments go in
//  front of the job's command.
const FAKE_WRAPPER = {
    displayName: "Fake wrap",
    wrap: ({ reservedBytes }) => ({
        prefix: ["/fake/wrap", `--max=${reservedBytes}`, "--"],
        summary: `max ${reservedBytes}`,
    }),
};

//  A Linux host where the systemd-run limiter applies, so the real
//  limiter can be run through the whole flow on any OS.
const SYSTEMD_CONTROLLERS = "/sys/fs/cgroup/user.slice/user-1000.slice/" +
    "user@1000.service/cgroup.controllers";

const SYSTEMD_HOST_FILES = {
    "/usr/bin/systemd-run": null,
    "/run/user/1000/systemd/private": null,
    [SYSTEMD_CONTROLLERS]: "cpuset cpu io memory pids\n",
};

const SYSTEMD_HOST = {
    env: (name) => ({ XDG_RUNTIME_DIR: "/run/user/1000" })[name],
    exists: (path) => path in SYSTEMD_HOST_FILES,
    readText: (path) => SYSTEMD_HOST_FILES[path],
    uid: () => 1000,
};

const SYSTEMD_RUN_ON_FAKE_HOST = {
    displayName: SystemdRunLimiter.displayName,
    wrap: (limitPlan) => SystemdRunLimiter.wrap(limitPlan, SYSTEMD_HOST),
};

//  What saxbyd answers on a Linux machine, by where its ceiling came
//  from. The systemd-run limiter caps on the first and not the second.
const ADMITTED_ON_A_CHIP = {
    status: 201,
    body: {
        ...ADMITTED.body,
        ceiling_bytes: 120 * GIB,
        ceiling_source: "amdgpu card0 mem_info_gtt_total (shared memory)",
    },
};

const ADMITTED_ON_A_CARD = {
    status: 201,
    body: {
        ...ADMITTED.body,
        ceiling_bytes: 4 * GIB,
        ceiling_source: "nvidia-smi memory.total",
    },
};

function harness(options = {}) {
    const calls = { create: [], heartbeat: [], release: [], spawn: [] };
    const lines = [];
    const handlers = new Map();
    const timers = [];

    let finishChild;

    const client = {
        create: (request, signal) => {
            calls.create.push(request);

            if (options.onCreate) {
                return options.onCreate(request, signal, control);
            }

            return Promise.resolve(ADMITTED);
        },
        heartbeat: (id, childPid) => {
            calls.heartbeat.push({ id, childPid });

            return Promise.resolve(options.heartbeatReply ?? { status: 200 });
        },
        release: (id) => {
            calls.release.push(id);

            return Promise.resolve({ status: 200 });
        },
    };

    const deps = {
        client,
        probe: options.probe ?? {
            read: () =>
                Promise.resolve({
                    ceilingBytes: 96 * GIB,
                    ceilingSource: "probe fixture",
                }),
        },
        limiters: options.limiters ?? [FAKE_LIMITER],
        pid: WRAPPER,
        port: 11436,
        say: (line) => lines.push(line),
        onSignal: (name, handler) => {
            handlers.set(name, handler);

            return () => handlers.delete(name);
        },
        every: (_ms, fn) => {
            timers.push(fn);

            return () => {
                timers.splice(timers.indexOf(fn), 1);
            };
        },
        spawn: (command, args, env) => {
            calls.spawn.push({ command, args, env });

            if (options.spawnError) {
                throw options.spawnError;
            }

            return {
                pid: CHILD,
                status: new Promise((resolve) => {
                    finishChild = resolve;
                }),
                kill: (signal) => calls.spawn.push({ killed: signal }),
            };
        },
    };

    const control = {
        deps,
        calls,
        lines,
        handlers,
        timers,
        exit: (code) => finishChild({ code }),
        output: () => lines.join("\n"),
    };

    return control;
}

//  Lets the run reach its await on the child before the test ends it.
function settle() {
    return new Promise((resolve) => setTimeout(resolve, 0));
}

//  =====================================================================
//  Failing closed
//  =====================================================================

Deno.test("reserve — no answer from saxbyd means no job", async () => {
    const control = harness({
        onCreate: () =>
            Promise.reject(
                new BrokerUnreachable(11436, new Error("Connection refused")),
            ),
    });

    const code = await runReserved(plan(), control.deps);

    assertEquals(code, EXIT_UNAVAILABLE);
    assertEquals(control.calls.spawn, []);
    assertStringIncludes(control.output(), "refusing to run");
    assertStringIncludes(control.output(), "--no-broker");
});

Deno.test("reserve — a refusal exits 75 and runs nothing", async () => {
    const control = harness({
        onCreate: () =>
            Promise.resolve({
                status: 503,
                body: {
                    error: {
                        code: "memory_unavailable",
                        message: "waited 120 s; 40.0 GiB wanted",
                    },
                },
            }),
    });

    const code = await runReserved(plan({ gib: 40 }), control.deps);

    assertEquals(code, EXIT_TEMPFAIL);
    assertEquals(control.calls.spawn, []);
    assertStringIncludes(control.output(), "40.0 GiB wanted");
});

Deno.test("reserve — a saxbyd with no broker is refused too", async () => {
    const control = harness({
        onCreate: () => Promise.resolve({ status: 404, body: null }),
    });

    const code = await runReserved(plan(), control.deps);

    assertEquals(code, EXIT_UNAVAILABLE);
    assertStringIncludes(control.output(), "no memory broker");
});

Deno.test("reserve — Ctrl-C while waiting runs nothing", async () => {
    const control = harness({
        onCreate: (_request, signal, harnessControl) =>
            new Promise((_resolve, reject) => {
                signal.addEventListener("abort", () => {
                    reject(new DOMException("stopped", "AbortError"));
                });

                harnessControl.handlers.get("SIGINT")();
            }),
    });

    const code = await runReserved(plan(), control.deps);

    assertEquals(code, EXIT_INTERRUPTED);
    assertEquals(control.calls.spawn, []);
});

//  =====================================================================
//  Running
//  =====================================================================

Deno.test("reserve — an admitted job runs capped, then frees", async () => {
    const control = harness();
    const running = runReserved(plan(), control.deps);

    await settle();

    assertEquals(control.calls.create[0], {
        gib: 1,
        pid: WRAPPER,
        label: "sleep",
        timeout_s: 120,
    });
    assertEquals(control.calls.spawn[0].env, {
        SAXBY_RESERVED_BYTES: String(GIB),
        FAKE_RATIO: String(1 / 96),
        FAKE_SOURCE: "iogpu.wired_limit_mb",
    });
    assertEquals(control.calls.heartbeat[0].childPid, CHILD);

    control.exit(3);

    assertEquals(await running, 3);
    assertEquals(control.calls.release, [RESERVATION.id]);
    assertEquals(control.handlers.size, 0);
});

Deno.test("reserve — SIGTERM is passed on to the job", async () => {
    const control = harness();
    const running = runReserved(plan(), control.deps);

    await settle();
    control.handlers.get("SIGTERM")();
    control.exit(143);

    assertEquals(await running, 143);
    assert(control.calls.spawn.some((call) => call.killed === "SIGTERM"));
});

Deno.test("reserve — Ctrl-C while running is left to the job", async () => {
    const control = harness();
    const running = runReserved(plan(), control.deps);

    await settle();
    control.handlers.get("SIGINT")();
    control.exit(130);

    assertEquals(await running, 130);
    assert(!control.calls.spawn.some((call) => call.killed));
});

Deno.test("reserve — a heartbeat 404 registers the job again", async () => {
    const control = harness({ heartbeatReply: { status: 404 } });
    const running = runReserved(plan(), control.deps);

    await settle();

    const again = control.calls.create[1];

    assertEquals(again.reregister, true);
    assertEquals(again.id, RESERVATION.id);
    assertEquals(again.child_pid, CHILD);

    control.exit(0);
    await running;
});

Deno.test("reserve — a refused re-registration is said once", async () => {
    const control = harness({
        heartbeatReply: { status: 404 },
        onCreate: (request) => {
            if (!request.reregister) {
                return Promise.resolve(ADMITTED);
            }

            return Promise.resolve({
                status: 400,
                body: { error: { message: "pid 4242 is not running" } },
            });
        },
    });

    const running = runReserved(plan(), control.deps);

    await settle();

    //  The interval is gone, so later ticks ask nothing more.
    assertEquals(control.timers, []);

    const refusals = control.lines.filter((line) =>
        line.includes("would not take the job back")
    );

    assertEquals(refusals.length, 1);
    assertStringIncludes(refusals[0], "will not be asked again");
    assertEquals(control.calls.create.length, 2);

    control.exit(0);

    assertEquals(await running, 0);
    assertEquals(control.calls.release, [RESERVATION.id]);
});

Deno.test("reserve — a command that can't start is released", async () => {
    const control = harness({
        spawnError: new Deno.errors.NotFound("No such file"),
    });

    const code = await runReserved(plan(), control.deps);

    assertEquals(code, EXIT_NOT_FOUND);
    assertEquals(control.calls.release, [RESERVATION.id]);
});

Deno.test("reserve — --no-broker runs loudly and still caps", async () => {
    const control = harness();
    const running = runReserved(plan({ useBroker: false }), control.deps);

    await settle();
    control.exit(0);

    assertEquals(await running, 0);
    assertEquals(control.calls.create, []);
    assertEquals(control.calls.spawn[0].env, {
        SAXBY_RESERVED_BYTES: String(GIB),
        FAKE_RATIO: String(1 / 96),
        FAKE_SOURCE: "probe fixture",
    });
    assertStringIncludes(control.output(), "NOT told about this job");
});

Deno.test("reserve — the job can read its reservation's size", async () => {
    //  MLX has no environment cap, so an MLX job caps itself from this
    //  variable. It carries saxbyd's number, not the flag's.
    const control = harness({
        onCreate: () =>
            Promise.resolve({
                ...ADMITTED,
                body: {
                    ...ADMITTED.body,
                    reservation: { ...RESERVATION, bytes: 2 * GIB },
                },
            }),
    });
    const running = runReserved(plan(), control.deps);

    await settle();
    control.exit(0);
    await running;

    assertEquals(
        control.calls.spawn[0].env[RESERVED_BYTES_VAR],
        String(2 * GIB),
    );
});

//  =====================================================================
//  Wrapping
//  =====================================================================

Deno.test("reserve — a wrapper goes in front of the job", async () => {
    const control = harness({ limiters: [FAKE_LIMITER, FAKE_WRAPPER] });
    const running = runReserved(plan(), control.deps);

    await settle();

    const spawned = control.calls.spawn[0];

    assertEquals(spawned.command, "/fake/wrap");
    assertEquals(spawned.args, [`--max=${GIB}`, "--", "sleep", "5"]);

    //  The environment caps still apply, and still reach the job.
    assertEquals(spawned.env, {
        SAXBY_RESERVED_BYTES: String(GIB),
        FAKE_RATIO: String(1 / 96),
        FAKE_SOURCE: "iogpu.wired_limit_mb",
    });
    assertStringIncludes(control.output(), `Fake wrap: max ${GIB}`);

    //  saxbyd is told the pid of what was started. A wrapper that
    //  execs the job, as systemd-run --scope does, keeps that pid.
    assertEquals(control.calls.heartbeat[0].childPid, CHILD);

    control.exit(0);

    assertEquals(await running, 0);
});

Deno.test("reserve — spaces in a command survive the wrapper", async () => {
    const control = harness({ limiters: [FAKE_WRAPPER] });

    const job = plan({
        command: "/opt/my tools/job",
        args: ["--out=a b.png", "", 'it\'s "quoted"', "--", "-x"],
    });

    const running = runReserved(job, control.deps);

    await settle();

    //  One element each, untouched: no shell reads this, so there is
    //  nothing to quote.
    assertEquals(control.calls.spawn[0].args, [
        `--max=${GIB}`,
        "--",
        "/opt/my tools/job",
        "--out=a b.png",
        "",
        'it\'s "quoted"',
        "--",
        "-x",
    ]);

    control.exit(0);
    await running;
});

Deno.test("reserve — a wrapper that can't apply is said", async () => {
    const control = harness({
        limiters: [{
            displayName: "Fake wrap",
            wrap: () => ({ problem: "no wrapper on this machine" }),
        }],
    });

    const running = runReserved(plan(), control.deps);

    await settle();

    //  Under its reservation, and without the cap.
    assertEquals(control.calls.create.length, 1);
    assertEquals(control.calls.spawn[0].command, "sleep");
    assertEquals(control.calls.spawn[0].args, ["5"]);
    assertStringIncludes(
        control.output(),
        "Fake wrap not set: no wrapper on this machine.",
    );

    control.exit(0);

    assertEquals(await running, 0);
    assertEquals(control.calls.release, [RESERVATION.id]);
});

Deno.test("reserve — a later wrapper goes outside", async () => {
    const outer = {
        displayName: "Outer",
        wrap: () => ({ prefix: ["/fake/outer"], summary: "outer" }),
    };

    const control = harness({ limiters: [FAKE_WRAPPER, outer] });
    const running = runReserved(plan(), control.deps);

    await settle();

    assertEquals(control.calls.spawn[0].command, "/fake/outer");
    assertEquals(control.calls.spawn[0].args, [
        "/fake/wrap",
        `--max=${GIB}`,
        "--",
        "sleep",
        "5",
    ]);

    control.exit(0);
    await running;
});

Deno.test("reserve — --no-broker still wraps the job", async () => {
    const control = harness({ limiters: [FAKE_WRAPPER] });
    const running = runReserved(plan({ useBroker: false }), control.deps);

    await settle();
    control.exit(0);

    assertEquals(await running, 0);
    assertEquals(control.calls.create, []);
    assertEquals(control.calls.spawn[0].command, "/fake/wrap");
});

Deno.test("reserve — a wrapper that can't start is named", async () => {
    const control = harness({
        limiters: [FAKE_WRAPPER],
        spawnError: new Deno.errors.NotFound("No such file"),
    });

    const code = await runReserved(plan(), control.deps);

    assertEquals(code, EXIT_NOT_FOUND);
    assertStringIncludes(control.output(), "could not start '/fake/wrap'");
    assertEquals(control.calls.release, [RESERVATION.id]);
});

Deno.test("reserve — the systemd-run limiter's whole command", async () => {
    //  The real limiter on a made-up Linux host with a shared-memory
    //  chip: what systemd-run would be started with. Nothing is
    //  started.
    const control = harness({
        limiters: [SYSTEMD_RUN_ON_FAKE_HOST],
        onCreate: () => Promise.resolve(ADMITTED_ON_A_CHIP),
    });

    const job = plan({
        command: "/opt/my tools/job",
        args: ["--out=a b.png"],
    });

    const running = runReserved(job, control.deps);

    await settle();

    assertEquals(control.calls.spawn[0], {
        command: "/usr/bin/systemd-run",
        args: [
            "--user",
            "--scope",
            `--property=MemoryMax=${GIB}`,
            "--property=MemorySwapMax=0",
            "--",
            "/opt/my tools/job",
            "--out=a b.png",
        ],
        env: { SAXBY_RESERVED_BYTES: String(GIB) },
    });
    assertStringIncludes(control.output(), "systemd-run RAM cap:");
    assertStringIncludes(control.output(), `MemoryMax=${GIB}`);

    control.exit(0);
    await running;
});

Deno.test("reserve — on a GPU card the job runs with no RAM cap", async () => {
    //  The same limiter and host, with the ceiling read from an NVIDIA
    //  card. systemd-run is there and would work; it is not used.
    const control = harness({
        limiters: [SYSTEMD_RUN_ON_FAKE_HOST],
        onCreate: () => Promise.resolve(ADMITTED_ON_A_CARD),
    });

    const running = runReserved(plan(), control.deps);

    await settle();

    //  The job itself is what starts, under its reservation, and it is
    //  still handed its size.
    assertEquals(control.calls.create.length, 1);
    assertEquals(control.calls.spawn[0], {
        command: "sleep",
        args: ["5"],
        env: { SAXBY_RESERVED_BYTES: String(GIB) },
    });

    //  One line says no cap was set, and why.
    const said = control.lines.filter((line) => line.includes("RAM cap"));

    assertEquals(said, [
        "⚠️  saxby reserve: systemd-run RAM cap not set: the ceiling " +
        "came from nvidia-smi memory.total, and the RAM cap is set only " +
        "when the ceiling was read from a shared-memory chip, where GPU " +
        "memory is system RAM; nothing caps what the job holds on a GPU " +
        "card.",
    ]);

    control.exit(0);

    assertEquals(await running, 0);
    assertEquals(control.calls.release, [RESERVATION.id]);
});

Deno.test("reserve — --no-broker caps on a chip it reads itself", async () => {
    //  With no saxbyd to say where the ceiling came from, the wrapper
    //  reads the probe, and the same rule applies to that reading.
    const control = harness({
        limiters: [SYSTEMD_RUN_ON_FAKE_HOST],
        probe: {
            read: () =>
                Promise.resolve({
                    ceilingBytes: 120 * GIB,
                    ceilingSource:
                        "amdgpu card0 mem_info_gtt_total (shared memory)",
                }),
        },
    });

    const running = runReserved(plan({ useBroker: false }), control.deps);

    await settle();
    control.exit(0);

    assertEquals(await running, 0);
    assertEquals(control.calls.spawn[0].command, "/usr/bin/systemd-run");
});

Deno.test("reserve — --no-broker sets no RAM cap on a card", async () => {
    const control = harness({
        limiters: [SYSTEMD_RUN_ON_FAKE_HOST],
        probe: {
            read: () =>
                Promise.resolve({
                    ceilingBytes: 4 * GIB,
                    ceilingSource: "nvidia-smi memory.total",
                }),
        },
    });

    const running = runReserved(plan({ useBroker: false }), control.deps);

    await settle();
    control.exit(0);

    assertEquals(await running, 0);
    assertEquals(control.calls.spawn[0].command, "sleep");
    assertStringIncludes(control.output(), "systemd-run RAM cap not set");
});
