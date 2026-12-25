//  =====================================================================
//  Memory probes
//  =====================================================================
//  Mirrors the service and backend adapter registries: one static
//  class each, picked by isSupported(). A probe reports facts only.
//  Filling a gap from the config, and deciding what an unknown means,
//  belong to the broker that reads it.
//
//  macOS has one probe. Linux has three, tried in this order:
//
//    NVIDIA    when the NVIDIA driver is loaded. Before AMD, because
//              the usual machine with both is a laptop with an AMD
//              chip beside an NVIDIA card, and the card is what a
//              backend loads a model on. A machine with an AMD CARD
//              beside an NVIDIA one is not told apart from that: only
//              the NVIDIA card is read.
//    AMD       when a device under /sys/class/drm has AMD's vendor id.
//    Linux     the fallback, with no ceiling: neither was found.
//
//  The first that says yes is the probe for as long as the program
//  runs, so a driver that loads later gets its own probe only at the
//  next start. Until then nothing is read from the wrong device: the
//  AMD probe and the fallback look for the NVIDIA driver again at
//  every reading (probes/detect.js, file checks only), and report an
//  unknown that says to restart saxbyd once it is there.

import { AmdMemoryProbe } from "./amd.js";
import { DarwinMemoryProbe, WIRED_LIMIT_KEY } from "./darwin.js";
import { LinuxMemoryProbe } from "./linux.js";
import { NvidiaMemoryProbe } from "./nvidia.js";

export {
    AmdMemoryProbe,
    DarwinMemoryProbe,
    LinuxMemoryProbe,
    NvidiaMemoryProbe,
    WIRED_LIMIT_KEY,
};

/**
 * @typedef {Object} MemoryReading
 * @property {number | null} ceilingBytes - The most the GPU may hold,
 *     or null when this machine cannot say.
 * @property {string} ceilingSource - Where the ceiling came from, or
 *     why it is unknown. Shown in messages and logged.
 * @property {number | null} usedBytes - Memory in use now (wired
 *     pages on macOS, the GPU's memory on a Linux machine with a card
 *     or chip the probe reads). Observed for the log, never budgeted.
 * @property {string} usedSource
 */

/**
 * @typedef {Object} MemoryProbe
 * @property {string} id
 * @property {string} displayName
 * @property {() => boolean} isSupported - True when this is the probe
 *     for this machine: its OS and, on Linux, its GPU driver.
 * @property {() => Promise<MemoryReading>} read - Never throws.
 */

/**
 * Every probe, in the order findMemoryProbe tries them. The order is
 * load-bearing on Linux: the fallback says yes on every Linux machine,
 * so it has to come last.
 * @type {MemoryProbe[]}
 */
export const MEMORY_PROBES = [
    DarwinMemoryProbe,
    NvidiaMemoryProbe,
    AmdMemoryProbe,
    LinuxMemoryProbe,
];

/**
 * The first probe that supports this machine, or null when none does.
 * @returns {MemoryProbe | null}
 */
export function findMemoryProbe() {
    return MEMORY_PROBES.find((probe) => probe.isSupported()) ?? null;
}
