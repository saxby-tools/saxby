//  =====================================================================
//  Memory limiters
//  =====================================================================
//  The ledger stops a job from STARTING when memory is short. A limiter
//  stops a running job from growing past what it reserved. Mirrors the
//  other registries: one static class each, picked by isSupported().
//  Every supported limiter applies, since one job may use more than
//  one framework.
//
//  A limiter caps one of two ways, and has the method for its way:
//
//    environment()   sets the cap a framework reads from the job's
//                    environment.
//    wrap()          puts a program in front of the job's command, for
//                    a cap only the system can set.
//
//  Built:
//
//    PyTorch on Apple's GPU     environment. Caps GPU memory.
//    systemd-run on Linux       wrap. On a shared-memory chip only,
//                               where GPU memory is system RAM: caps
//                               the job's SYSTEM RAM with a cgroup's
//                               MemoryMax, and gives it no swap. On a
//                               machine with a GPU card it sets no cap
//                               and says so; see the header of
//                               systemd-run.js for why.
//
//  Each limiter is told where the ceiling came from, and caps only
//  when that is the number or the machine its cap is for. No cap,
//  said plainly, beats a cap that is wrong.
//
//  Not built: a cap on what a job holds on a GPU card. On Linux
//  nothing caps that. MLX gets no limiter either, because it reads no
//  environment variable for its limit: an MLX job caps itself from
//  SAXBY_RESERVED_BYTES, which reserve/run.js sets on every platform,
//  and so can any job on a card that knows how to cap itself.

import { MpsWatermarkLimiter } from "./mps.js";
import { SystemdRunLimiter } from "./systemd-run.js";

export { MpsWatermarkLimiter, SystemdRunLimiter };

/**
 * What a limiter is told about the reservation.
 * @typedef {Object} LimitPlan
 * @property {number} reservedBytes
 * @property {number | null} ceilingBytes
 * @property {string | null} ceilingSource
 */

/**
 * @typedef {Object} MemoryLimiter
 * @property {string} id
 * @property {string} displayName
 * @property {(os?: string) => boolean} isSupported - True on this
 *     limiter's OS. The OS is passed in by tests.
 * @property {(plan: LimitPlan) =>
 *     { env: Record<string, string> } | { problem: string }}
 *     [environment] - The variables that cap the job, or why the cap
 *     cannot be set.
 * @property {(plan: LimitPlan) =>
 *     { prefix: string[], summary: string } | { problem: string }}
 *     [wrap] - The program and arguments to put in front of the job's
 *     command, with a line saying what that caps, or why the cap
 *     cannot be set.
 */

/**
 * Every limiter Saxby knows, for any platform. findMemoryLimiters
 * narrows it to the ones that apply here.
 * @type {MemoryLimiter[]}
 */
export const MEMORY_LIMITERS = [MpsWatermarkLimiter, SystemdRunLimiter];

/**
 * Every limiter for this platform.
 * @param {string} [os] - Injected by tests.
 * @returns {MemoryLimiter[]}
 */
export function findMemoryLimiters(os = Deno.build.os) {
    return MEMORY_LIMITERS.filter((limiter) => limiter.isSupported(os));
}
