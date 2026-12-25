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
//    its ceiling is the carve-out. Too low, never too high. The
//    config can only lower a measured ceiling, so it cannot raise
//    this one; a smaller carve-out in the firmware can. Its usage is
//    read as a card's too, VRAM used alone, so whatever the chip
//    holds in GTT is missing from the log. `saxby reserve` takes it
//    for a card as well, and sets no RAM cap.
//
//    a card with less than 1 GiB of VRAM would be read as a chip and
//    given its GTT as the ceiling. Too high, which is the unsafe
//    direction, accepted because a card that small cannot hold the
//    jobs the broker exists for. memory.ceiling_gib lowers it.
//
//  More than one AMD device: the ceiling is UNKNOWN and the reason
//  lists each one, for the reason memory/probes/nvidia.js gives. One
//  budget cannot stand for two devices, and the config could lower a
//  measured ceiling but never raise one.
//
//  Usage: VRAM used on a card. On a shared-memory chip, VRAM used
//  plus GTT used, since both come out of the same RAM. Summed over
//  every device. Observed only, never budgeted.
//
//  Every failure is an unknown with a reason that names the file: a
//  missing file, one that cannot be read, one that is not a whole
//  number, a total of 0. Never a zero ceiling, never free memory.
//
//  A VRAM total of 0 is one of them, though 0 is under the line. A
//  zero is a file that said nothing, not a sign of a chip, and the
//  two ways of being wrong are not equal: an unknown asks for
//  memory.ceiling_gib out loud, while a GTT taken as the ceiling of
//  what was really a card is wrong in silence until someone lowers
//  it. Whether a real chip ever reports 0 there is for the run on
//  hardware to say.
//
//  So is a number too large to be real. Too high is the worse error:
//  jobs are admitted into memory that is not there, and the config
//  lowers a measured ceiling only for someone who already knows it
//  is wrong:
//
//    any count       JavaScript cannot hold exactly, such as a -1
//                    printed as an unsigned 64-bit number
//                    (probes/count.js).
//    a card's VRAM   past the 1 TiB one card is taken to hold.
//    a chip's GTT    past the machine's own RAM, MemTotal in
//                    /proc/meminfo. GTT is system RAM, so a larger
//                    figure is a limit somebody set, not memory the
//                    GPU could hold. If MemTotal cannot be read, the
//                    GTT cannot be checked, and is not trusted.
//
//  The GTT bound is the one a real machine is most likely to meet. A
//  limit set with ttm.pages_limit or amdgpu.gttsize to the size on
//  the box, 128 GiB on a machine sold as 128 GB, is more than Linux
//  counts as RAM there. What the file then reads depends on the
//  kernel. amdgpu_ttm.c at v6.12 takes the limit as it was set, so
//  the file reads 128 GiB and the reading is refused. Mainline, when
//  this was written, holds a chip's GTT to the machine's RAM, so the
//  file equals MemTotal and the reading is used. Where they disagree
//  the probe does not take the smaller number for the ceiling: an
//  unknown hands that choice to memory.ceiling_gib.
//
//  Devices of other vendors, such as an Intel card0 beside an AMD
//  card1, are skipped by the PCI vendor id. So is a card with no
//  vendor file, which is no PCI device. A card whose vendor file
//  cannot be read is not skipped: it might be a second AMD device,
//  so the whole reading is unknown. The probe is picked only where
//  some device has AMD's id (probes/detect.js), checked once, when it
//  is picked.
//
//  AN NVIDIA DRIVER THAT LOADS LATER. The registry tries the NVIDIA
//  probe first, but only once. Take a machine with an AMD chip and an
//  NVIDIA card whose driver was not loaded when saxbyd started: a
//  hybrid laptop in integrated mode, an external card, a modprobe by
//  hand. This probe is the one picked, and it would go on reporting
//  the chip's GTT while the backend loads on the smaller card. That
//  ceiling is too high, and nothing would say so. So every
//  reading first checks for the NVIDIA driver's folder, a file check
//  that starts nothing, and is unknown with "restart saxbyd" when the
//  driver is there. It is unknown too when the check cannot be made.

import { BYTES_PER_GIB, formatGib } from "../units.js";
import { MAX_CARD_BYTES, parseCount, quote } from "./count.js";
import {
    describeVendorError,
    devicePath,
    DRM_PATH,
    isAmdVendor,
    listCards,
    lookForAmdDevice,
    lookForNvidiaDriver,
    vendorPath,
} from "./detect.js";
import { parseMeminfo } from "./linux.js";

