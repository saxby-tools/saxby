//  =====================================================================
//  Decision log writer
//  =====================================================================
//  node:sqlite is built into Deno (since 2.2), so this adds no
//  dependency, no native build, and nothing that would complicate
//  `deno compile` across four targets.
//
//  DatabaseSync is SYNCHRONOUS. A write in the request path would
//  block the event loop on every request, so nothing here is called
//  inline: rows are queued and flushed in batches inside a single
//  transaction. A batch of fifty is sub-millisecond; a write per
//  request would not be.
//
//  Two-phase, as the schema describes, with one write between:
//
//    record(entry)        INSERT when the routing decision is made
//    sent(id, added)      UPDATE when the body goes upstream, with
//                         what Saxby added to it
//    complete(id, result) UPDATE when the response finishes
//
//  All three go through ONE FIFO queue. That ordering is load-bearing
//  — an UPDATE flushed before its INSERT would silently match no rows.
//
//  The memory broker's events and measured model sizes ride the same
//  queue (memory, saveModelSize), so they never write inline either.
//
//  A flush never throws. It runs from a timer, where a throw would
//  end the process, and from record() once the queue is full, where
//  it would land in a request. One row SQLite refuses costs that row
//  and no other ("Failed writes", below).
//
//  A flush can still WAIT, and everything waits with it. It runs on
//  the event loop, and against a file another program holds its first
//  write waits out busy_timeout there: about 5.4 s in one measured
//  flush, with no request served meanwhile. A known gap, written up
//  in docs/troubleshooting.md, and not something to paper over by
//  calling the log off the request path.

import { DatabaseSync } from "node:sqlite";
import { dirname } from "@std/path";
import { MIGRATIONS, SCHEMA_VERSION, VIEWS } from "./schema.js";
import { createPromptHasher, PROMPT_HASH_SCHEME } from "./client.js";
import packageConfig from "../../deno.json" with { type: "json" };

//  This build's version, stamped on every decision_log and
//  memory_events row (schema v10) so a fix's boundary can be read
//  from the log. One source: the package's deno.json, which
//  `saxbyd --version` and /saxby/v1/status read the same way. A JSON
//  import is part of the module graph, so `deno compile` carries the
//  value inside the binary and nothing is read from disk at run time.
const SAXBY_VERSION = packageConfig.version;

//  Flush when either threshold trips, whichever comes first.
const FLUSH_MAX_ROWS = 50;
const FLUSH_INTERVAL_MS = 500;

//  WAL lets the dashboard read while the daemon writes. NORMAL
//  synchronous is the standard WAL pairing: a crash can lose the last
//  transaction, which for an observability log is an acceptable trade
//  against an fsync per batch.
//
//  secure_delete zero-fills what a DELETE or UPDATE frees. Without it
//  a prompt blanked with `SET prompt = NULL` stays in the file's free
//  pages until a VACUUM. Deno's bundled SQLite ships with it off.
const PRAGMAS = [
    "PRAGMA journal_mode = WAL",
    "PRAGMA synchronous = NORMAL",
    "PRAGMA busy_timeout = 5000",
    "PRAGMA secure_delete = ON",
];

//  Owner-only. The log holds prompts whenever log_prompts is on, and
//  the -wal file holds the latest batches either way. SQLite gives
//  -wal and -shm the main file's mode, so fixing the main file once
//  covers every later open; both are fixed here too for the open
//  that finds them already there.
const MODE_FILE = 0o600;
const MODE_DIR = 0o700;
const MODE_MASK = 0o777;
const IN_MEMORY = ":memory:";

//  The prompt hash key: 32 random bytes as 64 hex characters, made on
//  first open and never rotated by Saxby. Deleting the file starts a
//  new key, and grouping starts over from there.
const KEY_BYTES = 32;
const KEY_HEX = /^[0-9a-f]{64}$/;

