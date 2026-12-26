/* @ts-self-types="./main.d.ts" */
/**
 * `saxby`, the command-line tool for Saxby, a local-first LLM routing
 * daemon. This entry point runs the program and exports nothing;
 * install it with `deno install -g -n saxby jsr:@saxby/cli` and run
 * `saxby --help`.
 *
 * `saxby service install` runs a compiled `saxbyd` only: one from a
 * release, Homebrew or the AUR. It refuses the `saxbyd` that a plain
 * `deno install` writes, which is a script that runs `deno`.
 *
 * @example Write a config, then ask whether the daemon is answering
 * ```bash
 * saxby config generate
 * saxby status
 * ```
 * @module
 */

import { Command } from "@cliffy/command";
import { CompletionsCommand } from "@cliffy/command/completions";
import { vramGuardMacCommand } from "@saxby/vram-guard-mac";
import { configCommand } from "./commands/config/index.js";
import { instanceCommand } from "./commands/instance/index.js";
import { probeCommand } from "./commands/probe.js";
import { reserveCommand } from "./commands/reserve.js";
import { serviceCommand } from "./commands/service/index.js";
import { statusCommand } from "./commands/status.js";
import { tokenCommand } from "./commands/token.js";
import packageConfig from "../deno.json" with { type: "json" };

//  Global so `saxby -i dev config generate` and
//  `saxby config generate -i dev` both work. Commands that use an
//  instance pass options.instance to resolveInstanceName in core,
//  which falls back to SAXBY_INSTANCE.
await new Command()
    .name("saxby")
    .version(packageConfig.version)
    .description("Local-first AI routing orchestrator.")
    .globalOption(
        "-i, --instance <name:string>",
        "Target a named instance instead of the default instance.",
    )
    .command("config", configCommand)
    .command("instance", instanceCommand)
    .command("probe", probeCommand)
    .command("reserve", reserveCommand)
    .command("service", serviceCommand)
    .command("status", statusCommand)
    .command("token", tokenCommand)
    .command("vram-guard-mac", vramGuardMacCommand)
    .command("completions", new CompletionsCommand())
    .parse(Deno.args);
