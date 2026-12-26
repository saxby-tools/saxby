//  =====================================================================
//  systemd-run RAM cap (Linux, shared-memory chips only)
//  =====================================================================
//  WHAT THIS CAPS, AND WHERE. MemoryMax is a cgroup limit on the job's
//  SYSTEM RAM, set to the reservation's size. That size is a number
//  chosen for GPU memory, so the cap is the right size only where GPU
//  memory IS system RAM: a shared-memory chip, such as Strix Halo.
//
//  ON A MACHINE WITH A GPU CARD NO CAP IS SET. A card's memory is its
//  own and is not charged to the job's cgroup, so MemoryMax caps
//  nothing on the card. What it would do there is hold the job's
//  system RAM to a number that was never about system RAM. A PyTorch
//  job that reserves 3 GiB on a 4 GiB card can hold more than 3 GiB of
//  RAM while doing nothing wrong, and the cap would push it into swap
//  or stop it. No cap, said plainly, beats a cap that is wrong
//  (limiters/mps.js). So on a card the reservation is kept by the
//  ledger alone, nothing caps what the job holds on the card, and
//  `saxby reserve` says so in one line. The job is still handed its
//  size in SAXBY_RESERVED_BYTES (reserve/run.js), for a job that can
//  cap itself. Decided Dec. 25, 2026; through the first draft of this
//  limiter the cap was set on every machine.
//
//  The machine is known by the ceiling's source, which is all `saxby
//  reserve` is told about it. The cap is set only when the ceiling
//  was read from a chip's GTT (isSharedMemoryCeiling in @saxby/core),
//  as the PyTorch cap is set only when the ceiling was read from
//  iogpu.wired_limit_mb. A chip whose GTT could not be used, so that
//  its ceiling came from memory.ceiling_gib alone, gets no cap
//  either: nothing was read from it.
//
//  Even on a chip, whether GPU memory is charged to the job's cgroup
//  depends on the kernel and the driver, and nothing here counts on
//  it. The cap is known to hold the job's own RAM; the ledger is what
//  keeps the reservation.
//
//  NO WAY ROUND THROUGH SWAP. MemoryMax alone is not a hard stop.
//  With swap on, the kernel first pushes a job at its cap out to
//  swap, and the job slows down and keeps growing there. So
//  MemorySwapMax=0 is set beside it, which gives the job's cgroup no
//  swap at all. At the cap the kernel then frees what it can, and
//  when that is not enough the out-of-memory killer stops the job.
//  A job that would have got by on a little swap is stopped too. On
//  a shared-memory chip the reservation is meant to be the job's
//  whole memory, so that is the cap doing its work.
//
//  NOT YET RUN. Built from systemd's documentation and source and
//  checked against fixtures only: the checks, the arguments and the
//  messages. Nothing here has started a scope (issue #36).
//
//  The job is started as:
//
//    /usr/bin/systemd-run --user --scope
//        --property=MemoryMax=<bytes> --property=MemorySwapMax=0
//        -- <command> [args...]
//
//  With --scope, systemd-run registers a scope for ITS OWN process and
//  then becomes the job: start_transient_scope in systemd's
//  src/run/run.c makes no fork and ends in an exec. So:
//
//    the pid       `saxby reserve` holds is the job's own, and
//                  saxbyd's `kill -0` on it watches the job, as on
//                  macOS.
//    exit code     is the job's own, with no systemd-run in between.
//    signals       a SIGTERM the wrapper passes on reaches the job.
//    environment   and the terminal are inherited, so the job sees
//                  SAXBY_RESERVED_BYTES and keeps its own stdout.
//
//  Three differences from a job started without it:
//
//    a command that cannot be started is reported by systemd-run,
//    with its own exit code, where `saxby reserve` alone exits 127.
//
//    systemd-run can fail before there is a job: the checks below
//    pass and the manager still refuses the scope. The job then never
//    runs, and `saxby reserve` exits with systemd-run's code, which
//    reads as the job's own. Only systemd-run's message on stderr
//    tells the two apart.
//
//    the scope belongs to the systemd user manager, which stops when
//    the user's last session ends. A job left running after logout is
//    stopped with it, unless lingering is on (systemd-run(1)).
//
//  WHEN IT APPLIES. Only when every check below passes. Otherwise the
//  job runs without the cap, still under its reservation, and the
//  reason is said out loud: no cap, said plainly, beats a cap that is
//  wrong (limiters/mps.js).
//
//    the machine is a chip     the ceiling was read from a
//                              shared-memory chip, as above. Asked
//                              first: on a card nothing below matters,
//                              and "systemd-run is not there" would
//                              send someone to install it for nothing.
//    systemd-run is there      at /usr/bin/systemd-run.
//    a user manager answers    XDG_RUNTIME_DIR is set and holds the
//                              manager's socket. Without one,
//                              systemd-run would fail and the job
//                              would not run at all.
//    the cap would be          the memory controller is handed down
//    enforced                  to the user manager, read from its
//                              cgroup.controllers file. Without it
//                              systemd makes the scope and the kernel
//                              enforces nothing: a cap in name only.
//                              The file exists only on the unified
//                              (v2) cgroup hierarchy.