const VRAM_TOTAL_FILE = "mem_info_vram_total";
const VRAM_USED_FILE = "mem_info_vram_used";
const GTT_TOTAL_FILE = "mem_info_gtt_total";
const GTT_USED_FILE = "mem_info_gtt_used";

//  Below this much VRAM a device is read as a shared-memory chip.
//  See TELLING THEM APART above for what the line gets wrong.
const SHARED_MEMORY_VRAM_LIMIT = BYTES_PER_GIB;

//  What the source of a ceiling read from a chip's GTT holds, and no
//  other source does. Written in one place (readChipCeiling) and
//  known again in one (isSharedMemoryCeiling).
const CHIP_CEILING_MARK = `${GTT_TOTAL_FILE} (shared memory)`;

//  Where the machine's own RAM is read, to bound a chip's GTT.
const MEMINFO_PATH = "/proc/meminfo";

const CARD_BOUND = `the ${formatGib(MAX_CARD_BYTES)} one card is taken ` +
    `to hold`;

const NO_DEVICE = `no AMD device under ${DRM_PATH}`;

//  What a device's VRAM total says the device is.
const KIND_UNREAD = "unread";
const KIND_SILENT = "silent";
const KIND_CHIP = "chip";
const KIND_CARD = "card";

const NVIDIA_LOADED_LATE = "the NVIDIA driver is loaded now and was not " +
    "when saxbyd started, so this AMD device may not be where models " +
    "load; restart saxbyd to read the NVIDIA card";

/**
 * Whether a ceiling's source says it was read from a shared-memory
 * chip's GTT, so that this machine's GPU memory is system RAM. True
 * for the source this probe writes for a chip, alone or quoted inside
 * a longer one, as the broker does when memory.ceiling_gib differs
 * from the reading.
 *
 * `saxby reserve` asks before it caps a job's system RAM: that cap is
 * the right size only where GPU memory is system RAM. The source is
 * all it is told about the machine, as with WIRED_LIMIT_KEY on macOS.
 * A chip whose GTT could not be used, so that its ceiling came from
 * the config alone, reads as false here: nothing was read from it.
 * @param {string | null | undefined} source - A ceilingSource.
 * @returns {boolean}
 */
export function isSharedMemoryCeiling(source) {
    if (typeof source !== "string") {
        return false;
    }

    return source.includes(CHIP_CEILING_MARK);
}

async function listDrmNames(path) {
    const names = [];

    for await (const entry of Deno.readDir(path)) {
        names.push(entry.name);
    }

    return names;
}

/**
 * Whether a card is AMD's. A card with no vendor file is no PCI
 * device, and so not AMD's. One whose vendor file cannot be read
 * might be: `problem` says why it could not be told.
 * @returns {Promise<{ amd: boolean, problem: string | null }>}
 */
async function readVendor(card, readText) {
    let text;

    try {
        text = await readText(vendorPath(card));
    } catch (err) {
        return { amd: false, problem: describeVendorError(card, err) };
    }

    return { amd: isAmdVendor(text), problem: null };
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
    const bytes = parseCount(value);

    if (bytes === null) {
        return {
            bytes: null,
            problem: `${path} holds ${quote(value)}, which is not a ` +
                `byte count to trust`,
        };
    }

    return { bytes, problem: null };
}

/**
 * The machine's RAM, MemTotal in /proc/meminfo: the most a
 * shared-memory chip's GPU could ever hold.
 * @returns {Promise<{ bytes: number | null, problem: string | null }>}
 */
async function readRam(readText) {
    let text;

    try {
        text = await readText(MEMINFO_PATH);
    } catch (err) {
        return {
            bytes: null,
            problem: `${MEMINFO_PATH} could not be read (${err.name})`,
        };
    }

    const bytes = parseMeminfo(text).MemTotal;

    if (!Number.isSafeInteger(bytes)) {
        return {
            bytes: null,
            problem: `${MEMINFO_PATH} has no MemTotal to trust`,
        };
    }

    return { bytes, problem: null };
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
    const bytes = device.vramTotal.bytes;

    if (bytes > MAX_CARD_BYTES) {
        return {
            ceilingBytes: null,
            ceilingSource: `${devicePath(device.card, VRAM_TOTAL_FILE)} ` +
                `holds ${bytes}, a total past ${CARD_BOUND}`,
        };
    }

    return {
        ceilingBytes: bytes,
        ceilingSource: `amdgpu ${device.card} ${VRAM_TOTAL_FILE}`,
    };
}

