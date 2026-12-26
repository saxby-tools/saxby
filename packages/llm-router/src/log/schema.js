//  =====================================================================
//  Decision log schema
//  =====================================================================
//  The transparent archive. Every routing decision Saxby makes lands
//  here, with the reasoning attached — not just what was chosen, but
//  what was observed and why every other tier declined.
//
//  Three rules the shape enforces:
//
//    1. STRICT tables. SQLite's default type affinity would silently
//       coerce a bad write. For an archive whose whole value is being
//       trustworthy, a loud failure beats a quiet coercion.
//
//    2. Two-phase. A row is INSERTed when the routing decision is
//       made and UPDATEd when the response finishes. A row with a
//       NULL completed_at is a request that never finished — that is
//       real signal (the 195s abandoned background tasks), not a gap
//       to hide. One more UPDATE comes between the two, when the
//       request's body goes upstream: what Saxby added to it. Until
//       then the row says nothing was added, so a request that is
//       refused, or that stops while it waits, never says otherwise.
//
//    3. Store narrowly. Derived counts, booleans and JSON summaries.
//       Never an AST, never a full message array.
//
//  Timestamps are ISO8601 UTC TEXT rather than epoch integers. They
//  sort correctly, SQLite's date functions accept them, and — the
//  deciding factor — they are readable when you open the file with
//  `sqlite3` at 2am. A transparent archive you cannot read by eye is
//  not transparent.

/**
 * The schema version a fully migrated file carries in its meta table.
 * Equals the number of migrations.
 */
export const SCHEMA_VERSION = 10;

/**
 * The migrations, applied in order; the index plus one is the version
 * each upgrades TO. Never edit a shipped migration — append a new one.
 * @type {string[]}
 */
