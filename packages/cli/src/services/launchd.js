//  =====================================================================
//  launchd — a per-user LaunchAgent
//  =====================================================================
//  A LaunchAgent, not a LaunchDaemon: the router runs as you, reads
//  your config, and needs no root. Labels follow the instance:
//
//    tools.saxby.router         default instance
//    tools.saxby.router.dev     named instance
//
//  Logs go to ~/Library/Logs/saxby/, not /tmp, which macOS clears
//  on reboot — taking the evidence of a crash loop with it.

import { join } from "@std/path";
import { generatePlist, getHomeDir, SERVICE_PREFIX } from "@saxby/core";
import { runCommand, runOrThrow } from "./run.js";

const ROUTER_LABEL = `${SERVICE_PREFIX}.router`;
const AGENTS_DIR = "Library/LaunchAgents";
const LOGS_DIR = "Library/Logs/saxby";

//  launchd sends SIGTERM, then kills a job still running after its
//  ExitTimeOut, 20 seconds by default. Wait a little longer than that.
const UNLOAD_TIMEOUT_MS = 25_000;
const UNLOAD_POLL_MS = 250;

//  What every service command says when there is no home folder. The
//  service file and the logs both live under it.
const NO_HOME_MESSAGE =
    "HOME is not set. launchd keeps a user's services under " +
    "~/Library/LaunchAgents, and without HOME that folder cannot be " +
    "found. Set HOME and run the command again.";

function domain() {
    return `gui/${Deno.uid()}`;
}

function logPaths(label) {
    const dir = join(getHomeDir(), LOGS_DIR);

    return {
        dir,
        out: join(dir, `${label}.out.log`),
        error: join(dir, `${label}.error.log`),
    };
}

async function isLoaded(label) {
    const result = await runCommand("launchctl", [
        "print",
        `${domain()}/${label}`,
    ]);

    return result.code === 0;
}

/**
 * Unloads a job and waits until launchd has let it go.
 *
 * `launchctl bootout` returns while the job may still be shutting
 * down — saxbyd flushes its decision log on SIGTERM — and a bootstrap
 * that lands before it is gone fails with "5: Input/output error".
 * In a reinstall that left no service loaded at all.
 */
async function bootout(label) {
    await runOrThrow("launchctl", ["bootout", `${domain()}/${label}`]);

    const deadline = Date.now() + UNLOAD_TIMEOUT_MS;

    while (await isLoaded(label)) {
        if (Date.now() > deadline) {
            throw new Error(
                `${label} is still loaded ${UNLOAD_TIMEOUT_MS / 1000} s ` +
                    `after launchctl bootout. Check it with ` +
                    `'launchctl print ${domain()}/${label}'.`,
            );
        }

        await new Promise((resolve) => setTimeout(resolve, UNLOAD_POLL_MS));
    }
}

/**
 * The ServiceAdapter for macOS: saxbyd as a per-user LaunchAgent,
 * driven through `launchctl` in the user's GUI domain. Static, like
 * the backend adapters; nothing is instantiated.
 */
export class LaunchdAdapter {
    /** The adapter's key, as a config or a log names it. */
    static id = "launchd";

    /** What `saxby service status` prints as the supervisor. */
    static displayName = "launchd";

    /**
     * True on macOS, the only platform with launchd.
     * @returns {boolean}
     */
    static isSupported() {
        return Deno.build.os === "darwin";
    }

    /**
     * launchd is always present on macOS, so the one thing to check
     * is the home folder. The config loads without HOME when
     * XDG_CONFIG_HOME is set, and the first path built here from a
     * missing home folder then threw a TypeError: the command ended
     * in a stack trace, not a message.
     * @param {string | null} [home] - The home folder. Read from the
     *     environment when omitted; a test passes its own.
     * @returns {Promise<void>}
     * @throws {Error} when there is no home folder, with a message for
     *     whoever ran the command.
     */
    static preflight(home = getHomeDir()) {
        if (!home) {
            return Promise.reject(new Error(NO_HOME_MESSAGE));
        }

        return Promise.resolve();
    }

    /**
     * The launchd label for an instance: `tools.saxby.router` for the
     * default instance, with the instance name appended for a named
     * one.
     * @param {string | null} instance
     * @returns {string}
     */
    static name(instance) {
        if (!instance) {
            return ROUTER_LABEL;
        }

        return `${ROUTER_LABEL}.${instance}`;
    }