//  Single source of truth for the INSERT. The SQL and the value array
//  are both generated from this list, so they cannot drift — the
//  failure mode of a hand-maintained 30-placeholder statement is a
//  silent column shift, which would poison the archive invisibly.
const INSERT_COLUMNS = [
    "log_id",
    "request_id",
    "received_at",
    "client_id",
    "client_signature",
    "user_agent",
    "requested_model",
    "stream",
    "tier",
    "route",
    "selected_model",
    "override_persona",
    "tags",
    "candidates",
    "scores",
    "skipped",
    "abstentions",
    "exhausted",
    "features",
    "histogram",
    "est_tokens",
    "chars",
    "lines",
    "code_ratio",
    "confidence",
    "embedding_model",
    "embedding_dim",
    "prompt_hash",
    "prompt_hash_scheme",
    "prompt",
    "system_prefix",
    "client_defaults",
    "message_prefix",
    "message_prefix_gap_hours",
    "audio_moved",
    "proxy_kind",
    "proxy_user",
    "proxy_addr",
    "saxby_version",
];

const INSERT_SQL = `
    INSERT INTO decision_log (${INSERT_COLUMNS.join(", ")})
    VALUES (${INSERT_COLUMNS.map(() => "?").join(", ")})
`;

const COMPLETE_SQL = `
    UPDATE decision_log SET
        completed_at      = ?,
        ttfb_ms           = ?,
        duration_ms       = ?,
        outcome           = ?,
        prompt_tokens     = ?,
        completion_tokens = ?
    WHERE log_id = ?
`;

//  What Saxby added to a request's body (routes/v1/chat.js), written
//  once the body has been rewritten and is going upstream. The four
//  facts take five columns: the time note has its gap beside it.
const SENT_SQL = `
    UPDATE decision_log SET
        system_prefix            = ?,
        client_defaults          = ?,
        message_prefix           = ?,
        message_prefix_gap_hours = ?,
        audio_moved              = ?
    WHERE log_id = ?
`;

//  Memory broker events. Generated the same way as INSERT_SQL, for the
//  same reason.
const MEMORY_COLUMNS = [
    "at",
    "subject",
    "event",
    "reason",
    "reservation_id",
    "request_id",
    "model",
    "label",
    "pid",
    "child_pid",
    "bytes",
    "wait_ms",
    "ceiling_bytes",
    "margin_bytes",
    "pinned_bytes",
    "loaded_bytes",
    "reserved_bytes",
    "free_bytes",
    "used_bytes",
    "budget",
    "saxby_version",
];

const MEMORY_SQL = `
    INSERT INTO memory_events (${MEMORY_COLUMNS.join(", ")})
    VALUES (${MEMORY_COLUMNS.map(() => "?").join(", ")})
`;

//  What each kind of queued write is called when one is dropped.
const WRITE_NAMES = {
    insert: "decision_log row",
    sent: "decision_log additions",
    complete: "decision_log outcome",
    memory: "memory_events row",
    size: "model_sizes row",
    seen: "message_seen row",
    prune: "message_seen sweep",
};

//  The columns a write fills, in bind order, for the two statements
//  built from a list. A value SQLite cannot store is named by its
//  column there, and by its position alone in the other kinds.
const WRITE_COLUMNS = {
    insert: INSERT_COLUMNS,
    memory: MEMORY_COLUMNS,
};

//  Telling a row's fault from the file's ("Failed writes", below).
//
//  SQLITE_ERROR is the code node:sqlite puts on an error SQLite
//  raised. Any other error was thrown by the binding, before SQLite
//  saw the statement. errcode is SQLite's extended result code, and
//  its low byte is the primary one. Four primary codes are earned by
//  a statement's own values: a value too big (TOOBIG, 18), a
//  constraint such as NOT NULL or a STRICT column's type (CONSTRAINT,
//  19), a value that cannot be a rowid (MISMATCH, 20) and a parameter
//  past the statement's last (RANGE, 25). Every other code is about
//  the file: BUSY, FULL, IOERR, READONLY, CORRUPT.
const SQLITE_ERROR = "ERR_SQLITE_ERROR";
const SQLITE_PRIMARY_MASK = 0xff;
const SQLITE_ROW_FAULTS = [18, 19, 20, 25];

//  The JS types node:sqlite binds, besides null and bytes. It refuses
//  a function, an object, a boolean and undefined.
const STORABLE_TYPES = ["number", "bigint", "string"];

//  A request id as observability/trace.js makes one, or made one
//  through v0.9.10. Only an id of this shape is printed beside a
//  dropped row, so that line can hold nothing a caller wrote.
const REQUEST_ID = /^req_[0-9a-f]{1,32}$/;

const SIZE_UPSERT_SQL = `
    INSERT INTO model_sizes (model, bytes, measured_at) VALUES (?, ?, ?)
    ON CONFLICT(model) DO UPDATE SET
        bytes       = excluded.bytes,
        measured_at = excluded.measured_at
`;

