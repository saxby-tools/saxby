//  =====================================================================
//  systemd — a `systemd --user` unit
//  =====================================================================
//  A user unit, not a system one: the router runs as you, reads your
//  config, and needs no root. Plain units rather than a template, so
//  the default instance keeps the plain name:
//
//    saxbyd.service            default instance
//    saxbyd-dev.service        named instance
//
//  User units stop at logout unless lingering is enabled for the
//  user (`loginctl enable-linger`). On a desktop that is usually what
//  you want; on a headless box it is not. Saxby does not change it.
//
//  No After=network-online.target: that target lives in the system
//  manager, so a user unit cannot see it and the line would be dead.
//  saxbyd binds a local port at boot and copes with an unreachable
//  upstream on its own.
//
//  Logs go to the journal: `journalctl --user -u saxbyd`.

import { join } from "@std/path";
import { getConfigDir, instancePhrase } from "@saxby/core";
import { COMMAND_NOT_FOUND, runCommand, runOrThrow } from "./run.js";

const UNIT_BASE = "saxbyd";
const UNIT_DIR = "systemd/user";
const RESTART_SEC = 5;

//  What systemd will not have in the path of the program a unit
//  runs, and what the refusal calls each. systemd reads the path out
//  of its quotes and then turns the unit down, with "Executable path
//  contains special characters", if the path holds a control
//  character, a quote of either kind, a backslash or DEL. Its man
//  page gives part of that: "The command to execute may contain
//  spaces, but control characters are not allowed"
//  (systemd.service(5), "Command lines", at 263). The quotes, the
//  backslash and DEL are in its source alone: `config_parse_exec` in
//  src/core/load-fragment.c and `string_is_safe` in
//  src/basic/string-util.c, read at v257. systemd 257 was seen to
//  refuse three of them, a double quote, a backslash and a line
//  break. The others were not tried.
//
//  No escaping gets such a path through, so no unit is written for
//  one. Through v0.9.10 the unit was written and systemd refused it.
//  An Environment= value may hold any of them (`env_value_is_valid`
//  in src/basic/env-util.c, v257).
const REFUSED_IN_PROGRAM = new Map([
    ['"', "a double quote"],
    ["'", "an apostrophe"],
    ["\\", "a backslash"],
    ["\t", "a tab"],
    ["\n", "a line break"],
    ["\r", "a line break"],
]);

//  Every other character below a space, and DEL.
const CONTROL_CHARACTER = "a control character";
const SPACE_CODE = 0x20;
const DELETE_CODE = 0x7f;

//  One ExecStart= argument or Environment= assignment, written so
//  systemd reads back the text it was given. What systemd reads
//  specially in those two settings is from its own man pages
//  (systemd 263, read Dec. 25, 2026). What systemd 257 did was seen
//  the same day with `systemd --test` in a container: units were
//  loaded, and no service was started.
//
//    white space   splits one item from the next, so each item is
//                  wrapped in double quotes (systemd.syntax(7),
//                  "Quoting")
//    `"` and `\`   end the item and start an escape inside quotes,
//                  so they are written `\"` and `\\` (the same page).
//                  That is for an Environment= value: a program
//                  whose path holds either is refused before this
//                  (REFUSED_IN_PROGRAM)
//    a line break  ends the unit's line. Inside quotes `\n` and `\r`
//                  are a newline and a carriage return (the same
//                  page). Written raw, either one cost the unit its
//                  whole Environment= line: systemd 257 loaded the
//                  unit without the forwarded folder, and read what
//                  followed the break as a line of its own.
//    `%`           starts a specifier in both settings: `%h` is the
//                  home folder and `%l` the host's short name. `%%`
//                  is a plain percent sign (systemd.unit(5),
//                  "Specifiers"). Through v0.9.10 a `%` was written
//                  as it came, so a folder named `100%local` became
//                  another path in the unit, and a letter that is no
//                  specifier stopped the unit from loading.
//    `$`           written as it comes. It means nothing in
//                  Environment= (systemd.exec(5)). In ExecStart= it
//                  starts a variable and `$$` is a plain dollar sign
//                  (systemd.service(5), "Command lines"), but the
//                  page does not say that holds for the first
//                  argument, the program, and that is the only one
//                  written here that can hold a `$`: an instance
//                  name cannot. systemd 257 took the program's path
//                  as written, and given `$$` there it looked for a
//                  file with `$$` in its name.
//
//  The backslash goes first, so the ones the other escapes add are
//  not doubled.
function quote(value) {
    const escaped = value
        .replaceAll("\\", "\\\\")
        .replaceAll('"', '\\"')
        .replaceAll("\n", "\\n")
        .replaceAll("\r", "\\r")
        .replaceAll("%", "%%");

    return `"${escaped}"`;
}

