//  =====================================================================
//  AMD memory probe (Linux, amdgpu driver)
//  =====================================================================
//  NEVER RUN ON AMD HARDWARE. Written from the kernel's documented
//  sysfs interface (Documentation/gpu/amdgpu/driver-misc.rst) and
//  checked against fixtures only. No AMD machine was at hand, so
//  every number in the tests is made up to fit the documentation, and
//  how real chips fill these files is still to be seen (issue #36).
//
//  The amdgpu driver reports four byte counts per device, as files
//  under /sys/class/drm/card<N>/device/:
//
//    mem_info_vram_total    mem_info_vram_used
//    mem_info_gtt_total     mem_info_gtt_used
//
//  They are file reads, so saxbyd starts no program for this probe.
//
//  VRAM is memory set aside for the GPU alone. GTT is system RAM the
//  driver may map for the GPU, up to a limit fixed at boot. Which one
//  is the ceiling depends on the memory design (AGENTS.md):
//
//    a GPU card       the ceiling is its VRAM. GTT is where the
//                     driver spills when VRAM is full: system RAM,
//                     not the card's own.
//    a shared-memory  the VRAM figure is a small carve-out made by
//    chip, such as    the firmware, and the GPU's real share is GTT,
//    Strix Halo       sized with kernel parameters at boot. The
//                     ceiling is its GTT.
//
//  TELLING THEM APART. The four files carry no flag for it. The
//  kernel knows, but says so through an ioctl, which a file read
//  cannot make. So the probe goes by the one thing the files show: a
//  device with less than 1 GiB of VRAM is read as a shared-memory
//  chip. Ollama's AMD discovery drew the same line (IGPUMemLimit in
//  discover/gpu.go, v0.5.7), under a TODO asking for a better test.
//  The line is wrong in two known ways:
//
//    a chip whose carve-out is 1 GiB or more is read as a card, and
//    its ceiling is the carve-out. Too low, never too high. A
//    measured ceiling wins over memory.ceiling_gib, so the config
//    cannot raise it; a smaller carve-out in the firmware can.
//
//    a card with less than 1 GiB of VRAM would be read as a chip and
//    given its GTT as the ceiling. Too high, which is the unsafe
//    direction, accepted because a card that small cannot hold the
//    jobs the broker exists for.
//
//  More than one AMD device: the ceiling is UNKNOWN and the reason
//  lists each one, for the reason memory/probes/nvidia.js gives. One
//  budget cannot stand for two devices, and a measured ceiling could
//  not be corrected from the config.
//
//  Usage: VRAM used on a card. On a shared-memory chip, VRAM used
//  plus GTT used, since both come out of the same RAM. Summed over
//  every device. Observed only, never budgeted.
//
//  Every failure is an unknown with a reason that names the file: a
//  missing file, one that cannot be read, one that is not a whole
//  number, a chip's GTT total of 0. Never a zero ceiling, never free
//  memory. A VRAM total of 0 is under the line, so it reads as a chip.
//
//  Devices of other vendors, such as an Intel card0 beside an AMD
//  card1, are skipped by the PCI vendor id. The probe is picked only
//  where some device has AMD's id, checked once, when it is picked.

import { BYTES_PER_GIB, formatGib } from "../units.js";

const DRM_PATH = "/sys/class/drm";

//  AMD's PCI vendor id, as the `vendor` file spells it.
const AMD_VENDOR_ID = "0x1002";

//  "card0", not its connectors ("card0-DP-1") or "renderD128".
const CARD_PATTERN = /^card(\d+)$/;

const VRAM_TOTAL_FILE = "mem_info_vram_total";
const VRAM_USED_FILE = "mem_info_vram_used";
const GTT_TOTAL_FILE = "mem_info_gtt_total";
const GTT_USED_FILE = "mem_info_gtt_used";

//  Below this much VRAM a device is read as a shared-memory chip.
//  See TELLING THEM APART above for what the line gets wrong.
const SHARED_MEMORY_VRAM_LIMIT = BYTES_PER_GIB;

const WHOLE_NUMBER_PATTERN = /^\d+$/;

const NO_DEVICE = `no AMD device under ${DRM_PATH}`;

