/**
 * `saxbyd`, the Saxby daemon. It sits in front of an OpenAI-compatible
 * backend and routes each chat request to the right local model,
 * logging every decision with its reasons. This entry point runs the
 * program and exports nothing; install it with
 * `deno install -g -n saxbyd jsr:@saxby/llm-router`.
 *
 * Installed that way, `saxbyd` runs in a terminal and cannot run as
 * a service: `deno install` writes a script that runs `deno`, and
 * `saxby service install` refuses it. For a service, install a
 * compiled `saxbyd` from a release, Homebrew or the AUR.
 *
 * @example Run with routing trace output
 * ```bash
 * saxbyd --trace
 * ```
 * @module
 */
export {};