/**
 * What systemd refuses in a program's path, in words, or null when
 * the path holds nothing it refuses. The first one found is named.
 */
function findRefusedCharacter(path) {
    for (const char of path) {
        if (REFUSED_IN_PROGRAM.has(char)) {
            return REFUSED_IN_PROGRAM.get(char);
        }

        const code = char.codePointAt(0);

        if (code < SPACE_CODE) {
            return CONTROL_CHARACTER;
        }

        if (code === DELETE_CODE) {
            return CONTROL_CHARACTER;
        }
    }

    return null;
}

/**
 * The refusal for a program systemd will not run, for whoever ran
 * the command. The path is shown as JSON text, so a tab or a line
 * break in it can be seen and does not cut the message in two.
 */
function describeRefusedProgram(path, what) {
    return `${JSON.stringify(path)} cannot run as a systemd service: ` +
        `its path holds ${what}.\n` +
        `   systemd does not start a program whose path holds a ` +
        `quote, an apostrophe, a backslash or a control character, ` +
        `such as a tab or a line break.\n` +
        `   Link or move the program to a path with none of them, ` +
        `and pass that path with --bin.`;
}

function systemctl(args) {
    return runOrThrow("systemctl", ["--user", ...args]);
}

/**
 * The ServiceAdapter for Linux: saxbyd as a `systemd --user` unit,
 * driven through `systemctl --user`. Static, like the backend
 * adapters; nothing is instantiated.
 */
export class SystemdAdapter {
    /** The adapter's key, as a config or a log names it. */
    static id = "systemd";

    /** What `saxby service status` prints as the supervisor. */
    static displayName = "systemd --user";

    /**
     * True on Linux. Whether this session has a user manager is
     * preflight's question, since a container may not.
     * @returns {boolean}
     */
    static isSupported() {
        return Deno.build.os === "linux";
    }

    /**
     * Fails loudly when there is no user manager to talk to, rather
     * than writing a unit file nothing can load. Containers and some
     * minimal installs run without one.
     */
    static async preflight() {
        const result = await runCommand("systemctl", [
            "--user",
            "show-environment",
        ]);

        if (result.code === COMMAND_NOT_FOUND) {
            throw new Error("systemctl was not found. Is this a systemd host?");
        }

        if (result.code !== 0) {
            throw new Error(
                "systemd --user is not available in this session: " +
                    result.stderr.trim(),
            );
        }
    }

    /**
     * The unit name for an instance: `saxbyd.service` for the default
     * instance, `saxbyd-<name>.service` for a named one.
     * @param {string | null} instance
     * @returns {string}
     */
    static name(instance) {
        if (!instance) {
            return `${UNIT_BASE}.service`;
        }

        return `${UNIT_BASE}-${instance}.service`;
    }

    /**
     * Where the instance's unit file lives, under the user's
     * systemd/user config directory.
     * @param {string | null} instance
     * @returns {string}
     */
    static path(instance) {
        return join(getConfigDir(), UNIT_DIR, this.name(instance));
    }

    /**
     * The command to run when the service does not answer. Logs go to
     * the journal, so this is a `journalctl` line, not a file.
     * @param {string | null} instance
     * @returns {string}
     */
    static logHint(instance) {
        return `journalctl --user -u ${this.name(instance)}`;
    }

