//  =====================================================================
//  Which GPU a Linux machine has
//  =====================================================================
//  File checks only: nothing here starts a program. The probes ask
//  when one is picked (probes/index.js). The AMD probe and the
//  fallback ask again at every reading, because the pick is made once
//  and a driver can load after it.
//
//  A look has three answers, and the third is the one a plain yes or
//  no loses:
//
//    found       the NVIDIA driver's folder is there, or a device has
//                AMD's vendor id.
//    not found   it is not there (NotFound). That is an answer.
//    no look     the place could not be read at all: a scoped
//                --allow-read, a masked /proc or /sys in a container.
//                `problem` says why. It is reported as "could not
//                look", never as "no GPU".

/**
 * The NVIDIA driver's own folder. It exists while the kernel module
 * is loaded, whether or not a card is awake.
 */
export const NVIDIA_DRIVER_PATH = "/proc/driver/nvidia";

/** Where the kernel lists graphics devices, one folder per card. */
export const DRM_PATH = "/sys/class/drm";

//  AMD's PCI vendor id, as the `vendor` file spells it.
const AMD_VENDOR_ID = "0x1002";

const VENDOR_FILE = "vendor";

//  "card0", not its connectors ("card0-DP-1") or "renderD128".
const CARD_PATTERN = /^card(\d+)$/;

const NOT_FOUND = "NotFound";

/**
 * @typedef {Object} Sighting
 * @property {boolean} found
 * @property {string | null} problem - Why the look could not be made,
 *     or null when it was. Something that is simply not there is not
 *     a problem.
 */

function sighting(found, problem = null) {
    return { found, problem };
}

function describeReadError(path, err) {
    return `${path} could not be read (${err.name})`;
}

/**
 * Whether the NVIDIA driver is loaded now.
 * @param {(path: string) => unknown} [stat] - Throws when the path
 *     is not there. Injected by tests.
 * @returns {Sighting}
 */
export function lookForNvidiaDriver(stat = Deno.statSync) {
    try {
        stat(NVIDIA_DRIVER_PATH);
    } catch (err) {
        if (err.name === NOT_FOUND) {
            return sighting(false);
        }

        return sighting(false, describeReadError(NVIDIA_DRIVER_PATH, err));
    }

    return sighting(true);
}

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

/**
 * The path of one of a card's device files.
 * @param {string} card - A name from listCards.
 * @param {string} file
 * @returns {string}
 */
export function devicePath(card, file) {
    return `${DRM_PATH}/${card}/device/${file}`;
}

/**
 * The path of the file that holds a card's PCI vendor id.
 * @param {string} card
 * @returns {string}
 */
export function vendorPath(card) {
    return devicePath(card, VENDOR_FILE);
}

/**
 * Whether a `vendor` file's text is AMD's id.
 * @param {string} text
 * @returns {boolean}
 */
export function isAmdVendor(text) {
    return text.trim().toLowerCase() === AMD_VENDOR_ID;
}

/**
 * Why a card's vendor could not be read, or null when the card simply
 * has no vendor file: it is then no PCI device, and so no AMD one.
 * @param {string} card
 * @param {Error} err
 * @returns {string | null}
 */
export function describeVendorError(card, err) {
    if (err.name === NOT_FOUND) {
        return null;
    }

    return describeReadError(vendorPath(card), err);
}

function listNamesSync(path) {
    return [...Deno.readDirSync(path)].map((entry) => entry.name);
}

//  One card's part of the look: AMD's, another vendor's, or unread.
function lookAtCard(card, readText) {
    let vendor;

    try {
        vendor = readText(vendorPath(card));
    } catch (err) {
        return sighting(false, describeVendorError(card, err));
    }

    return sighting(isAmdVendor(vendor));
}

/**
 * Whether a device under /sys/class/drm has AMD's vendor id now. A
 * card whose vendor could not be read is a problem only when no AMD
 * device was found: with one found, the answer is already yes.
 * @param {(path: string) => string[]} [listNames] - The names in a
 *     folder. Injected by tests.
 * @param {(path: string) => string} [readText] - Injected by tests.
 * @returns {Sighting}
 */
export function lookForAmdDevice(
    listNames = listNamesSync,
    readText = Deno.readTextFileSync,
) {
    let names;

    try {
        names = listNames(DRM_PATH);
    } catch (err) {
        if (err.name === NOT_FOUND) {
            return sighting(false);
        }

        return sighting(false, describeReadError(DRM_PATH, err));
    }

    let problem = null;

    for (const card of listCards(names)) {
        const seen = lookAtCard(card, readText);

        if (seen.found) {
            return seen;
        }

        problem = problem ?? seen.problem;
    }

    return sighting(false, problem);
}

/**
 * Both looks at once, for the fallback probe's reason.
 * @returns {{ nvidia: Sighting, amd: Sighting }}
 */
export function lookForGpus() {
    return {
        nvidia: lookForNvidiaDriver(),
        amd: lookForAmdDevice(),
    };
}
