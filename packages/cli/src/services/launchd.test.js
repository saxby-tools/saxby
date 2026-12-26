import { assertEquals, assertRejects } from "@std/assert";
import { LaunchdAdapter } from "./launchd.js";

//  =====================================================================
//  The check before any service command
//  =====================================================================
//  Nothing here talks to launchd or reads the environment. The home
//  folder is handed in, so no test has to unset HOME for the whole
//  process, and the tests run the same on Linux.

const NO_HOME_MESSAGE =
    "HOME is not set. launchd keeps a user's services under " +
    "~/Library/LaunchAgents, and without HOME that folder cannot be " +
    "found. Set HOME and run the command again.";

Deno.test("launchd preflight — no home folder is said plainly", async () => {
    //  With XDG_CONFIG_HOME set the config loads without HOME, so
    //  this check is the first thing that can notice. Without it the
    //  service file's path was built from null and the command ended
    //  in a TypeError and a stack trace.
    for (const home of [null, ""]) {
        const error = await assertRejects(
            () => LaunchdAdapter.preflight(home),
            Error,
        );

        assertEquals(error.message, NO_HOME_MESSAGE);
    }
});

Deno.test("launchd preflight — a home folder passes", async () => {
    assertEquals(await LaunchdAdapter.preflight("/Users/fixture"), undefined);
});
