import { assertEquals, assertStringIncludes, assertThrows } from "@std/assert";
import { SystemdAdapter } from "./systemd.js";

//  =====================================================================
//  The unit as text
//  =====================================================================
//  Nothing here talks to systemd: `render` only builds text, so the
//  tests run the same on macOS. Each value written into the unit is
//  read back by the rules in systemd's man pages (systemd.syntax(7),
//  "Quoting"; systemd.unit(5), "Specifiers"), and must come back as
//  the text that went in.

const PLAIN_BINARY = "/opt/fixture/bin/saxbyd";

//  Paths that hold what systemd reads specially and still takes as
//  the path of a program, one kind each and then all at once.
const ODD_PROGRAMS = [
    "/opt/100%local/bin/saxbyd",
    "/opt/50%/saxbyd",
    "/opt/%h/%u/%%/saxbyd",
    "/opt/two words/saxbyd",
    "/opt/pay$roll/${HOME}/$$/saxbyd",
    "/opt/semi;colon/saxbyd",
    "/opt/café/日本/saxbyd",
    "/opt/all of them 100%/$x;/saxbyd",
];

//  What systemd will not have in a program's path, and what the
//  refusal calls each (string_is_safe in systemd's source, v257).
const REFUSED_PROGRAMS = [
    ['/opt/q"uote/saxbyd', "a double quote"],
    ["/opt/it's here/saxbyd", "an apostrophe"],
    ["/opt/back\\slash/saxbyd", "a backslash"],
    ["/opt/ta\tb/saxbyd", "a tab"],
    ["/opt/new\nline/saxbyd", "a line break"],
    ["/opt/car\rriage/saxbyd", "a line break"],
    ["/opt/bell\x07/saxbyd", "a control character"],
    ["/opt/del\x7f/saxbyd", "a control character"],
];

//  A forwarded folder may hold all of those: systemd takes them in an
//  Environment= value. So every odd path of either kind, and all of
//  it at once.
const ODD_FOLDERS = [
    ...ODD_PROGRAMS,
    ...REFUSED_PROGRAMS.map(([path]) => path),
    "/opt/ends-with-backslash\\",
    '/opt/all of "them"\\100%/$x/it\'s/new\nline',
];

//  What each escape this file writes inside double quotes stands for.
const ESCAPES = new Map([
    ["\\", "\\"],
    ['"', '"'],
    ["n", "\n"],
    ["r", "\r"],
]);

function render(spec) {
    return SystemdAdapter.render({
        instance: null,
        binary: PLAIN_BINARY,
        environment: {},
        ...spec,
    });
}

//  What follows `key=` on the unit's one line for that key.
function valueOf(unit, key) {
    const start = `${key}=`;
    const lines = unit.split("\n").filter((line) => line.startsWith(start));

    assertEquals(lines.length, 1, `${key}= lines in:\n${unit}`);

    return lines[0].slice(start.length);
}

//  One quoted item, read the way systemd reads it. Inside double
//  quotes a backslash starts one of the four ESCAPES, and after that
//  `%%` is a percent sign. Anything else systemd would read
//  specially throws: an escape this file never writes, a quote that
//  ends the item early, a raw line break, or a `%` that starts a
//  specifier.
function readBack(item) {
    if (!item.startsWith('"')) {
        throw new Error(`not quoted: ${item}`);
    }

    if (!item.endsWith('"')) {
        throw new Error(`not quoted: ${item}`);
    }

    const inner = item.slice(1, -1);

    let text = "";
    let index = 0;

    while (index < inner.length) {
        const char = inner[index];
        const next = inner[index + 1];

        if (char === '"') {
            throw new Error(`a bare quote ends the item early: ${item}`);
        }

        if (char === "\n" || char === "\r") {
            throw new Error(`a raw line break ends the line: ${item}`);
        }

        if (char === "\\") {
            if (!ESCAPES.has(next)) {
                throw new Error(`an escape nothing asked for: ${item}`);
            }

            text += ESCAPES.get(next);
            index += 2;
            continue;
        }

        if (char === "%") {
            if (next !== "%") {
                throw new Error(`a specifier, %${next}: ${item}`);
            }

            text += "%";
            index += 2;
            continue;
        }

        text += char;
        index += 1;
    }

    return text;
}

Deno.test("systemd unit — a plain install, letter for letter", () => {
    const unit = render({
        instance: "dev",
        environment: { NO_COLOR: "1", XDG_CONFIG_HOME: "/srv/fixture" },
    });

    assertEquals(
        unit,
        [
            "[Unit]",
            "Description=Saxby LLM router (the dev instance)",
            "",
            "[Service]",
            `ExecStart="${PLAIN_BINARY}" "--instance" "dev"`,
            "Restart=on-failure",
            "RestartSec=5",
            'Environment="NO_COLOR=1"',
            'Environment="XDG_CONFIG_HOME=/srv/fixture"',
            "",
            "[Install]",
            "WantedBy=default.target",
            "",
        ].join("\n"),
    );
});

Deno.test("systemd unit — a percent sign in the program's path", () => {
    //  `%l` is the host's short name to systemd. Written as it came,
    //  this path named a folder that install never checked.
    const unit = render({ binary: "/opt/100%local/bin/saxbyd" });

    assertEquals(
        valueOf(unit, "ExecStart"),
        '"/opt/100%%local/bin/saxbyd"',
    );
});