const SIZE_SELECT_SQL = `
    SELECT model, bytes, measured_at FROM model_sizes
`;

//  First-seen times for the time note (prefix/apply.js). OR IGNORE,
//  so a message seen again keeps its first time, and a repeat of the
//  same text in one conversation shares it.
const SEEN_INSERT_SQL = `
    INSERT OR IGNORE INTO message_seen
        (conversation_key, message_hash, first_seen_at)
    VALUES (?, ?, ?)
`;

const SEEN_SELECT_SQL = `
    SELECT message_hash, first_seen_at FROM message_seen
    WHERE conversation_key = ?
`;

//  A conversation goes whole, judged by its newest row.
const SEEN_PRUNE_SQL = `
    DELETE FROM message_seen WHERE conversation_key IN (
        SELECT conversation_key FROM message_seen
        GROUP BY conversation_key
        HAVING MAX(first_seen_at) < ?
    )
`;

//  How long a conversation's first-seen rows outlive its last message,
//  and how often the sweep runs. Ninety days is past any pause the
//  lab measured (seven weeks); a conversation resumed later gets the
//  resume time on every message, which is the first-request case
//  again. The sweep rides the write queue and runs only when a row is
//  written, so an idle instance keeps what it has.
const SEEN_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;
const SEEN_PRUNE_INTERVAL_MS = 60 * 60 * 1000;

//  ---------------------------------------------------------------------
//  Serialisation helpers
//  ---------------------------------------------------------------------
//  STRICT tables reject a JS object, so every JSON column is stringified
//  exactly once, here. Doing it at the call site is how you end up with
//  half the rows holding "[object Object]".

function toJson(value) {
    if (value === null) {
        return null;
    }

    if (value === undefined) {
        return null;
    }

    return JSON.stringify(value);
}

function toBool(value) {
    if (value === null) {
        return null;
    }

    if (value === undefined) {
        return null;
    }

    return value ? 1 : 0;
}

//  ---------------------------------------------------------------------
//  File modes
//  ---------------------------------------------------------------------

/**
 * Sets one path to the mode, if it exists and differs. Returns
 * whether anything changed. A platform that reports no mode (Windows)
 * is left alone.
 */
function tightenMode(target, mode) {
    let current;

    try {
        current = Deno.statSync(target).mode;
    } catch {
        return false;
    }

    if (current === null) {
        return false;
    }

    if ((current & MODE_MASK) === mode) {
        return false;
    }

    Deno.chmodSync(target, mode);

    return true;
}

/**
 * Makes the log, its WAL files and the folder holding them owner-only.
 * Returns the paths it changed. Never throws: a mode that cannot be
 * set costs a warning, not the log.
 */
function tightenModes(path) {
    if (path === IN_MEMORY) {
        return [];
    }

    const targets = [
        [dirname(path), MODE_DIR],
        [path, MODE_FILE],
        [`${path}-wal`, MODE_FILE],
        [`${path}-shm`, MODE_FILE],
    ];

    const changed = [];

    for (const [target, mode] of targets) {
        try {
            if (tightenMode(target, mode)) {
                changed.push(target);
            }
        } catch (err) {
            console.warn(
                `⚠️  could not make ${target} owner-only: ${err.message}`,
            );
        }
    }

    return changed;
}

//  ---------------------------------------------------------------------
//  Prompt hash key
//  ---------------------------------------------------------------------

function hexToBytes(hex) {
    const bytes = new Uint8Array(hex.length / 2);

    for (let i = 0; i < bytes.length; i++) {
        bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
    }

    return bytes;
}

/**
 * Reads the instance's key, creating it owner-only on first open.
 * With no path (tests, in-memory logs) the key lives for this process
 * only. A key that cannot be read or written stops the open: a folder
 * that cannot hold a key cannot hold a WAL file either.
 */
