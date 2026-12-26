import { assertEquals } from "@std/assert";
import { isSharedMemoryCeiling, MEMORY_PROBES } from "./index.js";

//  Which probe findMemoryProbe() picks depends on the machine the
//  tests run on, so only the order is checked here. Each probe's own
//  test covers when it says yes.

Deno.test("probes — the GPU probes are tried before the fallback", () => {
    assertEquals(
        MEMORY_PROBES.map((probe) => probe.id),
        ["darwin", "nvidia", "amd", "linux"],
    );
});

Deno.test("probes — every probe has the whole contract", () => {
    for (const probe of MEMORY_PROBES) {
        assertEquals(typeof probe.id, "string");
        assertEquals(typeof probe.displayName, "string");
        assertEquals(typeof probe.isSupported, "function");
        assertEquals(typeof probe.read, "function");
    }
});

Deno.test("probes — only the Linux GPU probes let the config lower", () => {
    //  macOS is left out on purpose: PyTorch's cap is a ratio of the
    //  measured number there. A probe that gains the flag by accident
    //  would lose that cap whenever memory.ceiling_gib is set.
    const lowers = MEMORY_PROBES
        .filter((probe) => probe.configLowersCeiling === true)
        .map((probe) => probe.id);

    assertEquals(lowers, ["nvidia", "amd"]);
});

Deno.test("probes — the shared-memory check is exported", () => {
    //  `saxby reserve` imports it from the package, beside the probes.
    assertEquals(
        isSharedMemoryCeiling(
            "amdgpu card0 mem_info_gtt_total (shared memory)",
        ),
        true,
    );
});
