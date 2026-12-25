import { assertEquals, assertStringIncludes } from "@std/assert";
import { join } from "@std/path";
import {
    isAmdVendor,
    listCards,
    lookForAmdDevice,
    lookForGpus,
    lookForNvidiaDriver,
} from "./detect.js";

//  =====================================================================
//  Fixtures
//  =====================================================================
//  A made-up /proc and /sys. The looks take the file calls they make,
//  so these tests answer for a Linux machine on any OS.

const AMD = "0x1002\n";
const INTEL = "0x8086\n";
const NVIDIA = "0x10de\n";

function missing() {
    throw new Deno.errors.NotFound("no such file");
}

function denied() {
    throw new Deno.errors.PermissionDenied("not allowed");
}

/**
 * A fake /sys/class/drm. `vendors` maps a card's name to the text of
 * its vendor file, to an Error to throw, or to undefined for a card
 * with no vendor file.
 */
function fakeDrm(vendors) {
    const listNames = () => ["version", "renderD128", ...Object.keys(vendors)];

    const readText = (path) => {
        const [, card] = path.match(
            /^\/sys\/class\/drm\/(card\d+)\/device\/vendor$/,
        );

        const content = vendors[card];

        if (content === undefined) {
            throw new Deno.errors.NotFound(path);
        }

        if (content instanceof Error) {
            throw content;
        }

        return content;
    };

    return [listNames, readText];
}

function lookAt(vendors) {
    return lookForAmdDevice(...fakeDrm(vendors));
}

//  =====================================================================
//  The NVIDIA driver
//  =====================================================================

Deno.test("detect — a driver folder that is there is found", () => {
    const paths = [];

    const seen = lookForNvidiaDriver((path) => {
        paths.push(path);
    });

    assertEquals(seen, { found: true, problem: null });
    assertEquals(paths, ["/proc/driver/nvidia"]);
});

Deno.test("detect — a driver folder that is not there is an answer", () => {
    assertEquals(lookForNvidiaDriver(missing), {
        found: false,
        problem: null,
    });
});

Deno.test("detect — a /proc that can't be read is not 'no driver'", () => {
    const seen = lookForNvidiaDriver(denied);

    assertEquals(seen.found, false);
    assertEquals(
        seen.problem,
        "/proc/driver/nvidia could not be read (PermissionDenied)",
    );
});

Deno.test("detect — the real check finds a folder that exists", async () => {
    //  The real Deno.statSync, pointed at a folder this test makes,
    //  so the look is checked against a real file system on any OS.
    const dir = await Deno.makeTempDir();

    try {
        const real = (present) => () => Deno.statSync(present);

        assertEquals(lookForNvidiaDriver(real(dir)).found, true);
        assertEquals(lookForNvidiaDriver(real(join(dir, "gone"))), {
            found: false,
            problem: null,
        });
    } finally {
        await Deno.remove(dir, { recursive: true });
    }
});

//  =====================================================================
//  listCards() and the vendor id
//  =====================================================================

Deno.test("detect — cards are picked out and put in number order", () => {
    const names = ["renderD128", "card10", "card1-HDMI-A-1", "card2", "card0"];

    assertEquals(listCards(names), ["card0", "card2", "card10"]);
});

Deno.test("detect — AMD's vendor id is read in either case", () => {
    assertEquals(isAmdVendor("0x1002\n"), true);
    assertEquals(isAmdVendor("0X1002"), true);
    assertEquals(isAmdVendor("0x8086\n"), false);
    assertEquals(isAmdVendor("1002\n"), false);
    assertEquals(isAmdVendor(""), false);
});

//  =====================================================================
//  An AMD device
//  =====================================================================

Deno.test("detect — an AMD device is found", () => {
    assertEquals(lookAt({ card0: AMD }), { found: true, problem: null });
});

Deno.test("detect — an AMD card1 behind an Intel card0 is found", () => {
    assertEquals(lookAt({ card0: INTEL, card1: AMD }).found, true);
});

Deno.test("detect — other vendors alone are not found", () => {
    assertEquals(lookAt({ card0: INTEL, card1: NVIDIA }), {
        found: false,
        problem: null,
    });
});

Deno.test("detect — no cards at all is not found", () => {
    assertEquals(lookAt({}), { found: false, problem: null });
});

Deno.test("detect — a card with no vendor file is no AMD device", () => {
    assertEquals(lookAt({ card0: undefined }), {
        found: false,
        problem: null,
    });
});

Deno.test("detect — no /sys/class/drm is an answer: not found", () => {
    assertEquals(lookForAmdDevice(missing, missing), {
        found: false,
        problem: null,
    });
});

Deno.test("detect — a /sys that can't be read is not 'no device'", () => {
    const seen = lookForAmdDevice(denied, missing);

    assertEquals(seen.found, false);
    assertEquals(
        seen.problem,
        "/sys/class/drm could not be read (PermissionDenied)",
    );
});

Deno.test("detect — an unreadable vendor is a problem, not a no", () => {
    const seen = lookAt({
        card0: INTEL,
        card1: new Deno.errors.PermissionDenied("not allowed"),
    });

    assertEquals(seen.found, false);
    assertStringIncludes(seen.problem, "/sys/class/drm/card1/device/vendor");
    assertStringIncludes(seen.problem, "PermissionDenied");
});

Deno.test("detect — an AMD device found beats an unread card", () => {
    const seen = lookAt({
        card0: new Deno.errors.PermissionDenied("not allowed"),
        card1: AMD,
    });

    assertEquals(seen, { found: true, problem: null });
});

//  =====================================================================
//  The real looks, on whatever machine runs the tests
//  =====================================================================

Deno.test("detect — the real looks answer on any machine", () => {
    //  What they find depends on the machine, so only the shape is
    //  checked: each look answers, and neither throws.
    const seen = lookForGpus();

    for (const look of [seen.nvidia, seen.amd]) {
        assertEquals(typeof look.found, "boolean");
        assertEquals(look.problem === null || look.problem.length > 0, true);
    }
});