function readCardUsage(device) {
    if (device.vramUsed.problem !== null) {
        return { usedBytes: null, usedSource: device.vramUsed.problem };
    }

    if (device.vramUsed.bytes > MAX_CARD_BYTES) {
        return {
            usedBytes: null,
            usedSource: `${devicePath(device.card, VRAM_USED_FILE)} ` +
                `holds ${device.vramUsed.bytes}, more in use than ` +
                CARD_BOUND,
        };
    }

    return {
        usedBytes: device.vramUsed.bytes,
        usedSource: `amdgpu ${device.card} ${VRAM_USED_FILE}`,
    };
}

//  Two sizes for one sentence that says the first is the larger: in
//  GiB when that tells them apart, in bytes when both round to the
//  same GiB. "124.9 GiB, more than 124.9 GiB" explains nothing.
function describeLargerAndSmaller(largerBytes, smallerBytes) {
    const larger = formatGib(largerBytes);
    const smaller = formatGib(smallerBytes);

    if (larger !== smaller) {
        return { larger, smaller };
    }

    return {
        larger: `${largerBytes} bytes`,
        smaller: `${smallerBytes} bytes`,
    };
}

//  A chip's GTT is system RAM, so the machine's RAM bounds it.
function readChipCeiling(device, ram) {
    if (device.gttTotal.problem !== null) {
        return { ceilingBytes: null, ceilingSource: device.gttTotal.problem };
    }

    const path = devicePath(device.card, GTT_TOTAL_FILE);
    const bytes = device.gttTotal.bytes;

    if (bytes === 0) {
        return { ceilingBytes: null, ceilingSource: `${path} is 0` };
    }

    if (ram.problem !== null) {
        return {
            ceilingBytes: null,
            ceilingSource: `${path} is ${formatGib(bytes)}, which could ` +
                `not be checked against this machine's RAM: ${ram.problem}`,
        };
    }

    if (bytes > ram.bytes) {
        const sizes = describeLargerAndSmaller(bytes, ram.bytes);

        return {
            ceilingBytes: null,
            ceilingSource: `${path} is ${sizes.larger}, more than this ` +
                `machine's ${sizes.smaller} of RAM`,
        };
    }

    return {
        ceilingBytes: device.gttTotal.bytes,
        ceilingSource: `amdgpu ${device.card} ${CHIP_CEILING_MARK}`,
    };
}

function readChipUsage(device) {
    if (device.vramUsed.problem !== null) {
        return { usedBytes: null, usedSource: device.vramUsed.problem };
    }

    if (device.gttUsed.problem !== null) {
        return { usedBytes: null, usedSource: device.gttUsed.problem };
    }

    const usedBytes = device.vramUsed.bytes + device.gttUsed.bytes;

    if (!Number.isSafeInteger(usedBytes)) {
        return {
            usedBytes: null,
            usedSource: `amdgpu ${device.card} ${VRAM_USED_FILE} + ` +
                `${GTT_USED_FILE} is not a byte count to trust`,
        };
    }

    return {
        usedBytes,
        usedSource: `amdgpu ${device.card} ${VRAM_USED_FILE} + ` +
            GTT_USED_FILE,
    };
}

//  The one place a device is told a card from a chip, by its VRAM
//  total: unread, 0 (which says nothing), under the line or not.
function kindOf(device) {
    if (device.vramTotal.problem !== null) {
        return KIND_UNREAD;
    }

    if (device.vramTotal.bytes === 0) {
        return KIND_SILENT;
    }

    if (device.vramTotal.bytes < SHARED_MEMORY_VRAM_LIMIT) {
        return KIND_CHIP;
    }

    return KIND_CARD;
}

function isChip(device) {
    return kindOf(device) === KIND_CHIP;
}