function readOrCreateKey(keyPath) {
    if (!keyPath) {
        return crypto.getRandomValues(new Uint8Array(KEY_BYTES));
    }

    let hex = null;

    try {
        hex = Deno.readTextFileSync(keyPath).trim();
    } catch (err) {
        if (!(err instanceof Deno.errors.NotFound)) {
            throw err;
        }
    }

    if (hex === null) {
        const bytes = crypto.getRandomValues(new Uint8Array(KEY_BYTES));
        const fresh = [...bytes]
            .map((b) => b.toString(16).padStart(2, "0"))
            .join("");

        Deno.writeTextFileSync(keyPath, `${fresh}\n`, { mode: MODE_FILE });

        return bytes;
    }

    if (!KEY_HEX.test(hex)) {
        throw new Error(
            `${keyPath} is not a prompt hash key (64 hex characters). ` +
                `Move it aside to start a new key.`,
        );
    }

    tightenMode(keyPath, MODE_FILE);

    return hexToBytes(hex);
}

//  ---------------------------------------------------------------------
//  Schema management
//  ---------------------------------------------------------------------

function currentVersion(db) {
    const row = db.prepare("PRAGMA user_version").get();

    return row.user_version ?? 0;
}

function migrate(db) {
    const from = currentVersion(db);

    if (from >= SCHEMA_VERSION) {
        return { from, to: from, applied: 0 };
    }

    let applied = 0;

    //  Migration at index i upgrades the store TO version i + 1.
    for (let i = from; i < MIGRATIONS.length; i++) {
        db.exec("BEGIN");

        try {
            db.exec(MIGRATIONS[i]);
            db.exec(`PRAGMA user_version = ${i + 1}`);
            db.exec("COMMIT");
            applied++;
        } catch (err) {
            db.exec("ROLLBACK");

            throw new Error(
                `Migration to v${i + 1} failed: ${err.message}`,
            );
        }
    }

    return { from, to: SCHEMA_VERSION, applied };
}

function refreshViews(db) {
    //  Views are derived, never data. Rebuilding on every open keeps
    //  them in lockstep with the code rather than with the file.
    db.exec(VIEWS);
}

function stampMeta(db) {
    const upsert = db.prepare(`
        INSERT INTO meta (key, value) VALUES (?, ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `);

    upsert.run("schema_version", String(SCHEMA_VERSION));
    upsert.run("last_opened_at", new Date().toISOString());
}

//  ---------------------------------------------------------------------
//  Read-only access
//  ---------------------------------------------------------------------
/**
 * Opens the decision log for reading only, as the dashboard does.
 * Read-only by FLAG, not by convention: the observability layer must
 * be structurally incapable of corrupting the archive it observes.
 * @param {string} path
 * @returns {DatabaseSync}
 */
export function openDecisionLogReadOnly(path) {
    return new DatabaseSync(path, { readOnly: true });
}

//  ---------------------------------------------------------------------
//  Failed writes
//  ---------------------------------------------------------------------
//  A batch is one transaction, so one write SQLite refuses undoes
//  every row in it. Which rows can still be stored depends on whose
//  fault the failure was.
//
//  The row's: a value of a type SQLite has no storage for, a NULL in
//  a NOT NULL column, text in a STRICT INTEGER column. It fails the
//  same way every time and says nothing about the rows around it. The
//  batch is written again row by row, and that row alone is lost. A
//  client once did this with one header: `User-Agent:
//  constructor/1.0` made the client's id a function, and every row
//  queued beside it went too.
//
//  The file's: locked, full, read-only. Every row would fail, and
//  each try may wait out busy_timeout first, so the writer stops at
//  the first one and drops what is left.
//
//  What is printed about a dropped row holds nothing from the row.
//  SQLite's own messages name a table, a column or a constraint,
//  never a value. A reason worked out here names a column and a JS
//  type.

function isStorable(value) {
    if (value === null) {
        return true;
    }

    if (ArrayBuffer.isView(value)) {
        return true;
    }

    return STORABLE_TYPES.includes(typeof value);
}

/**
 * Names each value of a write that SQLite cannot store, by position,
 * column and JS type: `value 4 (client_id) is of type function`.
 * @param {{ kind: string, values: unknown[] }} op
 * @returns {string[]}
 */
function findUnstorable(op) {
    const columns = WRITE_COLUMNS[op.kind] ?? [];
    const found = [];

    for (let i = 0; i < op.values.length; i++) {
        const value = op.values[i];

        if (isStorable(value)) {
            continue;
        }

        const column = columns[i] ? ` (${columns[i]})` : "";

        found.push(`value ${i + 1}${column} is of type ${typeof value}`);
    }

    return found;
}

/**
 * Whether a failed write is the row's own fault, so that the rows
 * queued with it can still be stored.
 * @param {unknown} err - what the statement threw
 * @returns {boolean}
 */