export const MIGRATIONS = [
    //  ---- v1 --------------------------------------------------------
    `
    CREATE TABLE decision_log (
        id                INTEGER PRIMARY KEY,
        log_id            TEXT    NOT NULL UNIQUE,

        --  Ties a row to the [req_7f3a] lines on stdout, so a live
        --  trace and the archive can be cross-referenced.
        request_id        TEXT    NOT NULL,

        --  ---- Timing ------------------------------------------------
        received_at       TEXT    NOT NULL,
        completed_at      TEXT,
        ttfb_ms           INTEGER,
        duration_ms       INTEGER,

        --  completed | aborted | upstream_error | router_error
        --  NULL means the row was never closed: saxbyd died mid
        --  request, which is itself worth being able to count.
        outcome           TEXT,

        --  ---- Who asked ------------------------------------------------
        client_id         TEXT NOT NULL,   -- friendly name after mapping
        client_signature  TEXT NOT NULL,   -- normalized token the map keys on
        user_agent        TEXT,            -- raw, so mappings can be backfilled

        --  ---- What was asked for ------------------------------------
        requested_model   TEXT    NOT NULL,

        --  0 | 1 | NULL. NULL means the client omitted the field,
        --  which is distinct from explicitly false.
        stream            INTEGER,

        --  ---- The decision ------------------------------------------
        --  TEXT, not INTEGER: "fallback" is a tier and is not a number.
        tier              TEXT    NOT NULL,
        route             TEXT    NOT NULL,
        selected_model    TEXT    NOT NULL,
        override_persona  TEXT,

        tags              TEXT    NOT NULL,   -- JSON array
        candidates        TEXT    NOT NULL,   -- JSON array
        scores            TEXT,               -- JSON array
        skipped           TEXT,               -- JSON array

        --  Why every declining tier declined. The single most useful
        --  column when a route looks wrong six months from now.
        abstentions       TEXT    NOT NULL,   -- JSON array

        exhausted         INTEGER NOT NULL,

        --  ---- Evidence ----------------------------------------------
        features          TEXT    NOT NULL,   -- JSON object
        histogram         TEXT,               -- JSON object
        est_tokens        INTEGER NOT NULL,
        chars             INTEGER NOT NULL,
        lines             INTEGER NOT NULL,
        code_ratio        REAL    NOT NULL,

        --  ---- Semantic (Milestone 5) --------------------------------
        --  NULL until Tier 3 lands. Present now because adding a
        --  column later is cheap but BACKFILLING one is impossible,
        --  and comparability across the boundary is the whole point.
        --
        --  embedding_model and embedding_dim are stamped on every row
        --  so an A/B between bge-m3 and an alternative is a GROUP BY
        --  rather than an archaeology project. Cosine scores are NOT
        --  comparable across models; outcome metrics are.
        confidence        REAL,
        embedding_model   TEXT,
        embedding_dim     INTEGER,

        --  ---- Usage -------------------------------------------------
        --  From the upstream's usage block when it provides one.
        prompt_tokens     INTEGER,
        completion_tokens INTEGER,

        --  ---- Prompt ------------------------------------------------
        --  The hash is always stored: it groups repeats and regenerates
        --  without retaining text. The text itself is config-gated
        --  (log_prompts), because someone else running Saxby may not
        --  want their whole working corpus on disk.
        prompt_sha256     TEXT    NOT NULL,
        prompt            TEXT
    ) STRICT;

    CREATE INDEX idx_decision_logid ON decision_log (log_id);
    CREATE INDEX idx_decision_received  ON decision_log (received_at);
    CREATE INDEX idx_decision_client    ON decision_log (client_id);
    CREATE INDEX idx_decision_model     ON decision_log (selected_model);
    CREATE INDEX idx_decision_tier      ON decision_log (tier);
    CREATE INDEX idx_decision_hash      ON decision_log (prompt_sha256);

    --  Discoverable from any SQL client, unlike PRAGMA user_version.
    --  The dashboard and any DuckDB query can read this directly.
    CREATE TABLE meta (
        key   TEXT PRIMARY KEY,
        value TEXT NOT NULL
    ) STRICT;
    `,
    //  ---- v2 --------------------------------------------------------
    //  Tier 3 exemplar vectors.
    //
    //  Keyed by embedding model, so switching semantic.active to a
    //  different profile and back does not throw away either set —
    //  an A/B between embedders becomes a config line rather than a
    //  re-embed. Dimensions differ between models (bge-m3 is 1024,
    //  nomic-embed-text is 768), which is exactly why one shared
    //  table without the model in the key would be unusable.
    //
    //  exemplar_hash detects edited text: change an exemplar and its
    //  hash changes, the old row stops matching, and the new text is
    //  embedded on next boot.
    //
    //  Vectors are stored NORMALISED as Float32 blobs, so every read
    //  is comparison-ready and cosine() is a plain dot product.
    `
    CREATE TABLE exemplar_vectors (
        embedding_model TEXT    NOT NULL,
        persona         TEXT    NOT NULL,
        exemplar        TEXT    NOT NULL,
        exemplar_hash   TEXT    NOT NULL,
        dim             INTEGER NOT NULL,
        vector          BLOB    NOT NULL,
        created_at      TEXT    NOT NULL,

        PRIMARY KEY (embedding_model, persona, exemplar_hash)
    ) STRICT;

    CREATE INDEX idx_exemplar_model ON exemplar_vectors (embedding_model);
    `,
    //  ---- v3 --------------------------------------------------------
    //  A silently injected prompt shapes the response, so the archive
    //  has to show it. Without this column a future reader cannot
    //  tell whether a row predates a prefix, postdates it, or was
    //  shaped by one since removed.
    `
    ALTER TABLE decision_log ADD COLUMN system_prefix TEXT;
    `,
    //  ---- v4 --------------------------------------------------------
    //  The memory broker (docs/memory-broker.md). Every decision about
    //  GPU memory lands here with the budget it was judged by, so the
    //  margin can be tuned against evidence rather than a feeling.
    //
    //  One phase, unlike decision_log: each row is one event in a
    //  reservation's life, joined by reservation_id. Load rows carry
    //  request_id, which ties them to the decision_log row of the chat
    //  request that was gated.
    //
    //  Budget terms are whole bytes. used_bytes is what the probe
    //  observed (wired pages on macOS); it is never part of the budget
    //  and is stored as the evidence a margin gets tuned against.
    //
    //  label is the command's name only. Its arguments are never
    //  stored: they can hold paths and secrets.
    //
    //  model_sizes is a cache, like exemplar_vectors: the largest size
    //  the backend has reported for each model loaded whole, so a
    //  pinned model keeps counting at full size after it unloads and
    //  after a restart.
    `
    CREATE TABLE memory_events (
        id              INTEGER PRIMARY KEY,
        at              TEXT    NOT NULL,

        --  job | load
        subject         TEXT    NOT NULL,

        --  wait | admit | refuse | abandon | reregister | release | reap
        event           TEXT    NOT NULL,
        reason          TEXT    NOT NULL,

        reservation_id  TEXT,
        request_id      TEXT,
        model           TEXT,
        label           TEXT,
        pid             INTEGER,
        child_pid       INTEGER,

        --  Asked for (jobs) or needed (loads). NULL when unknown.
        bytes           INTEGER,
        wait_ms         INTEGER,

        --  ---- The budget it was judged by ---------------------------
        --  NULL on release and reap rows, which judge nothing, and
        --  free_bytes is NULL whenever a term was unknown.
        ceiling_bytes   INTEGER,
        margin_bytes    INTEGER,
        pinned_bytes    INTEGER,
        loaded_bytes    INTEGER,
        reserved_bytes  INTEGER,
        free_bytes      INTEGER,
        used_bytes      INTEGER,

        --  JSON: each pinned model's size and source, the other loaded
        --  models, the ceiling's source and every unknown.
        budget          TEXT
    ) STRICT;

    CREATE INDEX idx_memory_at          ON memory_events (at);
    CREATE INDEX idx_memory_reservation ON memory_events (reservation_id);
    CREATE INDEX idx_memory_request     ON memory_events (request_id);

    CREATE TABLE model_sizes (
        model        TEXT    PRIMARY KEY,
        bytes        INTEGER NOT NULL,
        measured_at  TEXT    NOT NULL
    ) STRICT;
    `,
    //  ---- v5 --------------------------------------------------------
    //  The prompt hash is keyed. Plain SHA-256 let anyone with the
    //  file hash a guess and confirm a short prompt, and one table of
    //  common prompts matched every install. The key is per instance
    //  (prompt-hash.key, beside the config), so it is a salt with a
    //  better name: it protects a log shared on its own, not a stolen
    //  folder, which holds both.
    //
    //  Old rows keep their plain hashes and say so. Rows from before
    //  and after cannot be grouped together, and the scheme column is
    //  how a reader tells them apart. Renamed because a column called
    //  sha256 that holds an HMAC lies to the 2am reader.
    `
    ALTER TABLE decision_log RENAME COLUMN prompt_sha256 TO prompt_hash;
    ALTER TABLE decision_log ADD COLUMN prompt_hash_scheme TEXT NOT NULL
        DEFAULT 'sha256';
    `,
    //  ---- v6 --------------------------------------------------------
    //  Request fields Saxby added from `client_defaults`, as a JSON
    //  object. An added field shapes the response the way an injected
    //  prompt does, so the row has to show it: reasoning turned off is
    //  the difference between a 13 second answer and a half second
    //  one. NULL means Saxby added nothing. A value the client sent
    //  itself is not recorded here.
    `
    ALTER TABLE decision_log ADD COLUMN client_defaults TEXT;
    `,
    //  ---- v7 --------------------------------------------------------
    //  The time note (docs/configuration.md, "Message prefix").
    //
    //  message_seen is the one thing Saxby remembers between requests:
    //  when each user message of a conversation was first carried by
    //  one, so an earlier message's note says when it was said, not
    //  when it was last sent. Hashes only, under the prompt hash's
    //  keyed scheme, and the conversation key is the first user
    //  message's hash: no text, so a shared log says nothing about
    //  what was said. Rows go with their conversation: one idle for
    //  ninety days is dropped whole (db.js).
    //
    //  A message's hash covers its text and its images, clips and any
    //  other part (prefix/apply.js), and still one hash a message: no
    //  column was needed. A build through v0.9.10 hashed the text
    //  alone, so its rows for a message with media hold the hash of
    //  that message's text. Nothing marks them. They no longer match
    //  the message they were written for, and they go with their
    //  conversation, as every row does. Rows for a message that is
    //  text alone are the same from every build.
    //
    //  The two columns say what the model was told: whether the notes
    //  were on, 0 or 1, and the gap in hours the latest note named,
    //  NULL when it named none. Never the note's text, which is
    //  user-adjacent: it says when someone was at the keyboard.
    `
    CREATE TABLE message_seen (
        conversation_key TEXT NOT NULL,
        message_hash     TEXT NOT NULL,
        first_seen_at    TEXT NOT NULL,

        PRIMARY KEY (conversation_key, message_hash)
    ) STRICT;

    ALTER TABLE decision_log ADD COLUMN message_prefix INTEGER;
    ALTER TABLE decision_log ADD COLUMN message_prefix_gap_hours REAL;
    `,
    //  ---- v8 --------------------------------------------------------
    //  Who called through a trusted proxy (docs/configuration.md,
    //  "Trusted proxies"). client_id stays the app, from its
    //  User-Agent, so the client-mix view keeps counting apps.
    //
    //  proxy_kind is a fact about the path, the configured proxy's
    //  kind, on every row that came through one; NULL on every other.
    //  proxy_user is the login Serve attached, NULL for a tagged
    //  device, and proxy_addr the one tailnet address it wrote. Those
    //  two name a person or a device, so they are stored only with
    //  log_proxy_users on (db.js), the way prompt text is. The display
    //  name Serve sends beside the login is never stored. All three
    //  come from the guard's own judgement, never from a header on a
    //  direct request, which any local program could have sent.
    `
    ALTER TABLE decision_log ADD COLUMN proxy_kind TEXT;
    ALTER TABLE decision_log ADD COLUMN proxy_user TEXT;
    ALTER TABLE decision_log ADD COLUMN proxy_addr TEXT;
    `,
    //  ---- v9 --------------------------------------------------------
    //  Audio first (pipeline/audio-first.js). Saxby moves a message's
    //  audio parts ahead of its other parts, because a model may use
    //  a clip only when it comes before the text. A reordered message
    //  is a request the client did not write, so the row has to show
    //  it, as it shows an injected prompt.
    //
    //  audio_moved is how many of the request's messages were
    //  reordered: a count, nothing from a message. 0 means none was.
    //  NULL is a row from before this column, when nothing was moved
    //  and a clip behind its text went upstream that way.
    //
    //  The count describes a body that went upstream. The insert
    //  writes 0, and the count is set when the body is sent (db.js,
    //  sent), so the row of a request refused by routing or by the
    //  memory gate reads 0. A build from before that change wrote the
    //  count into the insert, after a move that ran ahead of both, so
    //  its refused rows can hold one. Nor does the count cover only
    //  what the client put out of order. With the time note on, a
    //  message that is audio alone counts, because its note is a
    //  text part and the clip is moved ahead of it.
    `
    ALTER TABLE decision_log ADD COLUMN audio_moved INTEGER;
    `,
    //  ---- v10 -------------------------------------------------------
    //  Which release wrote the row. A fix changes what the rows after
    //  it mean, and with no column for it the boundary of the token
    //  estimate fix (#46) had to be worked out from a side effect: the
    //  first row with a value in a column that a migration in the
    //  same release had added.
    //
    //  saxby_version is the version of the build that wrote the row,
    //  "0.9.10" with no "v": the one `saxbyd --version` prints and
    //  /saxby/v1/status reports. The writer stamps it (db.js), never a
    //  route, so no row a build writes can go without it. NULL is a
    //  row written by a build older than this column: before the
    //  migration, or after it by an older build run on the same file,
    //  which writes its rows and leaves the column empty.
    //
    //  It tells releases apart, not builds. A build made from a
    //  checkout between two releases carries the earlier one's number,
    //  so "0.9.10" here is such a build and never the 0.9.10 release,
    //  which has no stamp.
    //
    //  memory_events gets the column for the same reason: a change to
    //  how the budget is worked out changes what its rows mean.
    //
    //  The same release widened request_id (observability/trace.js).
    //  A row with no version holds an id of `req_` and 4 characters,
    //  which repeats across a log, so a join on request_id that
    //  reaches those rows needs a time window too.
    `
    ALTER TABLE decision_log ADD COLUMN saxby_version TEXT;
    ALTER TABLE memory_events ADD COLUMN saxby_version TEXT;
    `,
];