Deno.test("systemd unit — a percent sign in a forwarded folder", () => {
    const unit = render({
        environment: { XDG_CONFIG_HOME: "/home/fixture/50%/config" },
    });

    assertEquals(
        valueOf(unit, "Environment"),
        '"XDG_CONFIG_HOME=/home/fixture/50%%/config"',
    );
});

Deno.test("systemd unit — a line break never ends the unit's line", () => {
    //  Written raw, the break ended the Environment= line, systemd
    //  ignored what was left of it, and the unit loaded without the
    //  folder. What followed the break was read as a line of its own.
    const unit = render({
        environment: { XDG_CONFIG_HOME: "/srv/new\nRestart=no\rline" },
    });

    assertEquals(
        valueOf(unit, "Environment"),
        '"XDG_CONFIG_HOME=/srv/new\\nRestart=no\\rline"',
    );

    //  As many lines as a unit with a plain folder in that place.
    const plain = render({ environment: { XDG_CONFIG_HOME: "/srv/plain" } });

    assertEquals(unit.split(/[\n\r]/).length, plain.split("\n").length);
});

Deno.test("systemd unit — a dollar sign is written as it came", () => {
    //  Nothing in Environment=, and in ExecStart= the man page does
    //  not say `$$` is read as one `$` in the program's own path.
    const path = "/opt/pay$roll/${HOME}/$$";

    const unit = render({
        binary: `${path}/saxbyd`,
        environment: { XDG_CONFIG_HOME: path },
    });

    assertEquals(valueOf(unit, "ExecStart"), `"${path}/saxbyd"`);
    assertEquals(valueOf(unit, "Environment"), `"XDG_CONFIG_HOME=${path}"`);
});

Deno.test("systemd unit — the program's path reads back as given", () => {
    for (const binary of [PLAIN_BINARY, ...ODD_PROGRAMS]) {
        const unit = render({ binary });

        assertEquals(readBack(valueOf(unit, "ExecStart")), binary);
    }
});

Deno.test("systemd unit — a forwarded folder reads back as given", () => {
    for (const folder of ["/srv/fixture", ...ODD_FOLDERS]) {
        const unit = render({ environment: { XDG_CONFIG_HOME: folder } });

        assertEquals(
            readBack(valueOf(unit, "Environment")),
            `XDG_CONFIG_HOME=${folder}`,
        );
    }
});

//  =====================================================================
//  A program systemd will not run
//  =====================================================================
//  systemd reads the program's path out of its quotes and then turns
//  the unit down if the path holds a quote of either kind, a
//  backslash or a control character. No escaping gets such a path
//  through, so no unit is made for one: install stops with the
//  reason, where it once wrote the unit and left systemd to refuse
//  it.

Deno.test("systemd unit — a program systemd will not run gets no unit", () => {
    for (const [binary, what] of REFUSED_PROGRAMS) {
        const error = assertThrows(() => render({ binary }), Error);

        assertStringIncludes(
            error.message,
            `cannot run as a systemd service: its path holds ${what}.`,
            binary,
        );
    }
});

Deno.test("systemd unit — the refusal, letter for letter", () => {
    const error = assertThrows(
        () => render({ binary: "/opt/it's here/saxbyd" }),
        Error,
    );

    assertEquals(
        error.message,
        `"/opt/it's here/saxbyd" cannot run as a systemd service: its ` +
            `path holds an apostrophe.\n` +
            `   systemd does not start a program whose path holds a ` +
            `quote, an apostrophe, a backslash or a control character, ` +
            `such as a tab or a line break.\n` +
            `   Link or move the program to a path with none of them, ` +
            `and pass that path with --bin.`,
    );
});

Deno.test("systemd unit — the refusal shows a line break in the path", () => {
    //  Printed raw, the break would cut the message in two.
    const error = assertThrows(
        () => render({ binary: "/opt/new\nline/saxbyd" }),
        Error,
    );

    assertStringIncludes(error.message, '"/opt/new\\nline/saxbyd" cannot');
});

Deno.test("systemd unit — the program is judged before any folder", () => {
    //  A folder with the same character is fine, and is not what the
    //  message is about.
    const error = assertThrows(
        () =>
            render({
                binary: "/opt/it's/saxbyd",
                environment: { XDG_CONFIG_HOME: '/srv/q"uote' },
            }),
        Error,
    );

    assertStringIncludes(error.message, "an apostrophe");
});

Deno.test("systemd unit — only the program's path is held to the rule", () => {
    for (const [folder] of REFUSED_PROGRAMS) {
        const unit = render({ environment: { XDG_CONFIG_HOME: folder } });

        assertEquals(
            readBack(valueOf(unit, "Environment")),
            `XDG_CONFIG_HOME=${folder}`,
        );
    }
});

Deno.test("systemd unit — this file's reader refuses a specifier", () => {
    //  The two tests above lean on readBack. It must not pass a value
    //  systemd would change.
    assertThrows(() => readBack('"/opt/100%local"'), Error, "a specifier");
    assertThrows(() => readBack('"/opt/q"uote"'), Error, "a bare quote");
    assertThrows(() => readBack('"/opt/back\\slash"'), Error, "an escape");
    assertThrows(() => readBack('"/opt/new\nline"'), Error, "a raw line break");
    assertThrows(() => readBack("/opt/plain"), Error, "not quoted");
});