import { isSharedMemoryCeiling } from "@saxby/core";

const SYSTEMD_RUN_PATH = "/usr/bin/systemd-run";

const RUNTIME_DIR_VAR = "XDG_RUNTIME_DIR";

//  The user manager's own socket, under XDG_RUNTIME_DIR. systemd-run
//  --user --scope reaches the manager through it.
const MANAGER_SOCKET = "systemd/private";

const CGROUP_ROOT = "/sys/fs/cgroup";
const CONTROLLERS_FILE = "cgroup.controllers";
const MEMORY_CONTROLLER = "memory";

const WHITESPACE_PATTERN = /\s+/;

//  No swap for the job, so the cap cannot be dodged by being pushed
//  out to it (NO WAY ROUND THROUGH SWAP, above).
const NO_SWAP = "MemorySwapMax=0";

//  The end of every "not set" line that is about the machine, not
//  about systemd: where the cap is for, and what that leaves uncapped.
const CHIPS_ONLY = "the RAM cap is set only when the ceiling was read " +
    "from a shared-memory chip, where GPU memory is system RAM; " +
    "nothing caps what the job holds on a GPU card";

//  What the limiter asks of the machine. Passed in, so tests answer
//  for a Linux host from any OS. A variable or a path that cannot be
//  asked about reads as not there; readText and uid throw, and their
//  callers say why.
const REAL_HOST = {
    env: (name) => {
        try {
            return Deno.env.get(name);
        } catch {
            return undefined;
        }
    },

    exists: (path) => {
        try {
            Deno.statSync(path);

            return true;
        } catch {
            return false;
        }
    },

    readText: (path) => Deno.readTextFileSync(path),

    uid: () => Deno.uid(),
};

//  Where systemd puts a user's manager in the cgroup tree.
function controllersPath(uid) {
    return `${CGROUP_ROOT}/user.slice/user-${uid}.slice/` +
        `user@${uid}.service/${CONTROLLERS_FILE}`;
}

function describeCeiling(plan) {
    if (!plan.ceilingSource) {
        return "nothing says where the ceiling came from";
    }

    if (!plan.ceilingBytes) {
        return `the ceiling is unknown (${plan.ceilingSource})`;
    }

    return `the ceiling came from ${plan.ceilingSource}`;
}

//  Why this machine gets no RAM cap, or null when it is a
//  shared-memory chip. See ON A MACHINE WITH A GPU CARD above.
function findMachineProblem(plan) {
    if (isSharedMemoryCeiling(plan.ceilingSource)) {
        return null;
    }

    return `${describeCeiling(plan)}, and ${CHIPS_ONLY}`;
}