    /**
     * Where the instance's plist lives, under ~/Library/LaunchAgents.
     * @param {string | null} instance
     * @returns {string}
     */
    static path(instance) {
        const label = this.name(instance);

        return join(getHomeDir(), AGENTS_DIR, `${label}.plist`);
    }

    /**
     * The file to read when the service does not answer: its stdout
     * log under ~/Library/Logs/saxby.
     * @param {string | null} instance
     * @returns {string}
     */
    static logHint(instance) {
        return logPaths(this.name(instance)).out;
    }

    /**
     * The plist as text. Separate from install so it can be inspected
     * without touching launchd.
     */
    static render({ instance, binary, environment }) {
        const label = this.name(instance);
        const logs = logPaths(label);

        const args = [binary];

        if (instance) {
            args.push("--instance", instance);
        }

        const options = {
            Label: label,
            ProgramArguments: args,
            StandardOutPath: logs.out,
            StandardErrorPath: logs.error,
        };

        if (Object.keys(environment).length > 0) {
            options.EnvironmentVariables = environment;
        }

        return generatePlist(options);
    }

    /**
     * Writes the plist and bootstraps it, which starts saxbyd. A label
     * already loaded is unloaded first, so a reinstall is an update.
     * @param {Object} spec
     * @param {string | null} spec.instance
     * @param {string} spec.binary - Absolute path to saxbyd.
     * @param {Object<string, string>} spec.environment - Variables the
     *     service runs with.
     * @returns {Promise<void>}
     * @throws {Error} when launchctl refuses, with its own stderr.
     */
    static async install({ instance, binary, environment }) {
        const label = this.name(instance);
        const plistPath = this.path(instance);

        await Deno.mkdir(join(getHomeDir(), AGENTS_DIR), { recursive: true });
        await Deno.mkdir(logPaths(label).dir, { recursive: true });

        //  Reinstalling is updating: unload the old definition first,
        //  or bootstrap refuses a label that is already loaded.
        if (await isLoaded(label)) {
            await bootout(label);
        }

        const plist = this.render({ instance, binary, environment });

        await Deno.writeTextFile(plistPath, plist);
        await runOrThrow("launchctl", ["bootstrap", domain(), plistPath]);
    }

    /**
     * Unloads the job, waiting until launchd has let it go, and
     * removes the plist. A plist already gone is not an error.
     * @param {string | null} instance
     * @returns {Promise<void>}
     */
    static async uninstall(instance) {
        const label = this.name(instance);

        if (await isLoaded(label)) {
            await bootout(label);
        }

        await Deno.remove(this.path(instance)).catch(() => {});
    }

    /**
     * Kills and relaunches the loaded job with `launchctl kickstart`.
     * @param {string | null} instance
     * @returns {Promise<void>}
     * @throws {Error} when the plist exists but nothing is loaded,
     *     since kickstart would only say "Could not find service".
     */
    static async restart(instance) {
        const label = this.name(instance);

        //  The service file can exist with nothing loaded — after a
        //  failed bootstrap, or `launchctl bootout` by hand. kickstart
        //  then says only "Could not find service".
        if (!(await isLoaded(label))) {
            throw new Error(
                `${label} is installed but not loaded, so there is ` +
                    `nothing to restart. Run 'saxby service install' ` +
                    `to load it.`,
            );
        }

        await runOrThrow("launchctl", [
            "kickstart",
            "-k",
            `${domain()}/${label}`,
        ]);
    }

    /**
     * Whether the plist exists, whether launchd has the job loaded,
     * and the pid while it runs. Loaded without a pid means the job
     * exited and launchd still knows it.
     * @param {string | null} instance
     * @returns {Promise<{installed: boolean, loaded: boolean,
     *     pid: number | null}>}
     */
    static async status(instance) {
        const label = this.name(instance);

        let installed = true;

        try {
            await Deno.stat(this.path(instance));
        } catch {
            installed = false;
        }

        const result = await runCommand("launchctl", [
            "print",
            `${domain()}/${label}`,
        ]);

        if (result.code !== 0) {
            return { installed, loaded: false, pid: null };
        }

        //  Top-level "pid = N" only appears while the process runs.
        const match = result.stdout.match(/^\tpid = (\d+)$/m);
        const pid = match ? Number(match[1]) : null;

        return { installed, loaded: true, pid };
    }
}