//  ---------------------------------------------------------------------
//  Convenience views
//  ---------------------------------------------------------------------
/**
 * The convenience views, rebuilt on every open (CREATE OR REPLACE is
 * not available in SQLite, so they are dropped first). Views are not
 * data, so recreating them is free and keeps them in sync with the
 * code.
 */
export const VIEWS = `
    DROP VIEW IF EXISTS v_routing_funnel;
    CREATE VIEW v_routing_funnel AS
    SELECT
        tier,
        COUNT(*)                                        AS requests,
        ROUND(100.0 * COUNT(*) / (SELECT COUNT(*) FROM decision_log), 1)
                                                        AS pct,
        ROUND(AVG(ttfb_ms))                             AS avg_ttfb_ms
    FROM decision_log
    GROUP BY tier
    ORDER BY requests DESC;

    --  requests counts every row, bypass and raw included: they are
    --  traffic. avg_est_tokens averages only the rows that were
    --  estimated. A bypass or raw row is never estimated, so its
    --  est_tokens is 0, and averaging those in read a client's prompts
    --  as smaller the more of its requests named a model. NULL means
    --  none of the client's rows was estimated, which is not 0.
    --
    --  A body Saxby could not read is the third kind of row that was
    --  never estimated (routes/v1/chat.js). Its tier is 'refused',
    --  like a refusal that was estimated, so it is told apart by its
    --  route, which starts 'invalid:'.
    DROP VIEW IF EXISTS v_client_mix;
    CREATE VIEW v_client_mix AS
    SELECT
        client_id,
        client_signature,
        COUNT(*)                AS requests,
        ROUND(AVG(
            CASE
                WHEN tier IN ('bypass', 'raw') THEN NULL
                WHEN route LIKE 'invalid:%'   THEN NULL
                ELSE est_tokens
            END
        ))                      AS avg_est_tokens,
        SUM(CASE WHEN tier = 'fallback' THEN 1 ELSE 0 END) AS fell_back
    FROM decision_log
    GROUP BY client_id, client_signature
    ORDER BY requests DESC;

    --  Saxby's estimate against the backend's own count: est_tokens
    --  divided by prompt_tokens, by month, client and prompt size. A
    --  ratio under 1 is the unsafe side, since the context-fit check
    --  trusted a number smaller than the prompt (#46). under counts
    --  those rows, and worst_gap is the most tokens one request fell
    --  short by, negative when every row ran over.
    --
    --  Two kinds of row are left out. bypass and raw rows are never
    --  estimated, so est_tokens is 0 there. A row with no count from
    --  the backend, or a count of 0, has nothing to divide by.
    --
    --  By month, in UTC, because an average over every row would hide
    --  a fix or a regression behind the rows from before it. The view
    --  was built when no column said which version wrote a row. Now
    --  saxby_version does, but rows older than it have none, and a
    --  month also shows a client that changed what it sends. For a
    --  release's own boundary, group decision_log by saxby_version.
    DROP VIEW IF EXISTS v_token_estimate;
    CREATE VIEW v_token_estimate AS
    SELECT
        substr(received_at, 1, 7)                       AS month,
        client_id,
        client_signature,
        CASE
            WHEN prompt_tokens < 1000  THEN '<1k'
            WHEN prompt_tokens < 10000 THEN '1k-10k'
            WHEN prompt_tokens < 50000 THEN '10k-50k'
            ELSE '50k+'
        END                                             AS prompt_size,
        COUNT(*)                                        AS requests,
        ROUND(AVG(1.0 * est_tokens / prompt_tokens), 2) AS avg_ratio,
        ROUND(MIN(1.0 * est_tokens / prompt_tokens), 2) AS min_ratio,
        ROUND(MAX(1.0 * est_tokens / prompt_tokens), 2) AS max_ratio,
        SUM(CASE WHEN est_tokens < prompt_tokens THEN 1 ELSE 0 END)
                                                        AS under,
        MAX(prompt_tokens - est_tokens)                 AS worst_gap
    FROM decision_log
    WHERE tier NOT IN ('bypass', 'raw')
      AND prompt_tokens > 0
    GROUP BY month, client_id, client_signature, prompt_size
    ORDER BY month DESC, client_id, client_signature, MIN(prompt_tokens);

    --  Tags that fired but found no home. If this view has rows, the
    --  catalog is under-tagged and Tier 2 is quietly degraded.
    DROP VIEW IF EXISTS v_unclaimed_tags;
    CREATE VIEW v_unclaimed_tags AS
    SELECT
        tags,
        COUNT(*)      AS requests,
        MAX(received_at) AS last_seen
    FROM decision_log
    WHERE tier = 'fallback'
      AND tags != '[]'
    GROUP BY tags
    ORDER BY requests DESC;

    DROP VIEW IF EXISTS v_incomplete;
    CREATE VIEW v_incomplete AS
    SELECT
        request_id, received_at, client_id, selected_model,
        est_tokens, outcome
    FROM decision_log
    WHERE completed_at IS NULL
       OR outcome != 'completed'
    ORDER BY received_at DESC;

    --  Which embedding profiles have cached vectors, and how many.
    --  Rows for more than one model mean an A/B is in flight.
    DROP VIEW IF EXISTS v_exemplar_cache;
    CREATE VIEW v_exemplar_cache AS
    SELECT
        embedding_model,
        dim,
        COUNT(*)                  AS vectors,
        COUNT(DISTINCT persona)   AS personas,
        MIN(created_at)           AS first_cached,
        MAX(created_at)           AS last_cached
    FROM exemplar_vectors
    GROUP BY embedding_model, dim;

    --  The memory broker's events in GiB, newest first, readable by
    --  eye. used_gib is observed wired memory, not a budget term.
    DROP VIEW IF EXISTS v_memory_events;
    CREATE VIEW v_memory_events AS
    SELECT
        at,
        subject,
        event,
        COALESCE(label, model)                  AS what,
        ROUND(bytes / 1073741824.0, 1)          AS gib,
        ROUND(free_bytes / 1073741824.0, 1)     AS free_gib,
        ROUND(used_bytes / 1073741824.0, 1)     AS used_gib,
        wait_ms,
        reason,
        reservation_id,
        request_id
    FROM memory_events
    ORDER BY id DESC;
`;