function isRowFault(err) {
    //  Thrown by the binding before SQLite saw the statement: a value
    //  it cannot bind. The file was never asked.
    if (err?.code !== SQLITE_ERROR) {
        return true;
    }

    //  BEGIN and COMMIT fail with no result code, and no row is to
    //  blame for either.
    if (typeof err.errcode !== "number") {
        return false;
    }

    return SQLITE_ROW_FAULTS.includes(err.errcode & SQLITE_PRIMARY_MASK);
}

/**
 * Why a write was refused, in words that hold nothing from the write.
 * @param {{ kind: string, values: unknown[] }} op
 * @param {unknown} err - what the statement threw
 * @returns {string}
 */
function describeFault(op, err) {
    if (err?.code === SQLITE_ERROR) {
        return err.message;
    }

    //  Any other message was written by the binding, and nothing here
    //  can vouch for what it quotes. The reason is read off the
    //  values instead.
    const unstorable = findUnstorable(op);

    if (unstorable.length > 0) {
        return `${unstorable.join(", ")}, which SQLite cannot store`;
    }

    return `refused before it reached SQLite (${err?.name ?? "error"})`;
}

/**
 * Names a dropped write: what it was and, when the write carries a
 * request id of the shape Saxby makes, whose.
 * @param {{ kind: string, requestId?: unknown }} op
 * @returns {string}
 */
function describeWrite(op) {
    const name = WRITE_NAMES[op.kind] ?? "write";

    if (typeof op.requestId !== "string") {
        return name;
    }

    if (!REQUEST_ID.test(op.requestId)) {
        return name;
    }

    return `${name} [${op.requestId}]`;
}

//  ---------------------------------------------------------------------
//  Writer
//  ---------------------------------------------------------------------

/**
 * Opens (and migrates) the decision log, returning a writer.
 *
 * @param {string} path
 * @param {Object} config - reads config.log_prompts and
 *   config.log_proxy_users, once; a reload passes the new values to
 *   setLogPrompts and setLogProxyUsers
 * @param {string | null} keyPath - the instance's prompt-hash.key;
 *   null keeps a key for this process only
 */