function cardNumber(name) {
    return Number(name.match(CARD_PATTERN)[1]);
}

/**
 * The card folders among the names in /sys/class/drm, lowest number
 * first, so readings and messages do not depend on listing order.
 * @param {string[]} names
 * @returns {string[]}
 */
export function listCards(names) {
    return names
        .filter((name) => CARD_PATTERN.test(name))
        .sort((a, b) => cardNumber(a) - cardNumber(b));
}

function devicePath(card, file) {
    return `${DRM_PATH}/${card}/device/${file}`;
}

function isAmdVendor(text) {
    return text.trim().toLowerCase() === AMD_VENDOR_ID;
}

function listDrmNamesSync() {
    return [...Deno.readDirSync(DRM_PATH)].map((entry) => entry.name);
}

function isAmdCardSync(card) {
    try {
        return isAmdVendor(Deno.readTextFileSync(devicePath(card, "vendor")));
    } catch {
        return false;
    }
}

function hasAmdDevice() {
    let names;

    try {
        names = listDrmNamesSync();
    } catch {
        return false;
    }

    return listCards(names).some(isAmdCardSync);
}

async function listDrmNames(path) {
    const names = [];

    for await (const entry of Deno.readDir(path)) {
        names.push(entry.name);
    }

    return names;
}

async function isAmdCard(card, readText) {
    try {
        return isAmdVendor(await readText(devicePath(card, "vendor")));
    } catch {
        //  No vendor file, so not a PCI device and not an AMD one.
        return false;
    }
}

function describeReadError(path, err) {
    if (err.name === "NotFound") {
        return `${path} is not there (the amdgpu driver provides it)`;
    }

    return `${path} could not be read (${err.name})`;
}

/**
 * One byte count from a sysfs file.
 * @returns {Promise<{ bytes: number | null, problem: string | null }>}
 */
async function readBytes(card, file, readText) {
    const path = devicePath(card, file);

    let text;

    try {
        text = await readText(path);
    } catch (err) {
        return { bytes: null, problem: describeReadError(path, err) };
    }

    const value = text.trim();

    if (!WHOLE_NUMBER_PATTERN.test(value)) {
        return { bytes: null, problem: `${path} is not a whole number` };
    }

    return { bytes: Number(value), problem: null };
}

async function readDevice(card, readText) {
    const [vramTotal, vramUsed, gttTotal, gttUsed] = await Promise.all([
        readBytes(card, VRAM_TOTAL_FILE, readText),
        readBytes(card, VRAM_USED_FILE, readText),
        readBytes(card, GTT_TOTAL_FILE, readText),
        readBytes(card, GTT_USED_FILE, readText),
    ]);

    return { card, vramTotal, vramUsed, gttTotal, gttUsed };
}

function unknown(problem) {
    return {
        ceilingBytes: null,
        ceilingSource: problem,
        usedBytes: null,
        usedSource: problem,
    };
}

function readCardCeiling(device) {
    return {
        ceilingBytes: device.vramTotal.bytes,
        ceilingSource: `amdgpu ${device.card} ${VRAM_TOTAL_FILE}`,
    };
}

function readCardUsage(device) {
    if (device.vramUsed.problem !== null) {
        return { usedBytes: null, usedSource: device.vramUsed.problem };
    }

    return {
        usedBytes: device.vramUsed.bytes,
        usedSource: `amdgpu ${device.card} ${VRAM_USED_FILE}`,
    };
}

function readChipCeiling(device) {
    if (device.gttTotal.problem !== null) {
        return { ceilingBytes: null, ceilingSource: device.gttTotal.problem };
    }

    if (device.gttTotal.bytes === 0) {
        return {
            ceilingBytes: null,
            ceilingSource: `${devicePath(device.card, GTT_TOTAL_FILE)} is 0`,
        };
    }

    return {
        ceilingBytes: device.gttTotal.bytes,
        ceilingSource: `amdgpu ${device.card} ${GTT_TOTAL_FILE} ` +
            `(shared memory)`,
    };
}