//  One device's reading. Without a VRAM total that says something,
//  the device cannot be told a card from a chip, so neither half is
//  read. `ram` is read only when some device is a chip.
function readingOf(device, ram) {
    const kind = kindOf(device);

    if (kind === KIND_UNREAD) {
        return { ...unknown(device.vramTotal.problem), shared: false };
    }

    if (kind === KIND_SILENT) {
        const path = devicePath(device.card, VRAM_TOTAL_FILE);

        return {
            ...unknown(
                `${path} is 0, which does not say whether ${device.card} ` +
                    `is a card or a shared-memory chip; set ` +
                    `memory.ceiling_gib to what its GPU can hold`,
            ),
            shared: false,
        };
    }

    if (kind === KIND_CHIP) {
        return {
            ...readChipCeiling(device, ram),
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

    const usedBytes = readings.reduce((sum, each) => sum + each.usedBytes, 0);

    if (!Number.isSafeInteger(usedBytes)) {
        return {
            usedBytes: null,
            usedSource: `amdgpu usage, summed over ${readings.length} ` +
                `devices, is not a byte count to trust`,
        };
    }

    return {
        usedBytes,
        usedSource: `amdgpu, summed over ${readings.length} devices`,
    };
}

function combine(devices, ram) {
    const readings = devices.map((device) => readingOf(device, ram));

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

//  Why an AMD reading cannot stand, from a look for the NVIDIA driver
//  as it is now, or null when it can.
function describeNvidia(seen) {
    if (seen.found) {
        return NVIDIA_LOADED_LATE;
    }

    if (seen.problem !== null) {
        return `Saxby could not tell whether the NVIDIA driver is ` +
            `loaded: ${seen.problem}`;
    }

    return null;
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
     * memory.ceiling_gib may lower this probe's ceiling: the broker
     * counts the smaller of the two. That is the way out when a card
     * with under 1 GiB of VRAM is read as a chip and given its GTT,
     * the one reading here that can be too high (TELLING THEM APART,
     * above; MemoryProbe in probes/index.js).
     */
    static configLowersCeiling = true;

    /**
     * Whether this is the probe for this machine: Linux, with a
     * device under /sys/class/drm that has AMD's vendor id. File
     * reads only. A look that could not be made is a no here; the
     * fallback probe says why (probes/linux.js).
     * @param {string} [os] - Injected by tests.
     * @param {typeof lookForAmdDevice} [look] - Injected by tests.
     * @returns {boolean}
     */
    static isSupported(os = Deno.build.os, look = lookForAmdDevice) {
        if (os !== "linux") {
            return false;
        }

        return look().found;
    }

    /**
     * One reading of the AMD device's ceiling and usage. Never
     * throws: a file that is missing, unreadable or not a number
     * leaves its half of the reading null, with the reason, and the
     * file's path, in that half's source field. With the NVIDIA
     * driver loaded, both halves are null and the reason says to
     * restart saxbyd.
     * @param {(path: string) => Promise<string[]>} [listDir] - The
     *     names in a folder. Injected by tests.
     * @param {(path: string) => Promise<string>} [readText] - Injected
     *     by tests.
     * @param {typeof lookForNvidiaDriver} [lookForNvidia] - Injected
     *     by tests.
     * @returns {Promise<import("./index.js").MemoryReading>}
     */
    static async read(
        listDir = listDrmNames,
        readText = Deno.readTextFile,
        lookForNvidia = lookForNvidiaDriver,
    ) {
        const nvidiaProblem = describeNvidia(lookForNvidia());

        if (nvidiaProblem !== null) {
            return unknown(nvidiaProblem);
        }

        let names;

        try {
            names = await listDir(DRM_PATH);
        } catch (err) {
            return unknown(`${DRM_PATH} could not be read (${err.name})`);
        }

        const devices = [];

        for (const card of listCards(names)) {
            const vendor = await readVendor(card, readText);

            //  An unread card might be a second AMD device, and two
            //  devices are an unknown. Skipping it would be a guess.
            if (vendor.problem !== null) {
                return unknown(
                    `${vendor.problem}, so Saxby cannot tell whether ` +
                        `${card} is an AMD device`,
                );
            }

            if (!vendor.amd) {
                continue;
            }

            devices.push(await readDevice(card, readText));
        }

        if (devices.length === 0) {
            return unknown(NO_DEVICE);
        }

        //  Only a chip's GTT is checked against the machine's RAM, so
        //  a machine with only a card never has /proc/meminfo read.
        let ram = null;

        if (devices.some(isChip)) {
            ram = await readRam(readText);
        }

        return combine(devices, ram);
    }
}