function findSizeProblem(plan) {
    if (!Number.isSafeInteger(plan.reservedBytes)) {
        return "the reservation is not a whole number of bytes";
    }

    if (plan.reservedBytes <= 0) {
        return "the reservation rounds to 0 bytes, and a MemoryMax of " +
            "0 would stop the job at once";
    }

    return null;
}

function findManagerProblem(host) {
    if (!host.exists(SYSTEMD_RUN_PATH)) {
        return `${SYSTEMD_RUN_PATH} is not there`;
    }

    const runtimeDir = host.env(RUNTIME_DIR_VAR);

    if (!runtimeDir) {
        return `${RUNTIME_DIR_VAR} is not set, so there is no systemd ` +
            `user manager to ask`;
    }

    const socket = `${runtimeDir}/${MANAGER_SOCKET}`;

    if (!host.exists(socket)) {
        return `no systemd user manager is listening at ${socket}`;
    }

    return null;
}

function findControllerProblem(host) {
    let uid;

    try {
        uid = host.uid();
    } catch {
        return "the user id could not be read, so the user manager's " +
            "cgroup could not be found";
    }

    const path = controllersPath(uid);

    let text;

    try {
        text = host.readText(path);
    } catch {
        return `${path} could not be read, so nothing shows that a ` +
            `MemoryMax would be enforced`;
    }

    const controllers = text.trim().split(WHITESPACE_PATTERN);

    if (!controllers.includes(MEMORY_CONTROLLER)) {
        return `the memory controller is not handed to the systemd ` +
            `user manager (${path}), so a MemoryMax would not be ` +
            `enforced`;
    }

    return null;
}

//  The first check that fails, in the order a person would fix them.
function findProblem(plan, host) {
    const machineProblem = findMachineProblem(plan);

    if (machineProblem !== null) {
        return machineProblem;
    }

    const sizeProblem = findSizeProblem(plan);

    if (sizeProblem !== null) {
        return sizeProblem;
    }

    const managerProblem = findManagerProblem(host);

    if (managerProblem !== null) {
        return managerProblem;
    }

    return findControllerProblem(host);
}

/**
 * Caps a job's system RAM at its reservation by starting it inside a
 * `systemd-run --user --scope` with MemoryMax and no swap, on a
 * shared-memory chip only. On a machine with a GPU card it sets no
 * cap and says so. Static only, so MEMORY_LIMITERS holds the class
 * itself and nothing is constructed.
 */
export class SystemdRunLimiter {
    /** The short name code picks this limiter by. */
    static id = "systemd-run";

    /** The name shown to people. */
    static displayName = "systemd-run RAM cap";

    /**
     * Whether this limiter applies on the running OS. Whether this
     * machine has systemd-run, a user manager and the memory
     * controller is wrap()'s question, so that a "no" is said out
     * loud at each run.
     * @param {string} [os] - Injected by tests.
     * @returns {boolean}
     */
    static isSupported(os = Deno.build.os) {
        return os === "linux";
    }

    /**
     * The program and arguments to put in front of the job's command,
     * or why the cap is not set on this machine.
     * @param {{ reservedBytes: number, ceilingBytes: number | null,
     *     ceilingSource: string | null }} plan
     * @param {typeof REAL_HOST} [host] - Injected by tests.
     * @returns {{ prefix: string[], summary: string } |
     *     { problem: string }}
     */
    static wrap(plan, host = REAL_HOST) {
        const problem = findProblem(plan, host);

        if (problem !== null) {
            return { problem };
        }

        const limit = `MemoryMax=${plan.reservedBytes}`;

        return {
            prefix: [
                SYSTEMD_RUN_PATH,
                "--user",
                "--scope",
                `--property=${limit}`,
                `--property=${NO_SWAP}`,
                "--",
            ],
            summary: `${limit} and ${NO_SWAP} on the job's system ` +
                `RAM, which on a shared-memory chip is where GPU ` +
                `memory comes from`,
        };
    }
}
