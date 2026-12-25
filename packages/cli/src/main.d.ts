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
export {};
