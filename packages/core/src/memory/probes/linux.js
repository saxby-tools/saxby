//  =====================================================================
//  Linux memory probe (the fallback)
//  =====================================================================
//  The probe for a Linux machine where neither GPU probe applies: no
//  NVIDIA driver (probes/nvidia.js) and no AMD device (probes/amd.js)
//  was found when the probe was picked. It reads /proc/meminfo, a
//  file read, so saxbyd starts no program for it.
//
//  The pick is made once, so at every reading the probe looks again
//  (probes/detect.js, file checks only) and says what it sees now:
//
//    still neither    no NVIDIA driver and no AMD device.
//    one is here      a driver loaded after the pick. Restart saxbyd
//                     and its probe is picked.
//    could not look   /proc or /sys cannot be read: a scoped
//                     --allow-read, a masked /sys in a container.
//                     Saying "no GPU" there would be a guess.
//
//  It reports usage (MemTotal minus MemAvailable) but never a
//  ceiling, because nothing in /proc/meminfo is one. That file is
//  about system RAM, and Saxby has no reading of this machine's GPU:
//  an Intel chip, a card on a driver it does not read, or none.
//
//  Calling MemTotal the ceiling would budget the whole machine as GPU
//  memory. So the ceiling is unknown, and memory.ceiling_gib in the
//  config supplies it; without that, the broker refuses every job.

import { lookForGpus } from "./detect.js";

const MEMINFO_PATH = "/proc/meminfo";

//  The reasons are said at boot and in every refusal, so each names
//  what to look at or what to do.
const NO_GPU = "no NVIDIA driver and no AMD device was found";

const NVIDIA_LOADED_LATE = "the NVIDIA driver is loaded now and was not " +
    "when saxbyd started; restart saxbyd to read the card";

const AMD_LOADED_LATE = "an AMD device is here now and was not when " +
    "saxbyd started; restart saxbyd to read it";

//  /proc/meminfo says "kB" but means KiB.
const BYTES_PER_MEMINFO_KB = 1024;

const MEMINFO_LINE_PATTERN = /^(\w+):\s+(\d+) kB$/;

/**
 * Reads the kB fields of /proc/meminfo.
 * @param {string} text
 * @returns {Record<string, number>} Field name to bytes.
 */
export function parseMeminfo(text) {
    const fields = {};

    for (const line of text.split("\n")) {
        const match = line.trim().match(MEMINFO_LINE_PATTERN);

        if (!match) {
            continue;
        }

        fields[match[1]] = Number(match[2]) * BYTES_PER_MEMINFO_KB;
    }

    return fields;
}

function readUsage(fields) {
    if (fields.MemTotal === undefined) {
        return { usedBytes: null, usedSource: "no MemTotal in meminfo" };
    }

    if (fields.MemAvailable === undefined) {
        return { usedBytes: null, usedSource: "no MemAvailable in meminfo" };
    }

    return {
        usedBytes: fields.MemTotal - fields.MemAvailable,
        usedSource: "meminfo MemTotal - MemAvailable",
    };
}

//  Why there is no ceiling, from a look at the machine as it is now.
function describeNoCeiling(seen) {
    if (seen.nvidia.found) {
        return NVIDIA_LOADED_LATE;
    }

    if (seen.amd.found) {
        return AMD_LOADED_LATE;
    }

    const problems = [seen.nvidia.problem, seen.amd.problem]
        .filter((problem) => problem !== null);

    if (problems.length > 0) {
        return `Saxby could not look for a GPU: ${problems.join("; ")}`;
    }

    return NO_GPU;
}

/**
 * The Linux fallback probe: usage from /proc/meminfo and never a
 * ceiling, for the reasons in this file's header. Static only, so
 * MEMORY_PROBES holds the class itself and nothing is constructed.
 */
export class LinuxMemoryProbe {
    /** The short name code picks this probe by. */
    static id = "linux";

    /** The name shown to people. */
    static displayName = "Linux (no GPU read)";

    /**
     * Whether this is the probe for the running OS. True on every
     * Linux machine, so MEMORY_PROBES lists it after the GPU probes.
     * @returns {boolean}
     */
    static isSupported() {
        return Deno.build.os === "linux";
    }

    /**
     * One reading: usage from /proc/meminfo, the ceiling always
     * unknown, with the reason taken from a fresh look for a GPU.
     * Never throws: an unreadable file leaves usage null and says so
     * in `usedSource`.
     * @param {(path: string) => Promise<string>} [readText] - Injected
     *     by tests.
     * @param {typeof lookForGpus} [look] - Injected by tests.
     * @returns {Promise<import("./index.js").MemoryReading>}
     */
    static async read(readText = Deno.readTextFile, look = lookForGpus) {
        const ceiling = {
            ceilingBytes: null,
            ceilingSource: describeNoCeiling(look()),
        };

        let text;

        try {
            text = await readText(MEMINFO_PATH);
        } catch {
            return {
                ...ceiling,
                usedBytes: null,
                usedSource: `${MEMINFO_PATH} could not be read`,
            };
        }

        return { ...ceiling, ...readUsage(parseMeminfo(text)) };
    }
}