function readChipUsage(device) {
    if (device.vramUsed.problem !== null) {
        return { usedBytes: null, usedSource: device.vramUsed.problem };
    }

    if (device.gttUsed.problem !== null) {
        return { usedBytes: null, usedSource: device.gttUsed.problem };
    }

    return {
        usedBytes: device.vramUsed.bytes + device.gttUsed.bytes,
        usedSource: `amdgpu ${device.card} ${VRAM_USED_FILE} + ` +
            GTT_USED_FILE,
    };
}

//  One device's reading. Without its VRAM total the device cannot be
//  told a card from a chip, so neither half is read.
function readingOf(device) {
    if (device.vramTotal.problem !== null) {
        return { ...unknown(device.vramTotal.problem), shared: false };
    }

    if (device.vramTotal.bytes < SHARED_MEMORY_VRAM_LIMIT) {
        return {
            ...readChipCeiling(device),
            ...readChipUsage(device),
            shared: true,
        };
    }

    return {
        ...readCardCeiling(device),
        ...readCardUsage(device),
        shared: false,
    };
}

function describeSize(device, reading) {
    if (reading.ceilingBytes === null) {
        return `${device.card} unknown`;
    }

    if (reading.shared) {
        return `${device.card} ${formatGib(reading.ceilingBytes)} shared`;
    }

    return `${device.card} ${formatGib(reading.ceilingBytes)}`;
}

function sumUsage(readings) {
    const unread = readings.find((reading) => reading.usedBytes === null);

    if (unread) {
        return { usedBytes: null, usedSource: unread.usedSource };
    }

    return {
        usedBytes: readings.reduce((sum, each) => sum + each.usedBytes, 0),
        usedSource: `amdgpu, summed over ${readings.length} devices`,
    };
}

function combine(devices) {
    const readings = devices.map(readingOf);

    if (readings.length === 1) {
        const [reading] = readings;

        return {
            ceilingBytes: reading.ceilingBytes,
            ceilingSource: reading.ceilingSource,
            usedBytes: reading.usedBytes,
            usedSource: reading.usedSource,
        };
    }

    const sizes = devices.map((device, index) =>
        describeSize(device, readings[index])
    );

    return {
        ceilingBytes: null,
        ceilingSource: `${devices.length} AMD devices ` +
            `(${sizes.join(", ")}), and one budget cannot stand for ` +
            `all of them`,
        ...sumUsage(readings),
    };
}

/**
 * The AMD probe: one device's memory from the amdgpu driver's sysfs
 * files. Its VRAM is the ceiling for a card, its GTT for a
 * shared-memory chip. Static only, so MEMORY_PROBES holds the class
 * itself and nothing is constructed.
 */
export class AmdMemoryProbe {
    /** The short name code picks this probe by. */
    static id = "amd";

    /** The name shown to people. */
    static displayName = "Linux (AMD)";

    /**
     * Whether this is the probe for this machine: Linux, with a
     * device under /sys/class/drm that has AMD's vendor id. File
     * reads only.
     * @param {string} [os] - Injected by tests.
     * @param {() => boolean} [deviceFound] - Injected by tests.
     * @returns {boolean}
     */
    static isSupported(os = Deno.build.os, deviceFound = hasAmdDevice) {
        if (os !== "linux") {
            return false;
        }

        return deviceFound();
    }

    /**
     * One reading of the AMD device's ceiling and usage. Never
     * throws: a file that is missing, unreadable or not a number
     * leaves its half of the reading null, with the reason, and the
     * file's path, in that half's source field.
     * @param {(path: string) => Promise<string[]>} [listDir] - The
     *     names in a folder. Injected by tests.
     * @param {(path: string) => Promise<string>} [readText] - Injected
     *     by tests.
     * @returns {Promise<import("./index.js").MemoryReading>}
     */
    static async read(listDir = listDrmNames, readText = Deno.readTextFile) {
        let names;

        try {
            names = await listDir(DRM_PATH);
        } catch (err) {
            return unknown(`${DRM_PATH} could not be read (${err.name})`);
        }

        const devices = [];

        for (const card of listCards(names)) {
            if (!await isAmdCard(card, readText)) {
                continue;
            }

            devices.push(await readDevice(card, readText));
        }

        if (devices.length === 0) {
            return unknown(NO_DEVICE);
        }

        return combine(devices);
    }
}