export async function openDecisionLog(path, config, keyPath = null) {
    const hashPrompt = await createPromptHasher(readOrCreateKey(keyPath));

    const db = new DatabaseSync(path);

    for (const pragma of PRAGMAS) {
        db.exec(pragma);
    }

    const tightened = tightenModes(path);

    const migration = migrate(db);

    refreshViews(db);
    stampMeta(db);

    const insertStmt = db.prepare(INSERT_SQL);
    const completeStmt = db.prepare(COMPLETE_SQL);
    const memoryStmt = db.prepare(MEMORY_SQL);
    const sizeStmt = db.prepare(SIZE_UPSERT_SQL);

    const seenSelectStmt = db.prepare(SEEN_SELECT_SQL);

    const statements = {
        insert: insertStmt,
        sent: db.prepare(SENT_SQL),
        complete: completeStmt,
        memory: memoryStmt,
        size: sizeStmt,
        seen: db.prepare(SEEN_INSERT_SQL),
        prune: db.prepare(SEEN_PRUNE_SQL),
    };

    const queue = [];

    let timer = null;
    let closed = false;
    let written = 0;
    let dropped = 0;
    let seenPrunedAt = 0;

    //  Changed only by setLogPrompts and setLogProxyUsers, when the
    //  config is reloaded.
    let logPrompts = Boolean(config.log_prompts);
    let logProxyUsers = Boolean(config.log_proxy_users);

    //  ---- Flush -----------------------------------------------------

    //  Ends a transaction that failed. After some errors, a full disk
    //  among them, SQLite has rolled back already and ROLLBACK itself
    //  throws. Nothing is left to undo then, and a flush must not
    //  throw over it.
    //
    //  ROLLBACK ends whatever transaction is open on this connection,
    //  and the exemplar cache writes through the same one
    //  (semantic/exemplars.js). That is safe only while nothing holds
    //  a transaction open across an await, as nothing does today.
    function rollback() {
        try {
            db.exec("ROLLBACK");
        } catch {
            //  No transaction was open.
        }
    }

    //  A failed log write must never take the router down. Loud, not
    //  fatal. This line is for a batch of which nothing was stored.
    function reportLost(count, err) {
        dropped += count;

        console.error(
            `⚠️  decision log flush failed (${count} rows dropped): ` +
                `${err?.message}`,
        );
    }

    /**
     * Writes a batch as one transaction, the usual path. Returns null,
     * or the error that undid the whole batch.
     */
    function writeTogether(batch) {
        try {
            db.exec("BEGIN");

            for (const op of batch) {
                statements[op.kind].run(...op.values);
            }

            db.exec("COMMIT");
        } catch (err) {
            rollback();

            return err;
        }

        return null;
    }

    /**
     * Writes a batch one row at a time, in queue order, after a row's
     * fault undid it as one transaction ("Failed writes", above). A
     * row SQLite refuses is dropped and named, and the rows around it
     * are stored. Stops at the first error that is the file's, keeps
     * what it had stored, and says how many rows that was.
     */
    function writeApart(batch) {
        let kept = 0;

        for (let i = 0; i < batch.length; i++) {
            const op = batch[i];

            try {
                statements[op.kind].run(...op.values);
                kept++;
            } catch (err) {
                if (!isRowFault(err)) {
                    const rest = batch.length - i;

                    written += kept;
                    dropped += rest;

                    //  Not reportLost's line: the rows before this
                    //  one were stored, and the line has to say so.
                    console.error(
                        `⚠️  decision log flush failed partway (${kept} ` +
                            `of ${batch.length} rows written, last ` +
                            `${rest} dropped): ${err?.message}`,
                    );

                    return;
                }

                dropped++;

                console.error(
                    `⚠️  decision log dropped a ${describeWrite(op)}: ` +
                        `${describeFault(op, err)}`,
                );
            }
        }

        written += kept;

        console.error(
            `⚠️  decision log stored that batch row by row: ${kept} of ` +
                `${batch.length} written`,
        );
    }

    function flush() {
        if (timer !== null) {
            clearTimeout(timer);
            timer = null;
        }

        if (queue.length === 0) {
            return 0;
        }

        const batch = queue.splice(0, queue.length);
        const failure = writeTogether(batch);

        if (failure === null) {
            written += batch.length;

            return batch.length;
        }

        if (!isRowFault(failure)) {
            reportLost(batch.length, failure);

            return batch.length;
        }

        writeApart(batch);

        return batch.length;
    }

    function scheduleFlush() {
        if (queue.length >= FLUSH_MAX_ROWS) {
            flush();
            return;
        }

        if (timer !== null) {
            return;
        }

        timer = setTimeout(flush, FLUSH_INTERVAL_MS);

        //  Never hold the process open just to flush a log.
        Deno.unrefTimer(timer);
    }

    function enqueue(op) {
        if (closed) {
            return;
        }

        queue.push(op);
        scheduleFlush();
    }

    //  ---- Phase 1: the routing decision -----------------------------

    /**
     * Records a routing decision. Returns the log_id used to close it.
     */
    function record(entry) {
        const logId = crypto.randomUUID();

        //  What the guard established about a caller that came through
        //  a trusted proxy (security/guard.js), or null. The kind is a
        //  fact about the path; the login and address name a person or
        //  a device, and are kept only when asked, like prompt text.
        const caller = entry.proxyCaller ?? null;
        const identified = logProxyUsers ? caller : null;

        const row = {
            log_id: logId,
            request_id: entry.requestId,
            received_at: entry.receivedAt,

            client_id: entry.client.id,
            client_signature: entry.client.signature,
            user_agent: entry.client.userAgent,

            requested_model: entry.requestedModel,
            stream: toBool(entry.stream),

            tier: String(entry.decision.tier),
            route: entry.decision.route,
            //  Empty, not NULL, for a refused request: the column is
            //  NOT NULL, and no model was used. Its outcome is
            //  'refused', alongside completed | aborted | upstream_error
            //  | router_error.
            selected_model: entry.decision.model ?? "",
            override_persona: entry.intent.override,

            tags: toJson(entry.intent.tags),
            candidates: toJson(entry.decision.candidates),
            scores: toJson(entry.decision.scores),
            skipped: toJson(entry.decision.skipped),
            abstentions: toJson(entry.decision.abstentions),
            exhausted: toBool(entry.decision.exhausted),

            features: toJson(entry.intent.features),
            histogram: toJson(entry.intent.histogram),
            est_tokens: entry.intent.metrics.estimatedTokens,
            chars: entry.intent.metrics.chars,
            lines: entry.intent.metrics.lines,
            code_ratio: entry.intent.metrics.codeRatio,

            //  Populated by Tier 3 in Milestone 5.
            confidence: entry.semantic?.confidence ?? null,
            embedding_model: entry.semantic?.model ?? null,
            embedding_dim: entry.semantic?.dim ?? null,

            prompt_hash: entry.promptHash,
            prompt_hash_scheme: PROMPT_HASH_SCHEME,
            prompt: logPrompts ? entry.prompt : null,

            //  What Saxby adds to the body is not known yet. The body
            //  is rewritten only once the request is going upstream,
            //  and sent() fills these in then. Set here and never
            //  read from the entry, so a route cannot say a body was
            //  changed before it was: a refused row once carried a
            //  time note and an audio count for a body that went
            //  nowhere. 0, never NULL, for the note and the count:
            //  NULL is a row older than the column.
            system_prefix: null,
            client_defaults: null,
            message_prefix: 0,
            message_prefix_gap_hours: null,
            audio_moved: 0,

            proxy_kind: caller?.kind ?? null,
            proxy_user: identified?.user ?? null,
            proxy_addr: identified?.addr ?? null,

            //  Set here and never read from the entry, so a route
            //  cannot leave it out or say otherwise.
            saxby_version: SAXBY_VERSION,
        };

        enqueue({
            kind: "insert",
            requestId: entry.requestId,
            values: INSERT_COLUMNS.map((column) => row[column] ?? null),
        });

        return logId;
    }

    //  ---- Between the two: what was sent ----------------------------

    /**
     * Fills in what Saxby added to a request's body, once the body has
     * been rewritten and is going upstream. A row this is never called
     * for keeps saying nothing was added, which is true of it: a
     * request that was refused, or one that never got as far as being
     * sent.
     *
     * @param {string} logId - from record()
     * @param {Object} added
     * @param {string | null} added.systemPrefix - the text applied
     * @param {Object | null} added.clientDefaults - fields filled in
     * @param {{ gapHours: number | null } | null} added.messagePrefix
     *     - set when the time note was on; the gap its latest note
     *     named, or null for no sentence
     * @param {number} added.audioMoved - messages whose audio moved
     */
    function sent(logId, added) {
        if (!logId) {
            return;
        }

        enqueue({
            kind: "sent",
            values: [
                added.systemPrefix ?? null,
                toJson(added.clientDefaults),

                //  The time note: whether it was on, and the gap the
                //  latest note named. NULL gap means no sentence.
                toBool(Boolean(added.messagePrefix)),
                added.messagePrefix?.gapHours ?? null,

                //  How many messages had their audio moved ahead of
                //  the rest (pipeline/audio-first.js). 0, never NULL,
                //  when none was: NULL is a row older than the column.
                added.audioMoved ?? 0,
                logId,
            ],
        });
    }

    //  ---- Phase 2: the outcome --------------------------------------

    /**
     * Closes a row. A row never closed stays NULL, which is how an
     * abandoned request stays visible instead of vanishing.
     */
    function complete(logId, result) {
        if (!logId) {
            return;
        }

        enqueue({
            kind: "complete",
            values: [
                new Date().toISOString(),
                result.ttfbMs ?? null,
                result.durationMs ?? null,
                result.outcome,
                result.promptTokens ?? null,
                result.completionTokens ?? null,
                logId,
            ],
        });
    }

    //  ---- Memory broker ----------------------------------------------

    //  The parts of a budget no column holds, kept so a row can be
    //  checked by hand: where each pinned size came from, and why a
    //  term was unknown.
    function budgetDetail(budget) {
        return {
            ceiling_source: budget.ceilingSource,
            pinned: budget.pinned,
            loaded: budget.loaded,
            unknowns: budget.unknowns,
            used_source: budget.usedSource,
        };
    }

    /**
     * Records one memory broker event (memory/broker.js shapes it).
     */
    function memory(event) {
        const budget = event.budget ?? null;

        const row = {
            at: event.at,
            subject: event.subject,
            event: event.event,
            reason: event.reason,
            reservation_id: event.reservationId,
            request_id: event.requestId,
            model: event.model,
            label: event.label,
            pid: event.pid,
            child_pid: event.childPid,
            bytes: event.bytes,
            wait_ms: event.waitMs,
            ceiling_bytes: budget?.ceilingBytes,
            margin_bytes: budget?.marginBytes,
            pinned_bytes: budget?.pinnedBytes,
            loaded_bytes: budget?.loadedBytes,
            reserved_bytes: budget?.reservedBytes,
            free_bytes: budget?.freeBytes,
            used_bytes: budget?.usedBytes,
            budget: budget ? toJson(budgetDetail(budget)) : null,
            saxby_version: SAXBY_VERSION,
        };

        enqueue({
            kind: "memory",
            requestId: event.requestId,
            values: MEMORY_COLUMNS.map((column) => row[column] ?? null),
        });
    }

    function saveModelSize(model, bytes, measuredAt) {
        enqueue({ kind: "size", values: [model, bytes, measuredAt] });
    }

    /**
     * Every remembered model size, read once at boot. Synchronous, like
     * the exemplar cache's read.
     */
    function loadModelSizes() {
        return db.prepare(SIZE_SELECT_SQL).all().map((row) => ({
            model: row.model,
            bytes: row.bytes,
            measuredAt: row.measured_at,
        }));
    }

    //  ---- Message prefix ---------------------------------------------

    /**
     * When each message of one conversation was first seen: a Map of
     * message hash to ISO time. Synchronous and on the request path,
     * like the size cache's read: one indexed lookup per request, and
     * the note cannot be built without it.
     * @param {string} conversationKey
     * @returns {Map<string, string>}
     */
    function findFirstSeen(conversationKey) {
        const seen = new Map();

        for (const row of seenSelectStmt.all(conversationKey)) {
            seen.set(row.message_hash, row.first_seen_at);
        }

        return seen;
    }

    /**
     * Remembers when these messages were first seen. Queued like
     * every write, so a request that follows within one flush reads
     * the old rows and stamps the arrival time again: a difference
     * under FLUSH_INTERVAL_MS, which the note's minutes never show.
     * Each call may also queue the sweep of idle conversations.
     * @param {string} conversationKey
     * @param {string[]} hashes
     * @param {string} at - ISO time
     */
    function rememberFirstSeen(conversationKey, hashes, at) {
        for (const hash of hashes) {
            enqueue({ kind: "seen", values: [conversationKey, hash, at] });
        }

        const now = Date.now();

        if (now - seenPrunedAt < SEEN_PRUNE_INTERVAL_MS) {
            return;
        }

        seenPrunedAt = now;

        const cutoff = new Date(now - SEEN_RETENTION_MS).toISOString();

        enqueue({ kind: "prune", values: [cutoff] });
    }

    //  ---- Reloading the config ---------------------------------------

    /**
     * Turns prompt text on or off for rows written from now on. Rows
     * already queued keep what they were recorded with.
     * @param {boolean} enabled - the reloaded config's log_prompts
     */
    function setLogPrompts(enabled) {
        logPrompts = Boolean(enabled);
    }

    /**
     * Turns a proxied caller's login and address on or off for rows
     * written from now on. The proxy's kind is stored either way.
     * @param {boolean} enabled - the reloaded config's log_proxy_users
     */
    function setLogProxyUsers(enabled) {
        logProxyUsers = Boolean(enabled);
    }

    //  ---- Lifecycle --------------------------------------------------

    function close() {
        if (closed) {
            return;
        }

        flush();
        closed = true;
        db.close();
    }

    function stats() {
        return { written, dropped, pending: queue.length, migration };
    }

    //  Queued rows are in memory only. A shutdown that skipped this
    //  would lose up to FLUSH_INTERVAL_MS of history, including the
    //  completion of every in-flight request.
    for (const signal of ["SIGINT", "SIGTERM"]) {
        try {
            Deno.addSignalListener(signal, () => {
                close();
                Deno.exit(0);
            });
        } catch {
            //  Not every signal is available on every platform.
        }
    }

    globalThis.addEventListener("unload", close);

    //  The exemplar vector cache lives in this same file and shares
    //  this connection rather than opening a second one.
    return {
        hashPrompt,
        record,
        sent,
        complete,
        memory,
        saveModelSize,
        loadModelSizes,
        findFirstSeen,
        rememberFirstSeen,
        setLogPrompts,
        setLogProxyUsers,
        flush,
        close,
        stats,
        migration,
        tightened,
        db,
    };
}