    /**
     * The unit as text. Separate from install so it can be inspected
     * without touching systemd.
     * @throws {Error} when the program's path holds a character
     *     systemd will not run a program from, with a message for
     *     whoever ran the command. No unit exists for such a path.
     */
    static render({ instance, binary, environment }) {
        const refused = findRefusedCharacter(binary);

        if (refused !== null) {
            throw new Error(describeRefusedProgram(binary, refused));
        }

        const args = [binary];

        if (instance) {
            args.push("--instance", instance);
        }

        const lines = [
            "[Unit]",
            `Description=Saxby LLM router (${instancePhrase(instance)})`,
            "",
            "[Service]",
            `ExecStart=${args.map(quote).join(" ")}`,
            "Restart=on-failure",
            `RestartSec=${RESTART_SEC}`,
        ];

        for (const [key, value] of Object.entries(environment)) {
            lines.push(`Environment=${quote(`${key}=${value}`)}`);
        }

        lines.push("", "[Install]", "WantedBy=default.target", "");

        return lines.join("\n");
    }

    /**
     * Writes the unit file, enables it and restarts it, so a reinstall
     * picks up the new unit rather than keeping the old process.
     * @param {Object} spec
     * @param {string | null} spec.instance
     * @param {string} spec.binary - Absolute path to saxbyd.
     * @param {Object<string, string>} spec.environment - Variables the
     *     service runs with.
     * @returns {Promise<void>}
     * @throws {Error} when systemd would not run the program, before
     *     anything is written, or when systemctl fails, with its own
     *     stderr.
     */
    static async install({ instance, binary, environment }) {
        const unit = this.name(instance);
        const unitPath = this.path(instance);

        //  First: it throws for a program systemd will not run, and
        //  no folder or file should be made for one.
        const text = this.render({ instance, binary, environment });

        await Deno.mkdir(join(getConfigDir(), UNIT_DIR), { recursive: true });

        await Deno.writeTextFile(unitPath, text);

        await systemctl(["daemon-reload"]);
        await systemctl(["enable", unit]);

        //  restart, not start: a reinstall must pick up the new unit.
        await systemctl(["restart", unit]);
    }

    /**
     * Stops and disables the unit, removes its file and reloads the
     * manager. A unit systemd never knew is not an error.
     * @param {string | null} instance
     * @returns {Promise<void>}
     */
    static async uninstall(instance) {
        const unit = this.name(instance);

        await runCommand("systemctl", ["--user", "disable", "--now", unit]);
        await Deno.remove(this.path(instance)).catch(() => {});
        await systemctl(["daemon-reload"]);
    }

    /**
     * Restarts the unit with `systemctl --user restart`.
     * @param {string | null} instance
     * @returns {Promise<void>}
     * @throws {Error} when systemctl fails, with its own stderr.
     */
    static async restart(instance) {
        await systemctl(["restart", this.name(instance)]);
    }

    /**
     * Whether the unit file exists, whether the unit is active, and
     * its main pid while it runs. `loaded` is "active" here, since a
     * user unit that is not running is not held by the manager.
     * @param {string | null} instance
     * @returns {Promise<{installed: boolean, loaded: boolean,
     *     pid: number | null}>}
     */
    static async status(instance) {
        let installed = true;

        try {
            await Deno.stat(this.path(instance));
        } catch {
            installed = false;
        }

        const result = await runCommand("systemctl", [
            "--user",
            "show",
            this.name(instance),
            "--property=ActiveState,MainPID",
        ]);

        if (result.code !== 0) {
            return { installed, loaded: false, pid: null };
        }

        const active = /^ActiveState=active$/m.test(result.stdout);
        const match = result.stdout.match(/^MainPID=(\d+)$/m);
        const pid = match && match[1] !== "0" ? Number(match[1]) : null;

        return { installed, loaded: active, pid };
    }
}
