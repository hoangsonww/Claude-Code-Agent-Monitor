/**
 * @file Database setup and access layer using SQLite for sessions, agents,
 * events, token usage, and Claude, Cursor, and Codex model pricing. Handles schema/migrations and
 * exposes prepared statements, including card-ready task/prompt previews.
 * @author Son Nguyen <hoangson091104@gmail.com>
 */

let Database;
try {
  Database = require("better-sqlite3");
  // `require` only loads better-sqlite3's JS; its native addon is resolved
  // lazily on the first `new Database(...)`. Probe it here (a throwaway
  // in-memory handle) so a missing or ABI-mismatched binary — e.g. installed
  // for a different Node version — falls back to node:sqlite now, instead of
  // crashing later at the real `new Database(DB_PATH)` outside any try/catch.
  new Database(":memory:").close();
} catch {
  try {
    Database = require("./compat-sqlite");
  } catch {
    console.error(
      "\n" +
        "╔══════════════════════════════════════════════════════════════╗\n" +
        "║  SQLite backend not available                                ║\n" +
        "║                                                              ║\n" +
        "║  better-sqlite3 could not be loaded (native module) and      ║\n" +
        "║  node:sqlite is not available (requires Node.js >= 22).      ║\n" +
        "║                                                              ║\n" +
        "║  Fix options (pick one):                                     ║\n" +
        "║    1. Upgrade to Node.js 22+ (recommended)                   ║\n" +
        "║    2. Install Python 3 + C++ build tools, then               ║\n" +
        "║       run: npm rebuild better-sqlite3                        ║\n" +
        "╚══════════════════════════════════════════════════════════════╝\n"
    );
    process.exit(1);
  }
}
const path = require("path");
const fs = require("fs");
const { getDataDir } = require("./lib/claude-home");

/**
 * Seed `targetPath` from the richest pre-existing database when none exists
 * there yet. Best-effort and strictly non-destructive: it never overwrites the
 * target and never modifies or deletes the sources, so existing web users keep
 * an untouched backup at the old path.
 *
 * Earlier builds kept the DB per-host — the repo-local `data/` dir for
 * `npm start`/`dev`, and the desktop app's per-user `userData/data` (handed in
 * via DASHBOARD_LEGACY_DB_PATH). When both exist we copy the larger one (more
 * rows ≈ larger file) so the fuller history wins.
 */
function migrateLegacyDatabase(targetPath) {
  try {
    // Respect explicit overrides: if the operator pinned the path, they own it.
    if (process.env.DASHBOARD_DB_PATH || process.env.DASHBOARD_DATA_DIR) return;
    if (fs.existsSync(targetPath)) return; // already migrated, or in active use

    const candidates = [
      process.env.DASHBOARD_LEGACY_DB_PATH, // desktop app's old per-user DB
      path.join(__dirname, "..", "data", "dashboard.db"), // repo-local `npm start` DB
    ].filter((p) => p && fs.existsSync(p));
    if (candidates.length === 0) return;

    const source = candidates
      .map((p) => ({ p, size: fs.statSync(p).size }))
      .sort((a, b) => b.size - a.size)[0].p;

    fs.mkdirSync(path.dirname(targetPath), { recursive: true });

    // `VACUUM INTO` produces a consistent, fully-checkpointed single-file copy —
    // safe even when another process still holds the source open in WAL mode,
    // and it never touches the source. A raw file copy of a live WAL database,
    // by contrast, can capture an inconsistent .db/-wal/-shm trio and yield a
    // "database disk image is malformed" file, so we deliberately do NOT fall
    // back to one. `VACUUM INTO` ships in every SQLite the project uses (3.27+:
    // better-sqlite3 and node:sqlite both support it).
    const src = new Database(source);
    try {
      src.exec(`VACUUM INTO '${targetPath.replace(/'/g, "''")}'`);
    } finally {
      src.close();
    }

    // Carry over the one-time legacy-import marker so the (idempotent) backfill
    // doesn't needlessly re-run against the migrated copy.
    const srcMarker = path.join(path.dirname(source), ".legacy-import.done");
    const dstMarker = path.join(path.dirname(targetPath), ".legacy-import.done");
    if (fs.existsSync(srcMarker) && !fs.existsSync(dstMarker)) {
      try {
        fs.copyFileSync(srcMarker, dstMarker);
      } catch {
        /* non-fatal */
      }
    }

    console.log(`[db] migrated existing database → ${targetPath} (from ${source})`);
  } catch (err) {
    // Migration is an optimization, never a hard requirement. On any failure,
    // remove a possibly-partial target so the next start retries (or falls back
    // to a fresh empty DB) instead of opening a half-written, corrupt file. The
    // source is never modified, so nothing is lost.
    for (const suffix of ["", "-wal", "-shm"]) {
      try {
        fs.rmSync(targetPath + suffix, { force: true });
      } catch {
        /* best effort */
      }
    }
    console.warn("[db] legacy database migration skipped:", err?.message || err);
  }
}

// Resolution order: explicit DASHBOARD_DB_PATH wins; otherwise the file lives in
// the shared data dir — DASHBOARD_DATA_DIR if set, else the existing local
// ~/.claude/agent-dashboard or, for relocated Claude config, machine-local app
// data (see getDataDir). Resolving every launch path to the same file lets the
// web app and native apps share one database on a machine.
const DB_PATH = process.env.DASHBOARD_DB_PATH || path.join(getDataDir(), "dashboard.db");
const DB_DIR = path.dirname(DB_PATH);

fs.mkdirSync(DB_DIR, { recursive: true });

// One-time, non-destructive migration into the shared location. Earlier builds
// kept the database per-host: the repo-local `data/` dir for `npm start`/`dev`,
// and the desktop app's per-user `userData/data` (handed to us via
// DASHBOARD_LEGACY_DB_PATH). If the canonical DB doesn't exist yet, seed it from
// the richest legacy copy found so existing users keep all their history. The
// source files are never modified or deleted, and an existing canonical DB is
// never overwritten — so this is safe to run on every startup.
migrateLegacyDatabase(DB_PATH);

const db = new Database(DB_PATH);

db.pragma("journal_mode = WAL");
db.pragma("foreign_keys = ON");
db.pragma("busy_timeout = 5000");

// Migrate: idx_events_session_type_uuid's WHERE predicate was narrowed to
// event_type IN ('RemoteToolEvent', 'RemoteTurn') (PR #329 review feedback).
// The CREATE INDEX IF NOT EXISTS below is a no-op against an OLDER copy of
// this index from before that narrowing -- an install that already has the
// broad version would silently keep paying its full per-installation cost
// forever, never picking up the fix. Drop it first if its stored definition
// doesn't already match, so the CREATE below actually rebuilds it narrowed.
try {
  const existingIndex = db
    .prepare(
      "SELECT sql FROM sqlite_master WHERE type='index' AND name='idx_events_session_type_uuid'"
    )
    .get();
  if (
    existingIndex &&
    !existingIndex.sql.includes("event_type IN ('RemoteToolEvent', 'RemoteTurn')")
  ) {
    db.exec("DROP INDEX idx_events_session_type_uuid");
  }
} catch {
  // Best-effort -- the CREATE INDEX IF NOT EXISTS below still runs and is
  // safe against a brand-new (or already-correct) database either way.
}

db.exec(`
  CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY,
    name TEXT,
    status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','completed','error','abandoned')),
    cwd TEXT,
    model TEXT,
    started_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    ended_at TEXT,
    metadata TEXT,
    -- Two most recent distinct human prompts, newline-separated. This is a
    -- deliberately small card-only cache derived from the local transcript;
    -- it keeps list views informative without storing whole conversations.
    card_prompt_preview TEXT
  );

  CREATE TABLE IF NOT EXISTS agents (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    name TEXT NOT NULL,
    type TEXT NOT NULL DEFAULT 'main' CHECK(type IN ('main','subagent')),
    subagent_type TEXT,
    status TEXT NOT NULL DEFAULT 'waiting' CHECK(status IN ('working','waiting','completed','error')),
    task TEXT,
    current_tool TEXT,
    started_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    ended_at TEXT,
    parent_agent_id TEXT,
    metadata TEXT,
    FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE,
    FOREIGN KEY (parent_agent_id) REFERENCES agents(id) ON DELETE SET NULL
  );

  CREATE TABLE IF NOT EXISTS events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL,
    agent_id TEXT,
    event_type TEXT NOT NULL,
    tool_name TEXT,
    summary TEXT,
    data TEXT,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE,
    FOREIGN KEY (agent_id) REFERENCES agents(id) ON DELETE SET NULL
  );

  CREATE TABLE IF NOT EXISTS token_usage (
    session_id TEXT NOT NULL,
    model TEXT NOT NULL DEFAULT 'unknown',
    -- Pricing dimensions: tokens are bucketed by these because each changes the
    -- per-token RATE (fast mode, US data residency, Batch API). Defaults match
    -- the standard/global/standard rate so historical rows price unchanged.
    speed TEXT NOT NULL DEFAULT 'standard',
    inference_geo TEXT NOT NULL DEFAULT 'global',
    service_tier TEXT NOT NULL DEFAULT 'standard',
    -- short/long is meaningful for GPT pricing (the per-request 272K
    -- boundary). Claude rows retain the harmless default short value.
    context_size TEXT NOT NULL DEFAULT 'short' CHECK(context_size IN ('short','long')),
    input_tokens INTEGER NOT NULL DEFAULT 0,
    output_tokens INTEGER NOT NULL DEFAULT 0,
    cache_read_tokens INTEGER NOT NULL DEFAULT 0,
    cache_write_tokens INTEGER NOT NULL DEFAULT 0,
    -- Subset of cache_write_tokens stored at the 1h tier; 5m = total - 1h.
    cache_write_1h_tokens INTEGER NOT NULL DEFAULT 0,
    -- Server-tool request counts (billed separately from tokens).
    web_search_requests INTEGER NOT NULL DEFAULT 0,
    web_fetch_requests INTEGER NOT NULL DEFAULT 0,
    code_execution_requests INTEGER NOT NULL DEFAULT 0,
    -- Compaction baselines preserve pre-rewrite totals (effective = current + baseline).
    baseline_input INTEGER NOT NULL DEFAULT 0,
    baseline_output INTEGER NOT NULL DEFAULT 0,
    baseline_cache_read INTEGER NOT NULL DEFAULT 0,
    baseline_cache_write INTEGER NOT NULL DEFAULT 0,
    baseline_cache_write_1h INTEGER NOT NULL DEFAULT 0,
    baseline_web_search INTEGER NOT NULL DEFAULT 0,
    baseline_web_fetch INTEGER NOT NULL DEFAULT 0,
    baseline_code_execution INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (session_id, model, speed, inference_geo, service_tier, context_size),
    FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS model_pricing (
    model_pattern TEXT PRIMARY KEY,
    display_name TEXT NOT NULL,
    input_per_mtok REAL NOT NULL DEFAULT 0,
    output_per_mtok REAL NOT NULL DEFAULT 0,
    cache_read_per_mtok REAL NOT NULL DEFAULT 0,
    cache_write_per_mtok REAL NOT NULL DEFAULT 0,
    cache_write_1h_per_mtok REAL NOT NULL DEFAULT 0,
    -- Fast mode (research preview) premium input/output rates; 0 = no fast pricing.
    -- Cache rates in fast mode are derived from fast_input via the standard
    -- caching multipliers (see server/lib/pricing-constants.js).
    fast_input_per_mtok REAL NOT NULL DEFAULT 0,
    fast_output_per_mtok REAL NOT NULL DEFAULT 0,
    -- Time-limited introductory rates. When intro_until is set, usage on/before
    -- that date (YYYY-MM-DD) is priced at the intro_* rates and usage after it at
    -- the standard rates — so promo pricing (e.g. Claude Sonnet 5's launch
    -- discount through 2026-08-31) stays correct for historical and future usage
    -- at all times. 0 / NULL means "no intro rate" → standard rates always apply.
    intro_input_per_mtok REAL NOT NULL DEFAULT 0,
    intro_output_per_mtok REAL NOT NULL DEFAULT 0,
    intro_cache_read_per_mtok REAL NOT NULL DEFAULT 0,
    intro_cache_write_per_mtok REAL NOT NULL DEFAULT 0,
    intro_cache_write_1h_per_mtok REAL NOT NULL DEFAULT 0,
    intro_until TEXT,
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  );

  -- OpenAI / Codex price rules intentionally live apart from Anthropic rules:
  -- GPT has request-size bands and explicit Fast cache rates, neither of which
  -- maps faithfully onto model_pricing's Claude-specific cache tiers.
  CREATE TABLE IF NOT EXISTS gpt_model_pricing (
    model_pattern TEXT PRIMARY KEY,
    display_name TEXT NOT NULL,
    short_input_per_mtok REAL NOT NULL DEFAULT 0,
    short_cached_input_per_mtok REAL NOT NULL DEFAULT 0,
    short_cache_write_per_mtok REAL NOT NULL DEFAULT 0,
    short_output_per_mtok REAL NOT NULL DEFAULT 0,
    long_input_per_mtok REAL NOT NULL DEFAULT 0,
    long_cached_input_per_mtok REAL NOT NULL DEFAULT 0,
    long_cache_write_per_mtok REAL NOT NULL DEFAULT 0,
    long_output_per_mtok REAL NOT NULL DEFAULT 0,
    fast_input_per_mtok REAL NOT NULL DEFAULT 0,
    fast_cached_input_per_mtok REAL NOT NULL DEFAULT 0,
    fast_cache_write_per_mtok REAL NOT NULL DEFAULT 0,
    fast_output_per_mtok REAL NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  );

  -- Cursor publishes its own four-column rate card. Keep it separate from
  -- Claude and Codex because Cursor-native and routed third-party models can
  -- have Cursor-specific prices (including distinct Fast model identifiers).
  CREATE TABLE IF NOT EXISTS cursor_model_pricing (
    model_pattern TEXT PRIMARY KEY,
    display_name TEXT NOT NULL,
    input_per_mtok REAL NOT NULL DEFAULT 0,
    cache_write_per_mtok REAL NOT NULL DEFAULT 0,
    cache_read_per_mtok REAL NOT NULL DEFAULT 0,
    output_per_mtok REAL NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  );

  -- Cursor can emit one generation under a provisional shell id and finish it
  -- under the canonical resumed conversation id. These tables make that join
  -- durable, keep old links resolvable, and deduplicate repeated completion
  -- hooks without discarding distinct aborted/error transitions.
  CREATE TABLE IF NOT EXISTS cursor_session_aliases (
    alias_session_id TEXT PRIMARY KEY,
    canonical_session_id TEXT NOT NULL,
    generation_id TEXT,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    FOREIGN KEY (canonical_session_id) REFERENCES sessions(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS cursor_generations (
    generation_id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    has_transcript INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS cursor_hook_receipts (
    receipt_key TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    hook_type TEXT NOT NULL,
    generation_id TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
  );

  -- One authoritative usage snapshot per Cursor generation. The globally
  -- unique generation id prevents a resumed shell and its canonical session
  -- from charging the same model turn twice.
  CREATE TABLE IF NOT EXISTS cursor_turn_usage (
    generation_id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    model TEXT NOT NULL,
    speed TEXT NOT NULL DEFAULT 'standard',
    input_tokens INTEGER NOT NULL DEFAULT 0,
    output_tokens INTEGER NOT NULL DEFAULT 0,
    cache_read_tokens INTEGER NOT NULL DEFAULT 0,
    cache_write_tokens INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS cursor_repair_state (
    repair_key TEXT PRIMARY KEY,
    completed_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  );

  CREATE TABLE IF NOT EXISTS cursor_repair_progress (
    repair_key TEXT PRIMARY KEY,
    phase TEXT NOT NULL,
    last_event_id INTEGER NOT NULL DEFAULT 0,
    merged_count INTEGER NOT NULL DEFAULT 0,
    removed_count INTEGER NOT NULL DEFAULT 0,
    usage_count INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  );

  CREATE INDEX IF NOT EXISTS idx_cursor_alias_canonical
    ON cursor_session_aliases(canonical_session_id);
  CREATE INDEX IF NOT EXISTS idx_cursor_generation_session ON cursor_generations(session_id);
  CREATE INDEX IF NOT EXISTS idx_cursor_turn_session ON cursor_turn_usage(session_id);

  -- Durable cursor state for append-only Codex rollout JSONL files. Keeping the
  -- last cumulative counters makes duplicate hook/watcher notifications free.
  CREATE TABLE IF NOT EXISTS codex_ingest_state (
    transcript_path TEXT PRIMARY KEY,
    session_id TEXT,
    byte_offset INTEGER NOT NULL DEFAULT 0,
    remainder TEXT NOT NULL DEFAULT '',
    input_tokens INTEGER NOT NULL DEFAULT 0,
    cached_input_tokens INTEGER NOT NULL DEFAULT 0,
    cache_write_input_tokens INTEGER NOT NULL DEFAULT 0,
    output_tokens INTEGER NOT NULL DEFAULT 0,
    reasoning_output_tokens INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  );

  -- A separate cursor records high-fidelity Codex response-item tool calls.
  -- The lifecycle/token cursor above intentionally only needs event_msg records;
  -- keeping analytics here lets existing dashboards backfill tool history once
  -- without replaying token counters or lifecycle changes.
  CREATE TABLE IF NOT EXISTS codex_tool_ingest_state (
    transcript_path TEXT PRIMARY KEY,
    session_id TEXT,
    byte_offset INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  );

  CREATE TABLE IF NOT EXISTS push_subscriptions (
    endpoint TEXT PRIMARY KEY,
    p256dh TEXT NOT NULL,
    auth TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  );

  -- Persistent record of every Claude Code or Codex run spawned via the
  -- dashboard's /api/run endpoint. Survives the in-memory handle reap so the
  -- Run Agent page can list completed / errored / killed runs and offer Resume
  -- long after the spawner has forgotten about them.
  CREATE TABLE IF NOT EXISTS dashboard_runs (
    id TEXT PRIMARY KEY,
    session_id TEXT,
    provider TEXT NOT NULL DEFAULT 'claude',
    mode TEXT NOT NULL,
    cwd TEXT NOT NULL,
    model TEXT,
    permission_mode TEXT,
    sandbox TEXT,
    effort TEXT,
    resume_session_id TEXT,
    prompt_preview TEXT,
    status TEXT NOT NULL,
    exit_code INTEGER,
    started_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    ended_at TEXT
  );

  CREATE INDEX IF NOT EXISTS idx_agents_session ON agents(session_id);
  CREATE INDEX IF NOT EXISTS idx_agents_status ON agents(status);
  CREATE INDEX IF NOT EXISTS idx_events_session ON events(session_id);
  CREATE INDEX IF NOT EXISTS idx_events_type ON events(event_type);
  CREATE INDEX IF NOT EXISTS idx_events_created ON events(created_at DESC);
  CREATE INDEX IF NOT EXISTS idx_sessions_status ON sessions(status);
  CREATE INDEX IF NOT EXISTS idx_sessions_started ON sessions(started_at DESC);

  -- Composite indexes for frequent query patterns (columns that exist at table creation time)
  CREATE INDEX IF NOT EXISTS idx_events_session_type ON events(session_id, event_type);
  -- Batch ingest (routes/hooks.js POST /api/hooks/ingest-batch) dedups incoming
  -- RemoteToolEvent/RemoteTurn items against events by
  -- (session_id, event_type, json_extract(data,'$.uuid')). Without this index
  -- that's a per-session scan re-evaluating json_extract() on every row for
  -- every batch item.
  --
  -- PARTIAL, same reason and same guard as the transcript_path backfill above
  -- ("json_valid guard"): CREATE INDEX evaluates the indexed expression against
  -- every existing row up front, and this table has older rows whose data is
  -- not valid JSON (legacy data predating the JSON-events convention).
  -- json_extract() throws "malformed JSON" on those, which would abort startup
  -- on any installation carrying such rows. The WHERE json_valid(data) = 1
  -- clause limits both index-build-time and future write-time evaluation of
  -- json_extract() to rows that are actually JSON.
  --
  -- ALSO restricted to event_type IN ('RemoteToolEvent', 'RemoteTurn')
  -- (maintainer feedback on PR #329): this index exists only to serve the
  -- ingest-batch dedup query, which only ever looks up those two event types.
  -- Without this predicate the index is built and maintained for EVERY
  -- installation's entire events table regardless of whether remote push is
  -- even configured -- measured at ~28MB per 500k events, ~224MB on a 4M-row
  -- database. Narrowing the predicate makes it essentially free for anyone
  -- who never uses the feature.
  --
  -- Non-obvious for whoever writes the dedup query: SQLite only uses a partial
  -- index for a query whose own WHERE clause provably implies the index's WHERE
  -- clause -- so the dedup query must repeat BOTH json_valid(data) = 1 and the
  -- event_type IN (...) list literally, not just semantically (a bare
  -- event_type = ? parameter is NOT provably within the IN-list to the query
  -- planner, so it falls back to a full events scan instead of using this
  -- index -- verified against EXPLAIN QUERY PLAN, not assumed). Separately
  -- (and regardless of the index), that same json_extract(data, '$.uuid')
  -- throws at *query* time too on a non-JSON row, not only at index-build
  -- time -- so the json_valid guard is required for correctness on any query
  -- touching events.data, index or no index.
  CREATE INDEX IF NOT EXISTS idx_events_session_type_uuid
  ON events(session_id, event_type, json_extract(data, '$.uuid'))
  WHERE json_valid(data) = 1
    AND event_type IN ('RemoteToolEvent', 'RemoteTurn');
  -- Subagent JSONL import reads each subagent's recorded tool events once with
  -- "WHERE agent_id = ? AND event_type IN ('PreToolUse', 'PostToolUse')".
  -- Without an agent_id index that is a full events-table scan per subagent;
  -- on a large DB a single re-import (e.g. the startup sync sweep re-touching a
  -- session with many subagents) becomes tens of seconds and blocks the event
  -- loop. This composite narrows the read to the agent's own tool events.
  CREATE INDEX IF NOT EXISTS idx_events_agent_type ON events(agent_id, event_type);
  -- The agent and session lists compute "last activity" with a correlated
  -- MAX(created_at) per row; without these the subquery walks every event of
  -- each agent/session on every list request.
  CREATE INDEX IF NOT EXISTS idx_events_agent_created ON events(agent_id, created_at);
  CREATE INDEX IF NOT EXISTS idx_events_session_created ON events(session_id, created_at);
  -- The analytics tool-usage panel groups every event by tool_name. With no
  -- index on that column it is a full events-table scan on every request, and
  -- better-sqlite3 is synchronous, so the whole server stalls for its duration:
  -- measured at 45.7s on a 3.9M-row events table. Only tool events carry a
  -- tool_name, so a partial index stays small, and it makes the GROUP BY a
  -- covering-index scan -- the same query then measured 0.25s.
  CREATE INDEX IF NOT EXISTS idx_events_tool_name ON events(tool_name) WHERE tool_name IS NOT NULL;
  CREATE INDEX IF NOT EXISTS idx_agents_session_type ON agents(session_id, type);
  CREATE INDEX IF NOT EXISTS idx_dashboard_runs_started ON dashboard_runs(started_at DESC);
  CREATE INDEX IF NOT EXISTS idx_dashboard_runs_session ON dashboard_runs(session_id);

  -- Rules-based alerting engine. Rules are evaluated server-side: event-driven
  -- types (event_pattern, token_threshold) on hook ingest, time-based types
  -- (inactivity, status_duration) on a periodic sweep in server/lib/alerts.js.
  CREATE TABLE IF NOT EXISTS alert_rules (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    rule_type TEXT NOT NULL CHECK(rule_type IN ('event_pattern','inactivity','status_duration','token_threshold')),
    config TEXT NOT NULL DEFAULT '{}',
    enabled INTEGER NOT NULL DEFAULT 1,
    cooldown_seconds INTEGER NOT NULL DEFAULT 300,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  );

  -- Fired alerts. rule_name/rule_type are snapshotted so history stays
  -- readable after a rule is edited. session_id intentionally has no FK:
  -- alerts are an audit trail and must survive session cleanup.
  CREATE TABLE IF NOT EXISTS alert_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    rule_id TEXT NOT NULL,
    rule_name TEXT NOT NULL,
    rule_type TEXT NOT NULL,
    session_id TEXT,
    agent_id TEXT,
    message TEXT NOT NULL,
    details TEXT,
    triggered_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    acknowledged_at TEXT,
    FOREIGN KEY (rule_id) REFERENCES alert_rules(id) ON DELETE CASCADE
  );

  CREATE INDEX IF NOT EXISTS idx_alert_events_triggered ON alert_events(triggered_at DESC);
  CREATE INDEX IF NOT EXISTS idx_alert_events_rule ON alert_events(rule_id);
  CREATE INDEX IF NOT EXISTS idx_alert_events_session ON alert_events(session_id);

  -- Spending budgets: a per-period dollar target the dashboard measures real
  -- spend against (computed live from the pricing engine; no cost is stored
  -- here). scope_type 'project' uses scope_value as a cwd prefix so nested
  -- repos roll up into the parent, exactly like the Sessions directory filter;
  -- 'provider' matches sessions.provider; 'global' (scope_value NULL) is every
  -- session. Additive and migration-safe like alert_rules; user configuration
  -- that survives Clear Data.
  CREATE TABLE IF NOT EXISTS cost_budgets (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    scope_type TEXT NOT NULL CHECK(scope_type IN ('global','project','provider')),
    scope_value TEXT,
    period TEXT NOT NULL CHECK(period IN ('daily','weekly','monthly')),
    limit_usd REAL NOT NULL,
    warn_at_percent INTEGER NOT NULL DEFAULT 80,
    enabled INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  );

  -- Universal webhook delivery for fired alerts. A target is an outbound
  -- destination (Slack / Discord / Teams / any generic HTTP endpoint). When an
  -- alert fires, server/lib/webhooks.js formats a per-platform payload and
  -- POSTs it to every enabled target (optionally scoped to specific rules).
  -- Targets are user configuration and survive Clear Data, like alert_rules.
  CREATE TABLE IF NOT EXISTS webhook_targets (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    -- provider key (slack, discord, teams, telegram, pagerduty, …). Not a DB
    -- CHECK: the provider registry in server/lib/webhook-providers.js is the
    -- single source of truth and the route validates against it, so a CHECK
    -- here would just be a second list to keep in sync.
    type TEXT NOT NULL,
    url TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    -- optional HMAC-SHA256 signing secret (generic targets): when set, the raw
    -- request body is signed and sent as X-Webhook-Signature.
    secret TEXT,
    -- optional JSON object of extra request headers (generic targets only).
    headers TEXT,
    -- optional JSON array of alert_rule ids this target is scoped to. NULL or
    -- empty array means "all rules".
    rule_ids TEXT,
    -- optional JSON object of provider-specific config (e.g. Telegram chat_id,
    -- PagerDuty routing_key, Opsgenie api_key + region). Schema is per-provider
    -- and lives in server/lib/webhook-providers.js. Secret fields are redacted
    -- in API responses.
    config TEXT,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  );

  -- Delivery audit log: one row per completed delivery attempt-chain. alert_id
  -- intentionally has no FK (like alert_events.session_id) — deliveries are an
  -- audit trail and the referenced alert may be wiped by Clear Data. NULL
  -- alert_id marks a manual "Send test" ping.
  CREATE TABLE IF NOT EXISTS webhook_deliveries (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    target_id TEXT NOT NULL,
    target_name TEXT NOT NULL,
    target_type TEXT NOT NULL,
    alert_id INTEGER,
    status TEXT NOT NULL CHECK(status IN ('success','failed')),
    status_code INTEGER,
    attempts INTEGER NOT NULL DEFAULT 1,
    error TEXT,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    FOREIGN KEY (target_id) REFERENCES webhook_targets(id) ON DELETE CASCADE
  );

  CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_target ON webhook_deliveries(target_id, created_at DESC);
  CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_created ON webhook_deliveries(created_at DESC);

  -- Workflow-tool runs: fleets of sub-agents spawned by the Claude Code
  -- "Workflow" tool (and self-paced /loop). These emit NO hooks; the source of
  -- truth is the on-disk run journal (~/.claude/projects/<enc-cwd>/<sessionId>/
  -- workflows/wf_<runId>.json), written at workflow COMPLETION. A row is keyed
  -- by run_id, parented to the launching session. status is an open string
  -- (running | completed | error | failed | …) — intentionally no CHECK, so new
  -- harness states never trip a stale constraint. phases/progress hold the
  -- journal's phases[] / workflowProgress[] arrays verbatim (JSON) for detail
  -- rendering; the inner agents are linked via agents.workflow_run_id.
  CREATE TABLE IF NOT EXISTS workflows (
    run_id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    task_id TEXT,
    name TEXT,
    status TEXT NOT NULL DEFAULT 'running',
    default_model TEXT,
    started_at TEXT,
    ended_at TEXT,
    duration_ms INTEGER,
    agent_count INTEGER NOT NULL DEFAULT 0,
    total_tokens INTEGER NOT NULL DEFAULT 0,
    total_tool_calls INTEGER NOT NULL DEFAULT 0,
    phases TEXT,
    progress TEXT,
    script_path TEXT,
    journal_path TEXT,
    source TEXT NOT NULL DEFAULT 'journal',
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
  );

  CREATE INDEX IF NOT EXISTS idx_workflows_session ON workflows(session_id);
  CREATE INDEX IF NOT EXISTS idx_workflows_status ON workflows(status);
`);

// Early Cursor usage builds keyed turns by (session_id, generation_id). Cursor
// `/resume` proves generation_id is the stable identity while session_id can
// change mid-turn, so rebuild that preview schema with a global generation key.
try {
  const columns = db.prepare("PRAGMA table_info(cursor_turn_usage)").all();
  const generation = columns.find((column) => column.name === "generation_id");
  const session = columns.find((column) => column.name === "session_id");
  if (generation?.pk !== 1 || session?.pk) {
    db.exec(`
      ALTER TABLE cursor_turn_usage RENAME TO cursor_turn_usage_pre_resume;
      CREATE TABLE cursor_turn_usage (
        generation_id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        model TEXT NOT NULL,
        speed TEXT NOT NULL DEFAULT 'standard',
        input_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        cache_read_tokens INTEGER NOT NULL DEFAULT 0,
        cache_write_tokens INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
      );
      INSERT OR REPLACE INTO cursor_turn_usage
        (generation_id, session_id, model, speed, input_tokens, output_tokens,
         cache_read_tokens, cache_write_tokens, updated_at)
      SELECT generation_id, session_id, model, speed, input_tokens, output_tokens,
        cache_read_tokens, cache_write_tokens, updated_at
      FROM cursor_turn_usage_pre_resume ORDER BY updated_at;
      DROP TABLE cursor_turn_usage_pre_resume;
      CREATE INDEX IF NOT EXISTS idx_cursor_turn_session ON cursor_turn_usage(session_id);
    `);
  }
} catch (error) {
  console.warn("[db] Cursor turn-usage key migration skipped:", error.message);
}

// Before response-item ingestion existed, Codex terminal event messages were
// the only available approximation of a tool invocation. Those rows remain
// useful activity events, but response items now provide the exact call, so
// clear remaining old analytical tool markers to avoid double-counting history.
// Do not rewrite already-cleared events (and their indexes/triggers) on restart.
db.prepare(
  `UPDATE events SET tool_name = NULL
   WHERE tool_name IS NOT NULL
     AND event_type IN ('codex_exec_command_end', 'codex_mcp_tool_call_end', 'codex_web_search_end')`
).run();

// Migrate: link agent rows to a workflow run. Workflow inner-agents are already
// ingested as subagents (same subagents/ dir); these columns add the grouping +
// phase that the run journal provides. Additive, safe on existing DBs.
try {
  db.prepare("SELECT workflow_run_id FROM agents LIMIT 1").get();
} catch {
  db.prepare("ALTER TABLE agents ADD COLUMN workflow_run_id TEXT").run();
  db.prepare("ALTER TABLE agents ADD COLUMN workflow_phase TEXT").run();
}
db.prepare("CREATE INDEX IF NOT EXISTS idx_agents_workflow ON agents(workflow_run_id)").run();

// Migrate: add the 1h-ephemeral cache-write rate column to model_pricing.
// Older DBs predate the 5m/1h cache-write split. ADD COLUMN defaults every
// existing row to 0, which is not a realistic rate — so immediately backfill a
// sensible per-model value derived from each row's own rates rather than a flat
// guess (this also covers custom user-added models, not just the defaults):
//   • 1h write ≈ 2× base input            (Anthropic's published ratio)
//   • fallback: 1.6× the 5m write rate     (since 5m ≈ 1.25× input ⇒ 1h ≈ 1.6× 5m)
//   • leave 0 only when neither input nor 5m-write is known.
// User-edited 5m/input/output/read rates are preserved untouched. The top-up
// below only inserts missing patterns, so it can't fill a new column on rows
// that already exist — this backfill is what keeps existing models complete.
try {
  db.prepare("SELECT cache_write_1h_per_mtok FROM model_pricing LIMIT 1").get();
} catch {
  db.prepare(
    "ALTER TABLE model_pricing ADD COLUMN cache_write_1h_per_mtok REAL NOT NULL DEFAULT 0"
  ).run();
  db.prepare(
    `UPDATE model_pricing
     SET cache_write_1h_per_mtok = CASE
       WHEN input_per_mtok > 0 THEN input_per_mtok * 2
       WHEN cache_write_per_mtok > 0 THEN cache_write_per_mtok * 1.6
       ELSE 0
     END
     WHERE cache_write_1h_per_mtok = 0`
  ).run();
}

// Migrate: add fast-mode (research preview) premium rate columns to model_pricing.
// Default 0 (= no fast pricing), then backfill the fast-capable Opus models on
// existing DBs with their published rates so historical configs gain fast pricing
// without a manual "Reset Defaults" (only fills rows still at 0).
try {
  db.prepare("SELECT fast_input_per_mtok FROM model_pricing LIMIT 1").get();
} catch {
  db.prepare(
    "ALTER TABLE model_pricing ADD COLUMN fast_input_per_mtok REAL NOT NULL DEFAULT 0"
  ).run();
  db.prepare(
    "ALTER TABLE model_pricing ADD COLUMN fast_output_per_mtok REAL NOT NULL DEFAULT 0"
  ).run();
  const setFast = db.prepare(
    "UPDATE model_pricing SET fast_input_per_mtok = ?, fast_output_per_mtok = ? WHERE model_pattern = ? AND fast_input_per_mtok = 0"
  );
  setFast.run(10, 50, "claude-opus-4-8%");
}

// Migrate: add time-limited introductory-rate columns to model_pricing.
// Usage on/before intro_until prices at the intro_* rates; usage after prices at
// standard — so promo pricing (e.g. Claude Sonnet 5's launch discount) stays
// correct for both historical and future usage. Additive + default 0/NULL, so
// existing rows keep behaving exactly as before until an intro rate is set.
try {
  db.prepare("SELECT intro_until FROM model_pricing LIMIT 1").get();
} catch {
  for (const col of [
    "intro_input_per_mtok",
    "intro_output_per_mtok",
    "intro_cache_read_per_mtok",
    "intro_cache_write_per_mtok",
    "intro_cache_write_1h_per_mtok",
  ]) {
    db.prepare(`ALTER TABLE model_pricing ADD COLUMN ${col} REAL NOT NULL DEFAULT 0`).run();
  }
  db.prepare("ALTER TABLE model_pricing ADD COLUMN intro_until TEXT").run();
}

// Standard rates verified against https://platform.claude.com/docs/en/about-claude/pricing
// on 2026-09-15. Default model pricing is shared by startup and reset.
// Columns: pattern, display_name, input, output, cache_read (hits & refreshes),
//          cache_write (5m ephemeral writes), cache_write_1h (1h ephemeral writes),
//          fast_input, fast_output (fast-mode premium; 0 = model has no fast pricing)
// Each model gets its own explicit row — no catch-all grouping.
// Rate shape mirrors Anthropic's published table: 5m write = 1.25× input, 1h write = 2× input.
const DEFAULT_PRICING = [
  // Next-gen flagship.
  // The 5.1 rows need their own patterns: `claude-fable-5%` also LIKE-matches
  // "claude-fable-5-1", and 5.1 differs from 5 on cache reads ($0.25 vs $1).
  // calculateCost() in routes/pricing.js sorts rules by pattern length
  // descending, so the more specific 5-1 rule wins for 5.1 while plain
  // "claude-fable-5" still lands on the 5 rule.
  ["claude-fable-5-1%", "Claude Fable 5.1", 10, 50, 0.25, 12.5, 20, 0, 0],
  ["claude-mythos-5-1%", "Claude Mythos 5.1", 10, 50, 0.25, 12.5, 20, 0, 0],
  ["claude-fable-5%", "Claude Fable 5", 10, 50, 1, 12.5, 20, 0, 0],
  ["claude-mythos-5%", "Claude Mythos 5", 10, 50, 1, 12.5, 20, 0, 0],
  // Opus family (Fast mode is available only on Opus 5.5, 5 and 4.8).
  // claude-opus-5-5: $4/$20 input/output, $0.20 cache read (0.05x input, not the
  // standard 0.1x), $5 5m cache write, $8 1h cache write; Fast mode $8/$40. It
  // needs its own pattern: `claude-opus-5%` also LIKE-matches "claude-opus-5-5",
  // and the longest-pattern-first ordering (see the Fable/Mythos 5.1 note above)
  // lets this rule win.
  ["claude-opus-5-5%", "Claude Opus 5.5", 4, 20, 0.2, 5, 8, 8, 40],
  // claude-opus-5: $5/$25 input/output, $0.50 cache read, $6.25 5m cache write,
  // $10 1h cache write — matching Anthropic's published rate card and identical
  // to the 4.8/4.7/4.6/4.5 rows that share the same $5 input tier. Fast mode is
  // $10/$50.
  // `%` covers both "claude-opus-5" and "claude-opus-5[1m]" (observed model
  // string with the 1M-context flag) under one rule — the same convention every
  // other model here uses, not a separate pricing tier.
  ["claude-opus-5%", "Claude Opus 5", 5, 25, 0.5, 6.25, 10, 10, 50],
  ["claude-opus-4-8%", "Claude Opus 4.8", 5, 25, 0.5, 6.25, 10, 10, 50],
  ["claude-opus-4-7%", "Claude Opus 4.7", 5, 25, 0.5, 6.25, 10, 0, 0],
  ["claude-opus-4-6%", "Claude Opus 4.6", 5, 25, 0.5, 6.25, 10, 0, 0],
  ["claude-opus-4-5%", "Claude Opus 4.5", 5, 25, 0.5, 6.25, 10, 0, 0],
  ["claude-opus-4-1%", "Claude Opus 4.1", 15, 75, 1.5, 18.75, 30, 0, 0],
  ["claude-opus-4-2%", "Claude Opus 4", 15, 75, 1.5, 18.75, 30, 0, 0],
  // Sonnet family
  // Sonnet 5 is $2/$10 on the current rate card. The 2/3-off launch promo
  // (DEFAULT_INTRO_PRICING below) ran through 2026-08-31 at these same
  // numbers; once it lapsed, usage fell back to the old $3/$15 standard and
  // over-reported by 50%. The promo row is now a no-op and is kept only so
  // existing DBs that already stamped intro_until keep their history.
  // claude-sonnet-5-5: $2/$10 input/output, $0.20 cache read, $2.50 5m cache
  // write, $4 1h cache write; no Fast mode. Same numbers as Sonnet 5 today, but
  // it gets its own row: `claude-sonnet-5%` also LIKE-matches
  // "claude-sonnet-5-5", so without one Sonnet 5.5 usage is labelled as Sonnet 5
  // and silently follows every Sonnet 5 edit, intro stamp and rate correction.
  ["claude-sonnet-5-5%", "Claude Sonnet 5.5", 2, 10, 0.2, 2.5, 4, 0, 0],
  ["claude-sonnet-5%", "Claude Sonnet 5", 2, 10, 0.2, 2.5, 4, 0, 0],
  ["claude-sonnet-4-6%", "Claude Sonnet 4.6", 3, 15, 0.3, 3.75, 6, 0, 0],
  ["claude-sonnet-4-5%", "Claude Sonnet 4.5", 3, 15, 0.3, 3.75, 6, 0, 0],
  ["claude-sonnet-4-2%", "Claude Sonnet 4", 3, 15, 0.3, 3.75, 6, 0, 0],
  ["claude-3-7-sonnet%", "Claude Sonnet 3.7", 3, 15, 0.3, 3.75, 6, 0, 0],
  ["claude-3-5-sonnet%", "Claude Sonnet 3.5", 3, 15, 0.3, 3.75, 6, 0, 0],
  // Haiku family
  ["claude-haiku-4-5%", "Claude Haiku 4.5", 1, 5, 0.1, 1.25, 2, 0, 0],
  ["claude-3-5-haiku%", "Claude Haiku 3.5", 0.8, 4, 0.08, 1, 1.6, 0, 0],
  ["claude-3-haiku%", "Claude Haiku 3", 0.25, 1.25, 0.03, 0.3, 0.5, 0, 0],
  // Legacy
  ["claude-3-opus%", "Claude Opus 3", 15, 75, 1.5, 18.75, 30, 0, 0],
];

// OpenAI rates: https://developers.openai.com/api/docs/pricing (2026-09-15;
// GPT-6 Sol and Luna added 2026-09-29).
// GPT-5.6 Sol uses the currently published promotional rates; do not guess a future cutoff.
// OpenAI pricing supplied for Codex support. Only models for which the supplied
// rate card publishes a long-context column receive long rates; unsupported
// combinations remain zero and surface as explicitly unpriced rather than
// silently inventing a cost. Columns: pattern, name, short, long, fast.
const gptRate = (pattern, name, short, fast = [0, 0, 0, 0], long = [0, 0, 0, 0]) => [
  pattern,
  name,
  ...short,
  ...long,
  ...fast,
];
const DEFAULT_GPT_PRICING = [
  // GPT-6 Astra has a distinct API rate card. Keep it ahead of the broader
  // gpt-5 patterns so Codex rollout records are priced rather than reported
  // as unpriced usage.
  gptRate("gpt-6-astra%", "GPT-6 Astra", [10, 1, 12.5, 50], [20, 2, 25, 100], [20, 2, 25, 75]),
  // Rates checked 2026-10-10: https://developers.openai.com/api/docs/pricing
  gptRate("gpt-6.1-sol%", "GPT-6.1 Sol", [2, 0.1, 2.5, 10], [4, 0.2, 5, 20], [4, 0.2, 5, 15]),
  gptRate("gpt-6-sol%", "GPT-6 Sol", [2, 0.2, 2.5, 10], [4, 0.4, 5, 20], [4, 0.4, 5, 15]),
  gptRate(
    "gpt-6-luna%",
    "GPT-6 Luna",
    [0.1, 0.01, 0.125, 0.5],
    [0.2, 0.02, 0.25, 1],
    [0.2, 0.02, 0.25, 0.75]
  ),
  gptRate("gpt-5.6-sol%", "GPT-5.6 Sol", [4, 0.4, 5, 20], [8, 0.8, 10, 40], [8, 0.8, 10, 30]),
  gptRate("gpt-5.6-terra%", "GPT-5.6 Terra", [2, 0.2, 2.5, 12], [4, 0.4, 5, 24], [4, 0.4, 5, 18]),
  gptRate(
    "gpt-5.6-luna%",
    "GPT-5.6 Luna",
    [0.2, 0.02, 0.25, 1.2],
    [0.4, 0.04, 0.5, 2.4],
    [0.4, 0.04, 0.5, 1.8]
  ),
  gptRate("gpt-5.5-pro%", "GPT-5.5 Pro", [30, 0, 0, 180], undefined, [60, 0, 0, 270]),
  gptRate("gpt-5.5%", "GPT-5.5", [5, 0.5, 0, 30], [12.5, 1.25, 0, 75], [10, 1, 0, 45]),
  gptRate("gpt-5.4-pro%", "GPT-5.4 Pro", [30, 0, 0, 180], undefined, [60, 0, 0, 270]),
  gptRate("gpt-5.4-mini%", "GPT-5.4 Mini", [0.75, 0.075, 0, 4.5], [1.5, 0.15, 0, 9]),
  gptRate("gpt-5.4-nano%", "GPT-5.4 Nano", [0.2, 0.02, 0, 1.25], undefined),
  gptRate("gpt-5.4%", "GPT-5.4", [2.5, 0.25, 0, 15], [5, 0.5, 0, 30], [5, 0.5, 0, 22.5]),
  gptRate("gpt-5.2-pro%", "GPT-5.2 Pro", [21, 0, 0, 168]),
  gptRate("gpt-5.2%", "GPT-5.2", [1.75, 0.175, 0, 14], [3.5, 0.35, 0, 28]),
  gptRate("gpt-5.1%", "GPT-5.1", [1.25, 0.125, 0, 10], [2.5, 0.25, 0, 20]),
  gptRate("gpt-5-pro%", "GPT-5 Pro", [15, 0, 0, 120]),
  gptRate("gpt-5-mini%", "GPT-5 Mini", [0.25, 0.025, 0, 2], [0.45, 0.045, 0, 3.6]),
  gptRate("gpt-5-nano%", "GPT-5 Nano", [0.05, 0.005, 0, 0.4]),
  gptRate("gpt-5%", "GPT-5", [1.25, 0.125, 0, 10], [2.5, 0.25, 0, 20]),
  gptRate("gpt-4.1-mini%", "GPT-4.1 Mini", [0.4, 0.1, 0, 1.6], [0.7, 0.175, 0, 2.8]),
  gptRate("gpt-4.1-nano%", "GPT-4.1 Nano", [0.1, 0.025, 0, 0.4], [0.2, 0.05, 0, 0.8]),
  gptRate("gpt-4.1%", "GPT-4.1", [2, 0.5, 0, 8], [3.5, 0.875, 0, 14]),
  gptRate("gpt-4o-2024-05-13%", "GPT-4o (2024-05-13)", [5, 0, 0, 15], [8.75, 0, 0, 26.25]),
  gptRate("gpt-4o-mini%", "GPT-4o Mini", [0.15, 0.075, 0, 0.6], [0.25, 0.125, 0, 1]),
  gptRate("gpt-4o%", "GPT-4o", [2.5, 1.25, 0, 10], [4.25, 2.125, 0, 17]),
  gptRate("gpt-4-turbo-2024-04-09%", "GPT-4 Turbo (2024-04-09)", [10, 0, 0, 30]),
  gptRate("gpt-4-0613%", "GPT-4 (0613)", [30, 0, 0, 60]),
  gptRate("o4-mini%", "o4-mini", [1.1, 0.275, 0, 4.4], [2, 0.5, 0, 8]),
  gptRate("o3-pro%", "o3 Pro", [20, 0, 0, 80]),
  gptRate("o3-mini%", "o3-mini", [1.1, 0.55, 0, 4.4]),
  gptRate("o3%", "o3", [2, 0.5, 0, 8], [3.5, 0.875, 0, 14]),
  gptRate("o1-pro%", "o1 Pro", [150, 0, 0, 600]),
  gptRate("o1%", "o1", [15, 7.5, 0, 60]),
  gptRate("gpt-3.5-turbo-0125%", "GPT-3.5 Turbo (0125)", [0.5, 0, 0, 1.5]),
  gptRate("gpt-3.5-turbo-1106%", "GPT-3.5 Turbo (1106)", [1, 0, 0, 2]),
  gptRate("gpt-3.5-turbo-instruct%", "GPT-3.5 Turbo Instruct", [1.5, 0, 0, 2]),
  gptRate("gpt-3.5-turbo%", "GPT-3.5 Turbo", [0.5, 0, 0, 1.5]),
  gptRate("davinci-002%", "Davinci-002", [2, 0, 0, 2]),
  gptRate("babbage-002%", "Babbage-002", [0.4, 0, 0, 0.4]),
];

// Cursor model rates: https://cursor.com/docs/models-and-pricing (2026-09-19).
// Columns are pattern, label, input, cache write, cache read, and output,
// all in USD per million tokens. A zero cache-write rate means Cursor marks
// that category unavailable rather than free; it is still shown as "—" in UI.
const cursorRate = (pattern, name, input, cacheWrite, cacheRead, output) => [
  pattern,
  name,
  input,
  cacheWrite,
  cacheRead,
  output,
];
const DEFAULT_CURSOR_PRICING = [
  cursorRate("grok-4.7-fast%", "Cursor Grok 4.7 (Fast)", 4, 0, 1, 12),
  cursorRate("grok-4.7%", "Cursor Grok 4.7", 2, 0, 0.5, 6),
  cursorRate("grok-4.6-fast%", "Cursor Grok 4.6 (Fast)", 4, 0, 1, 12),
  cursorRate("grok-4.6%", "Cursor Grok 4.6", 2, 0, 0.5, 6),
  cursorRate("grok-4.5-fast%", "Cursor Grok 4.5 (Fast)", 4, 0, 1, 18),
  cursorRate("grok-4.5%", "Cursor Grok 4.5", 2, 0, 0.5, 6),
  cursorRate("composer-2.5-fast%", "Cursor Composer 2.5 (Fast)", 3, 0, 0.5, 15),
  cursorRate("composer-2.5%", "Cursor Composer 2.5", 0.5, 0, 0.2, 2.5),
  cursorRate("claude-4-sonnet-1m%", "Claude 4 Sonnet 1M", 6, 7.5, 0.6, 22.5),
  cursorRate("claude-4-sonnet%", "Claude 4 Sonnet", 3, 3.75, 0.3, 15),
  cursorRate("claude-4.5-haiku%", "Claude 4.5 Haiku", 1, 1.25, 0.1, 5),
  cursorRate("claude-4.5-opus%", "Claude 4.5 Opus", 5, 6.25, 0.5, 25),
  cursorRate("claude-4.5-sonnet%", "Claude 4.5 Sonnet", 3, 3.75, 0.3, 15),
  cursorRate("claude-4.6-opus%", "Claude 4.6 Opus", 5, 6.25, 0.5, 25),
  cursorRate("claude-4.6-sonnet%", "Claude 4.6 Sonnet", 3, 3.75, 0.3, 15),
  cursorRate("claude-opus-4.7-fast%", "Claude Opus 4.7 (fast mode)", 30, 37.5, 3, 150),
  cursorRate("claude-4.7-opus%", "Claude 4.7 Opus", 5, 6.25, 0.5, 25),
  cursorRate("claude-fable-5.1%", "Claude Fable 5.1", 10, 12.5, 0.25, 50),
  cursorRate("claude-fable-5%", "Claude Fable 5", 10, 12.5, 1, 50),
  cursorRate("claude-opus-4.8%", "Claude Opus 4.8", 5, 6.25, 0.5, 25),
  cursorRate("claude-opus-5%", "Claude Opus 5", 5, 6.25, 0.5, 25),
  cursorRate("claude-sonnet-5%", "Claude Sonnet 5", 2, 2.5, 0.2, 10),
  cursorRate("gemini-2.5-flash%", "Gemini 2.5 Flash", 0.3, 0, 0.03, 2.5),
  cursorRate("gemini-3-flash%", "Gemini 3 Flash", 0.5, 0, 0.05, 3),
  cursorRate("gemini-3-pro-image-preview%", "Gemini 3 Pro Image Preview", 2, 0, 0.2, 12),
  cursorRate("gemini-3-pro%", "Gemini 3 Pro", 2, 0, 0.2, 12),
  cursorRate("gemini-3.1-pro%", "Gemini 3.1 Pro", 2, 0, 0.2, 12),
  cursorRate("gemini-3.5-flash%", "Gemini 3.5 Flash", 1.5, 0, 0.15, 9),
  cursorRate("gemini-3.6-flash%", "Gemini 3.6 Flash", 1.5, 0, 0.15, 7.5),
  cursorRate("gemini-3.7-flash%", "Gemini 3.7 Flash", 0.75, 0, 0.075, 3.5),
  cursorRate("gemini-3.8-flash%", "Gemini 3.8 Flash", 0.75, 0, 0.075, 3.5),
  cursorRate("glm-5.2%", "GLM 5.2", 1.4, 0, 0.26, 4.4),
  cursorRate("gpt-5-fast%", "GPT-5 Fast", 2.5, 0, 0.25, 20),
  cursorRate("gpt-5-mini%", "GPT-5 Mini", 0.25, 0, 0.025, 2),
  cursorRate("gpt-5-codex%", "GPT-5-Codex", 1.25, 0, 0.125, 10),
  cursorRate("gpt-5.1-codex-max%", "GPT-5.1 Codex Max", 1.25, 0, 0.125, 10),
  cursorRate("gpt-5.1-codex-mini%", "GPT-5.1 Codex Mini", 0.25, 0, 0.025, 2),
  cursorRate("gpt-5.1-codex%", "GPT-5.1 Codex", 1.25, 0, 0.125, 10),
  cursorRate("gpt-5.2-codex%", "GPT-5.2 Codex", 1.75, 0, 0.175, 14),
  cursorRate("gpt-5.2%", "GPT-5.2", 1.75, 0, 0.175, 14),
  cursorRate("gpt-5.3-codex%", "GPT-5.3 Codex", 1.75, 0, 0.175, 14),
  cursorRate("gpt-5.4-mini%", "GPT-5.4 Mini", 0.75, 0, 0.075, 4.5),
  cursorRate("gpt-5.4-nano%", "GPT-5.4 Nano", 0.2, 0, 0.02, 1.25),
  cursorRate("gpt-5.4%", "GPT-5.4", 2.5, 0, 0.25, 15),
  cursorRate("gpt-5.5%", "GPT-5.5", 5, 0, 0.5, 30),
  cursorRate("gpt-5.6-luna%", "GPT-5.6 Luna", 0.2, 0.25, 0.02, 1.2),
  cursorRate("gpt-5.6-sol%", "GPT-5.6 Sol", 4, 5, 0.4, 20),
  cursorRate("gpt-5.6-terra%", "GPT-5.6 Terra", 2, 2.5, 0.2, 12),
  cursorRate("gpt-5%", "GPT-5", 1.25, 0, 0.125, 10),
  cursorRate("kimi-k2.7-code%", "Kimi K2.7 Code", 0.95, 0, 0.19, 4),
  cursorRate("kimi-k3%", "Kimi K3", 3, 0, 0.3, 15),
  cursorRate("muse-spark-1.3%", "Muse Spark 1.3", 1.25, 0, 0.15, 4.25),
];

function seedCursorPricing(dbHandle = db) {
  const insert = dbHandle.prepare(`
    INSERT OR IGNORE INTO cursor_model_pricing
      (model_pattern, display_name, input_per_mtok, cache_write_per_mtok, cache_read_per_mtok, output_per_mtok)
    VALUES (?, ?, ?, ?, ?, ?)
  `);
  dbHandle.transaction((rows) => {
    for (const row of rows) insert.run(...row);
  })(DEFAULT_CURSOR_PRICING);
}
seedCursorPricing();

// Fast requests have their own short AND long rate cards. Explicit published
// values avoid applying a guessed multiplier to unsupported model/tier pairs.
const GPT_FAST_LONG_RATES = {
  "gpt-6-astra%": [40, 4, 50, 150],
  "gpt-6.1-sol%": [8, 0.4, 10, 30],
  "gpt-6-sol%": [8, 0.8, 10, 30],
  "gpt-6-luna%": [0.4, 0.04, 0.5, 1.5],
  "gpt-5.6-sol%": [16, 1.6, 20, 60],
  "gpt-5.6-terra%": [8, 0.8, 10, 36],
  "gpt-5.6-luna%": [0.8, 0.08, 1, 3.6],
};
const GPT_FAST_LONG_FIELDS = [
  "fast_long_input_per_mtok",
  "fast_long_cached_input_per_mtok",
  "fast_long_cache_write_per_mtok",
  "fast_long_output_per_mtok",
];
let addedGptFastLongColumns = false;
for (const field of GPT_FAST_LONG_FIELDS) {
  if (
    !db
      .prepare("PRAGMA table_info(gpt_model_pricing)")
      .all()
      .some((column) => column.name === field)
  ) {
    db.exec(`ALTER TABLE gpt_model_pricing ADD COLUMN ${field} REAL NOT NULL DEFAULT 0`);
    addedGptFastLongColumns = true;
  }
}

function seedGptPricing(dbHandle = db) {
  const insert = dbHandle.prepare(`
    INSERT OR IGNORE INTO gpt_model_pricing (
      model_pattern, display_name,
      short_input_per_mtok, short_cached_input_per_mtok, short_cache_write_per_mtok, short_output_per_mtok,
      long_input_per_mtok, long_cached_input_per_mtok, long_cache_write_per_mtok, long_output_per_mtok,
      fast_input_per_mtok, fast_cached_input_per_mtok, fast_cache_write_per_mtok, fast_output_per_mtok
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const seed = dbHandle.transaction((rows) => {
    const setLong = dbHandle.prepare(`UPDATE gpt_model_pricing SET
      ${GPT_FAST_LONG_FIELDS.map((field) => `${field} = ?`).join(", ")} WHERE model_pattern = ?`);
    for (const row of rows) {
      // A previously configured broad rule is a user pricing choice, too.
      // Do not shadow it when introducing this newly published model default.
      if (
        row[0] === "gpt-6.1-sol%" &&
        dbHandle
          .prepare("SELECT model_pattern FROM gpt_model_pricing")
          .all()
          .some((rule) => {
            const expression = String(rule.model_pattern)
              .replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
              .replace(/%/g, ".*");
            return new RegExp(`^${expression}$`, "i").test("gpt-6.1-sol");
          })
      )
        continue;
      if (insert.run(...row).changes) {
        setLong.run(...(GPT_FAST_LONG_RATES[row[0]] || [0, 0, 0, 0]), row[0]);
      }
    }
  });
  seed(DEFAULT_GPT_PRICING);
}
seedGptPricing();

// v1 seeded long-context prices for GPT-5.4 Mini and Nano by applying the
// flagship multiplier mechanically. OpenAI's rate card marks those long tiers
// unavailable. Correct only the exact old seed values so an operator's custom
// long-context price is never overwritten during a normal dashboard upgrade.
function repairLegacyGptPricing(dbHandle = db) {
  const repair = dbHandle.prepare(`
    UPDATE gpt_model_pricing
    SET long_input_per_mtok = 0,
        long_cached_input_per_mtok = 0,
        long_cache_write_per_mtok = 0,
        long_output_per_mtok = 0,
        updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
    WHERE model_pattern = ?
      AND long_input_per_mtok = ?
      AND long_cached_input_per_mtok = ?
      AND long_cache_write_per_mtok = ?
      AND long_output_per_mtok = ?
  `);
  repair.run("gpt-5.4-mini%", 1.5, 0.15, 0, 6.75);
  repair.run("gpt-5.4-nano%", 0.4, 0.04, 0, 1.875);
}
repairLegacyGptPricing();

// Correct only exact shipped rate groups. Custom prices survive upgrades.
// Fast-long backfill runs only when its columns are first added; an operator
// can subsequently set them to zero without a later restart undoing that edit.
function correctPublishedPricing(dbHandle = db, backfillFastLong = false) {
  const fields = ["short", "long", "fast"].flatMap((prefix) =>
    ["input", "cached_input", "cache_write", "output"].map((kind) => `${prefix}_${kind}_per_mtok`)
  );
  const stale = [
    gptRate("gpt-6-astra%", "GPT-6 Astra", [10, 1, 12.5, 50], [20, 2, 25, 100]),
    gptRate(
      "gpt-5.6-sol%",
      "GPT-5.6 Sol",
      [5, 0.5, 6.25, 30],
      [10, 1, 12.5, 60],
      [10, 1, 12.5, 45]
    ),
  ];
  dbHandle.transaction(() => {
    const update = dbHandle.prepare(`UPDATE gpt_model_pricing SET
      ${fields.map((field) => `${field} = ?`).join(", ")}
      WHERE model_pattern = ? AND ${fields.map((field) => `${field} = ?`).join(" AND ")}`);
    for (const old of stale) {
      const current = DEFAULT_GPT_PRICING.find((row) => row[0] === old[0]);
      update.run(...current.slice(2), old[0], ...old.slice(2));
    }
    if (backfillFastLong) {
      const updateLong = dbHandle.prepare(`UPDATE gpt_model_pricing SET
        ${GPT_FAST_LONG_FIELDS.map((field) => `${field} = ?`).join(", ")} WHERE model_pattern = ?`);
      for (const row of dbHandle.prepare("SELECT * FROM gpt_model_pricing").all()) {
        const defaults = DEFAULT_GPT_PRICING.find((entry) => entry[0] === row.model_pattern);
        const isDefault =
          defaults && fields.every((field, index) => row[field] === defaults[index + 2]);
        // The old custom Fast rate applied at every context size. Copy it into
        // the new band on upgrade so custom pricing retains that behavior.
        const rates = isDefault
          ? GPT_FAST_LONG_RATES[row.model_pattern] || [0, 0, 0, 0]
          : fields.slice(8).map((field) => row[field]);
        updateLong.run(...rates, row.model_pattern);
      }
    }
    const removeFast =
      dbHandle.prepare(`UPDATE model_pricing SET fast_input_per_mtok = 0, fast_output_per_mtok = 0
      WHERE model_pattern = ? AND input_per_mtok = 5 AND output_per_mtok = 25
      AND cache_read_per_mtok = 0.5 AND cache_write_per_mtok = 6.25 AND cache_write_1h_per_mtok = 10
      AND fast_input_per_mtok = 30 AND fast_output_per_mtok = 150`);
    for (const pattern of ["claude-opus-4-6%", "claude-opus-4-7%"]) removeFast.run(pattern);
  })();
}
correctPublishedPricing(db, addedGptFastLongColumns);

// Top-up: insert any default pattern that isn't already present. Preserves
// user edits to existing rows — we only add what's missing, never overwrite.
// This runs every startup so new default models (e.g. Opus 4.8) appear in the
// Settings UI automatically without requiring a manual "Reset Defaults".
{
  const existing = new Set(
    db
      .prepare("SELECT model_pattern FROM model_pricing")
      .all()
      .map((r) => r.model_pattern)
  );
  const insert = db.prepare(
    "INSERT OR IGNORE INTO model_pricing (model_pattern, display_name, input_per_mtok, output_per_mtok, cache_read_per_mtok, cache_write_per_mtok, cache_write_1h_per_mtok, fast_input_per_mtok, fast_output_per_mtok) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"
  );
  const addMissing = db.transaction((rows) => {
    for (const [pattern, name, inp, out, cr, cw, cw1h, fin, fout] of rows) {
      if (!existing.has(pattern)) insert.run(pattern, name, inp, out, cr, cw, cw1h, fin, fout);
    }
  });
  addMissing(DEFAULT_PRICING);
}

// One-time correction of Sonnet 5's standard rate on EXISTING databases.
// The top-up above only INSERTs patterns that are missing, so a row seeded
// before this change keeps the old $3/$15 standard forever — the user would
// have to notice and hit "Reset Defaults" in Settings. Sonnet 5's 2/3-off
// launch promo carried the correct $2/$10 through 2026-08-31; once it lapsed,
// every session priced at the stale standard and over-reported by 50%.
//
// Guarded on the exact old defaults in every column, so a user who edited their
// own Sonnet 5 rates is never overwritten, and re-running is a no-op. Cost is
// computed from token_usage at request time and never stored, so correcting the
// rule reprices all historical usage automatically — no data migration needed.
// Exported (like applyIntroPricing) so the reset-pricing endpoint and tests can
// apply it against a specific handle.
function correctSonnet5StandardRate(dbHandle = db) {
  return dbHandle
    .prepare(
      `UPDATE model_pricing
          SET input_per_mtok = 2,
              output_per_mtok = 10,
              cache_read_per_mtok = 0.2,
              cache_write_per_mtok = 2.5,
              cache_write_1h_per_mtok = 4
        WHERE model_pattern = 'claude-sonnet-5%'
          AND input_per_mtok = 3
          AND output_per_mtok = 15
          AND cache_read_per_mtok = 0.3
          AND cache_write_per_mtok = 3.75
          AND cache_write_1h_per_mtok = 6`
    )
    .run();
}
correctSonnet5StandardRate();

// Known introductory promo rates: [pattern, in, out, cacheRead, cw5m, cw1h, until].
// Standard rates live in the DEFAULT_PRICING row; these add the time-limited
// discount on top. Claude Sonnet 5: 2/3-off launch pricing through 2026-08-31.
const DEFAULT_INTRO_PRICING = [["claude-sonnet-5%", 2, 10, 0.2, 2.5, 4, "2026-08-31"]];

// Backfill the known intro rates. Only fills rows whose intro_until is still
// NULL, so a user who edits or clears an intro rate in Settings is never
// overwritten. Shared by startup and the reset-pricing endpoint (which
// re-seeds standard rates and must re-apply the intro discount too, else Sonnet
// 5 would silently price at standard until the next restart).
function applyIntroPricing(dbHandle = db) {
  const setIntro = dbHandle.prepare(
    `UPDATE model_pricing SET
       intro_input_per_mtok = ?, intro_output_per_mtok = ?, intro_cache_read_per_mtok = ?,
       intro_cache_write_per_mtok = ?, intro_cache_write_1h_per_mtok = ?, intro_until = ?
     WHERE model_pattern = ? AND intro_until IS NULL`
  );
  for (const [pattern, inp, out, cr, cw5m, cw1h, until] of DEFAULT_INTRO_PRICING) {
    setIntro.run(inp, out, cr, cw5m, cw1h, until, pattern);
  }
}
applyIntroPricing();

// Migrate: if token_usage has rows without model column (old schema), add it
try {
  db.prepare("SELECT model FROM token_usage LIMIT 1").get();
} catch {
  // Old schema — recreate table with model column
  db.pragma("foreign_keys = OFF");
  db.prepare("ALTER TABLE token_usage RENAME TO token_usage_old").run();
  db.prepare(
    `
    CREATE TABLE token_usage (
      session_id TEXT NOT NULL,
      model TEXT NOT NULL DEFAULT 'unknown',
      input_tokens INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0,
      cache_read_tokens INTEGER NOT NULL DEFAULT 0,
      cache_write_tokens INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (session_id, model),
      FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
    )
  `
  ).run();
  db.prepare(
    `
    INSERT INTO token_usage (session_id, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens)
      SELECT tu.session_id, COALESCE(s.model, 'unknown'), tu.input_tokens, tu.output_tokens, tu.cache_read_tokens, tu.cache_write_tokens
      FROM token_usage_old tu LEFT JOIN sessions s ON s.id = tu.session_id
  `
  ).run();
  db.prepare("DROP TABLE token_usage_old").run();
  db.pragma("foreign_keys = ON");
}

// Migrate: add updated_at columns to sessions and agents
try {
  db.prepare("SELECT updated_at FROM sessions LIMIT 1").get();
} catch {
  db.prepare("ALTER TABLE sessions ADD COLUMN updated_at TEXT NOT NULL DEFAULT ''").run();
  db.prepare("UPDATE sessions SET updated_at = COALESCE(ended_at, started_at)").run();
}
try {
  db.prepare("SELECT updated_at FROM agents LIMIT 1").get();
} catch {
  db.prepare("ALTER TABLE agents ADD COLUMN updated_at TEXT NOT NULL DEFAULT ''").run();
  db.prepare("UPDATE agents SET updated_at = COALESCE(ended_at, started_at)").run();
}

// Composite index on (status, updated_at) — must be AFTER migration adds updated_at
db.exec(
  `CREATE INDEX IF NOT EXISTS idx_sessions_status_updated ON sessions(status, updated_at DESC)`
);

// Migrate: add `awaiting_input_since` columns to sessions and agents.
// When Claude Code emits a Notification asking for permission or user input,
// we mark the session and its main agent as awaiting input by stamping this
// column with the notification's ISO timestamp. The underlying status enum
// stays unchanged (so existing CHECK constraints, queries, and aggregations
// keep working); the UI derives an effective "waiting" status whenever this
// column is non-null.
try {
  db.prepare("SELECT awaiting_input_since FROM sessions LIMIT 1").get();
} catch {
  db.prepare("ALTER TABLE sessions ADD COLUMN awaiting_input_since TEXT").run();
}
try {
  db.prepare("SELECT awaiting_input_since FROM agents LIMIT 1").get();
} catch {
  db.prepare("ALTER TABLE agents ADD COLUMN awaiting_input_since TEXT").run();
}

// Migrate: add `awaiting_reason` columns to sessions and agents. Explains WHY
// a row is awaiting input alongside the `awaiting_input_since` timestamp:
// 'notification' (Claude asked the user something), 'stop' (turn completed),
// 'session_start' (new/resumed session waiting for the first prompt), or
// 'interrupted' (watchdog/Esc recovery). Set wherever awaiting_input_since is
// set, cleared (NULL) wherever it is cleared.
try {
  db.prepare("SELECT awaiting_reason FROM sessions LIMIT 1").get();
} catch {
  db.prepare("ALTER TABLE sessions ADD COLUMN awaiting_reason TEXT").run();
}
try {
  db.prepare("SELECT awaiting_reason FROM agents LIMIT 1").get();
} catch {
  db.prepare("ALTER TABLE agents ADD COLUMN awaiting_reason TEXT").run();
}

// Migrate: add `transcript_path` to sessions for fast active-session sweep.
// Before this, the periodic compaction sweep had to do
//   SELECT DISTINCT json_extract(events.data, '$.transcript_path') ...
// across the entire events table (250k+ rows in mature DBs). Storing the
// path on sessions lets the sweep query touch only active session rows.
// Backfilled once from the events table; thereafter populated by
// routes/hooks.js ensureSession() and the first event that carries
// transcript_path.
try {
  db.prepare("SELECT transcript_path FROM sessions LIMIT 1").get();
} catch {
  db.prepare("ALTER TABLE sessions ADD COLUMN transcript_path TEXT").run();
  // Backfill: pull the first transcript_path we can find in events for each
  // session. Uses a correlated subquery so SQLite limits the inner scan to
  // each session's rows (still bounded by events row count, but only runs
  // once per DB lifetime).
  // json_valid guard: legacy events.data may hold non-JSON text. Without it,
  // json_extract throws "malformed JSON" mid-UPDATE and aborts startup.
  db.prepare(
    `UPDATE sessions SET transcript_path = (
       SELECT json_extract(e.data, '$.transcript_path')
       FROM events e
       WHERE e.session_id = sessions.id
         AND json_valid(e.data) = 1
         AND json_extract(e.data, '$.transcript_path') IS NOT NULL
       LIMIT 1
     ) WHERE transcript_path IS NULL`
  ).run();
}

// Partial index for the periodic active-session sweep — covers only the
// handful of rows the sweep actually reads.
db.exec(
  `CREATE INDEX IF NOT EXISTS idx_sessions_active_tp
   ON sessions(status, transcript_path)
   WHERE status='active' AND transcript_path IS NOT NULL`
);

// Migrate: add `source` to sessions — the machine a session was collected from.
// 'local' is this dashboard's own machine (the zero-config default that every
// pre-existing and hook-ingested row keeps); a remote_sources.id marks a session
// pulled from another machine over SSH (see server/lib/remote-sync.js). Additive
// + NOT NULL DEFAULT 'local', so every historical row reads exactly as before and
// the whole feature is invisible until the user configures a remote source.
try {
  db.prepare("SELECT source FROM sessions LIMIT 1").get();
} catch {
  db.prepare("ALTER TABLE sessions ADD COLUMN source TEXT NOT NULL DEFAULT 'local'").run();
}
db.exec(`CREATE INDEX IF NOT EXISTS idx_sessions_source ON sessions(source)`);

// Product provider is deliberately independent from `source`: a local machine
// can contribute both Claude Code and Codex sessions, while a remote source can
// do the same. Historical rows are Claude by definition and keep their view.
try {
  db.prepare("SELECT provider FROM sessions LIMIT 1").get();
} catch {
  db.prepare("ALTER TABLE sessions ADD COLUMN provider TEXT NOT NULL DEFAULT 'claude'").run();
}
db.exec(`CREATE INDEX IF NOT EXISTS idx_sessions_provider ON sessions(provider)`);

try {
  db.prepare("SELECT card_prompt_preview FROM sessions LIMIT 1").get();
} catch {
  db.prepare("ALTER TABLE sessions ADD COLUMN card_prompt_preview TEXT").run();
}

// A session's origin remote is an optional, opaque Git URL supplied by the
// authenticated collector. Consumers can canonicalize it in their own trust
// domain to map the same repository across different machine-local cwd paths.
try {
  db.prepare("SELECT repo_remote_url FROM sessions LIMIT 1").get();
} catch {
  db.prepare("ALTER TABLE sessions ADD COLUMN repo_remote_url TEXT").run();
}

// Dashboard run records predate provider-aware launching. Keep existing rows
// as Claude Code runs and add the Codex-specific sandbox metadata without
// rebuilding the table, preserving installed users' run history.
try {
  db.prepare("SELECT provider FROM dashboard_runs LIMIT 1").get();
} catch {
  db.prepare("ALTER TABLE dashboard_runs ADD COLUMN provider TEXT NOT NULL DEFAULT 'claude'").run();
}
try {
  db.prepare("SELECT sandbox FROM dashboard_runs LIMIT 1").get();
} catch {
  db.prepare("ALTER TABLE dashboard_runs ADD COLUMN sandbox TEXT").run();
}
db.exec(
  `CREATE INDEX IF NOT EXISTS idx_dashboard_runs_provider
   ON dashboard_runs(provider, started_at DESC)`
);

// Remote data sources: other machines whose Claude Code and Codex history this
// dashboard pulls in over SSH. Config only — NO secrets are stored here: authentication
// always defers to the host's own SSH stack (~/.ssh/config, ssh-agent, keys,
// known_hosts), so `host` is an ssh destination (user@host or a config alias)
// and `identity_file` is at most a path to a key the user already controls.
// `status`/`last_*` columns are operational state the Settings UI renders.
db.exec(`
  CREATE TABLE IF NOT EXISTS remote_sources (
    id TEXT PRIMARY KEY,
    label TEXT NOT NULL,
    host TEXT NOT NULL,
    ssh_port INTEGER,
    identity_file TEXT,
    remote_home TEXT,
    remote_codex_home TEXT,
    enabled INTEGER NOT NULL DEFAULT 1,
    status TEXT NOT NULL DEFAULT 'idle' CHECK(status IN ('idle','syncing','ok','error')),
    claude_status TEXT,
    codex_status TEXT,
    last_error TEXT,
    last_sync_at TEXT,
    last_sync_counts TEXT,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  );
`);

// Provider-specific remote homes and sync state arrived after the original
// Claude-only source table. Keep them nullable so existing source rows retain
// their historical, source-wide `status` as the fallback until their first
// dual-provider sync writes the precise capability state.
try {
  db.prepare("SELECT remote_codex_home FROM remote_sources LIMIT 1").get();
} catch {
  db.prepare("ALTER TABLE remote_sources ADD COLUMN remote_codex_home TEXT").run();
}
try {
  db.prepare("SELECT claude_status FROM remote_sources LIMIT 1").get();
} catch {
  db.prepare("ALTER TABLE remote_sources ADD COLUMN claude_status TEXT").run();
}
try {
  db.prepare("SELECT codex_status FROM remote_sources LIMIT 1").get();
} catch {
  db.prepare("ALTER TABLE remote_sources ADD COLUMN codex_status TEXT").run();
}

// Migrate webhook_targets for first-class providers. Earlier installs created
// the table with a 4-value `type` CHECK (slack/discord/teams/generic) and no
// `config` column. SQLite can't drop a CHECK in place, so rebuild the table
// when the legacy constraint is present; otherwise just add the column.
{
  const meta = db
    .prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='webhook_targets'")
    .get();
  const hasLegacyCheck =
    meta && meta.sql && meta.sql.includes("'slack','discord','teams','generic'");
  if (hasLegacyCheck) {
    db.exec(`
      ALTER TABLE webhook_targets RENAME TO webhook_targets_old;
      CREATE TABLE webhook_targets (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        type TEXT NOT NULL,
        url TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        secret TEXT,
        headers TEXT,
        rule_ids TEXT,
        config TEXT,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      );
      INSERT INTO webhook_targets (id, name, type, url, enabled, secret, headers, rule_ids, config, created_at, updated_at)
        SELECT id, name, type, url, enabled, secret, headers, rule_ids, NULL, created_at, updated_at FROM webhook_targets_old;
      DROP TABLE webhook_targets_old;
    `);
  } else {
    try {
      db.prepare("SELECT config FROM webhook_targets LIMIT 1").get();
    } catch {
      db.prepare("ALTER TABLE webhook_targets ADD COLUMN config TEXT").run();
    }
  }
}

// Migrate: replace legacy idle/connected agent statuses with waiting/working
// and update the CHECK constraint to the 4-status model.
// SQLite doesn't support ALTER CHECK, so we detect the old constraint and
// rebuild the table with rename-copy-drop when needed.
{
  const tableInfo = db
    .prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='agents'")
    .get();
  if (tableInfo && tableInfo.sql && tableInfo.sql.includes("'idle'")) {
    // Old constraint found — rebuild the table
    db.exec(`
      PRAGMA foreign_keys = OFF;
      BEGIN;
      -- Map old statuses to new ones in-place (still valid under old constraint isn't needed
      -- because we're about to drop the table — we do it in the INSERT below)
      CREATE TABLE agents_new (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        name TEXT NOT NULL,
        type TEXT NOT NULL DEFAULT 'main' CHECK(type IN ('main','subagent')),
        subagent_type TEXT,
        status TEXT NOT NULL DEFAULT 'waiting' CHECK(status IN ('working','waiting','completed','error')),
        task TEXT,
        current_tool TEXT,
        started_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        ended_at TEXT,
        parent_agent_id TEXT,
        metadata TEXT,
        updated_at TEXT NOT NULL DEFAULT '',
        awaiting_input_since TEXT,
        awaiting_reason TEXT,
        workflow_run_id TEXT,
        workflow_phase TEXT,
        FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE,
        FOREIGN KEY (parent_agent_id) REFERENCES agents(id) ON DELETE SET NULL
      );
      INSERT INTO agents_new SELECT
        id, session_id, name, type, subagent_type,
        CASE status
          WHEN 'idle' THEN 'waiting'
          WHEN 'connected' THEN 'working'
          ELSE status
        END,
        task, current_tool, started_at, ended_at, parent_agent_id, metadata,
        updated_at, awaiting_input_since, awaiting_reason, workflow_run_id, workflow_phase
      FROM agents;
      DROP TABLE agents;
      ALTER TABLE agents_new RENAME TO agents;
      COMMIT;
      PRAGMA foreign_keys = ON;
    `);
    // Recreate indexes that were on the old table
    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_agents_session ON agents(session_id);
      CREATE INDEX IF NOT EXISTS idx_agents_status ON agents(status);
      CREATE INDEX IF NOT EXISTS idx_agents_parent ON agents(parent_agent_id);
      CREATE INDEX IF NOT EXISTS idx_agents_workflow ON agents(workflow_run_id);
    `);
  }
}

// Migrate: add compaction baseline columns to token_usage.
// When conversation compaction rewrites the JSONL, pre-compaction token counts
// are lost from the transcript. Baselines preserve those counts so the effective
// total = current + baseline.
try {
  db.prepare("SELECT baseline_input FROM token_usage LIMIT 1").get();
} catch {
  db.prepare("ALTER TABLE token_usage ADD COLUMN baseline_input INTEGER NOT NULL DEFAULT 0").run();
  db.prepare("ALTER TABLE token_usage ADD COLUMN baseline_output INTEGER NOT NULL DEFAULT 0").run();
  db.prepare(
    "ALTER TABLE token_usage ADD COLUMN baseline_cache_read INTEGER NOT NULL DEFAULT 0"
  ).run();
  db.prepare(
    "ALTER TABLE token_usage ADD COLUMN baseline_cache_write INTEGER NOT NULL DEFAULT 0"
  ).run();
}

// Migrate: re-key token_usage by pricing dimensions (speed / inference_geo /
// service_tier) and add the 1h cache-write split + server-tool request columns
// (with their compaction baselines). SQLite cannot alter a PRIMARY KEY in place,
// so recreate the table. Existing rows map to the standard / global / standard
// bucket with zero tool requests and zero 1h-writes — so their computed cost is
// IDENTICAL to before (all writes priced at the 5m rate). Fully backward
// compatible with historical sessions; old transcripts lacking these usage
// fields continue to price exactly as they did.
try {
  db.prepare("SELECT speed FROM token_usage LIMIT 1").get();
} catch {
  db.pragma("foreign_keys = OFF");
  db.prepare("ALTER TABLE token_usage RENAME TO token_usage_pre_modifiers").run();
  db.prepare(
    `
    CREATE TABLE token_usage (
      session_id TEXT NOT NULL,
      model TEXT NOT NULL DEFAULT 'unknown',
      speed TEXT NOT NULL DEFAULT 'standard',
      inference_geo TEXT NOT NULL DEFAULT 'global',
      service_tier TEXT NOT NULL DEFAULT 'standard',
      input_tokens INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0,
      cache_read_tokens INTEGER NOT NULL DEFAULT 0,
      cache_write_tokens INTEGER NOT NULL DEFAULT 0,
      cache_write_1h_tokens INTEGER NOT NULL DEFAULT 0,
      web_search_requests INTEGER NOT NULL DEFAULT 0,
      web_fetch_requests INTEGER NOT NULL DEFAULT 0,
      code_execution_requests INTEGER NOT NULL DEFAULT 0,
      baseline_input INTEGER NOT NULL DEFAULT 0,
      baseline_output INTEGER NOT NULL DEFAULT 0,
      baseline_cache_read INTEGER NOT NULL DEFAULT 0,
      baseline_cache_write INTEGER NOT NULL DEFAULT 0,
      baseline_cache_write_1h INTEGER NOT NULL DEFAULT 0,
      baseline_web_search INTEGER NOT NULL DEFAULT 0,
      baseline_web_fetch INTEGER NOT NULL DEFAULT 0,
      baseline_code_execution INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (session_id, model, speed, inference_geo, service_tier),
      FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
    )
  `
  ).run();
  db.prepare(
    `
    INSERT INTO token_usage (session_id, model, speed, inference_geo, service_tier,
      input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
      baseline_input, baseline_output, baseline_cache_read, baseline_cache_write)
    SELECT session_id, model, 'standard', 'global', 'standard',
      input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
      baseline_input, baseline_output, baseline_cache_read, baseline_cache_write
    FROM token_usage_pre_modifiers
  `
  ).run();
  db.prepare("DROP TABLE token_usage_pre_modifiers").run();
  db.pragma("foreign_keys = ON");
}

// Migrate: add the per-request context-size bucket. SQLite cannot extend the
// composite primary key in place. Every historical Claude bucket maps to
// `short`, which is intentionally ignored by the Claude calculator and thus
// preserves its exact prior total.
try {
  db.prepare("SELECT context_size FROM token_usage LIMIT 1").get();
} catch {
  db.pragma("foreign_keys = OFF");
  db.prepare("ALTER TABLE token_usage RENAME TO token_usage_pre_context_size").run();
  db.exec(`
    CREATE TABLE token_usage (
      session_id TEXT NOT NULL,
      model TEXT NOT NULL DEFAULT 'unknown',
      speed TEXT NOT NULL DEFAULT 'standard',
      inference_geo TEXT NOT NULL DEFAULT 'global',
      service_tier TEXT NOT NULL DEFAULT 'standard',
      context_size TEXT NOT NULL DEFAULT 'short' CHECK(context_size IN ('short','long')),
      input_tokens INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0,
      cache_read_tokens INTEGER NOT NULL DEFAULT 0,
      cache_write_tokens INTEGER NOT NULL DEFAULT 0,
      cache_write_1h_tokens INTEGER NOT NULL DEFAULT 0,
      web_search_requests INTEGER NOT NULL DEFAULT 0,
      web_fetch_requests INTEGER NOT NULL DEFAULT 0,
      code_execution_requests INTEGER NOT NULL DEFAULT 0,
      baseline_input INTEGER NOT NULL DEFAULT 0,
      baseline_output INTEGER NOT NULL DEFAULT 0,
      baseline_cache_read INTEGER NOT NULL DEFAULT 0,
      baseline_cache_write INTEGER NOT NULL DEFAULT 0,
      baseline_cache_write_1h INTEGER NOT NULL DEFAULT 0,
      baseline_web_search INTEGER NOT NULL DEFAULT 0,
      baseline_web_fetch INTEGER NOT NULL DEFAULT 0,
      baseline_code_execution INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (session_id, model, speed, inference_geo, service_tier, context_size),
      FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
    )
  `);
  db.exec(`
    INSERT INTO token_usage (
      session_id, model, speed, inference_geo, service_tier, context_size,
      input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cache_write_1h_tokens,
      web_search_requests, web_fetch_requests, code_execution_requests,
      baseline_input, baseline_output, baseline_cache_read, baseline_cache_write,
      baseline_cache_write_1h, baseline_web_search, baseline_web_fetch, baseline_code_execution
    )
    SELECT
      session_id, model, speed, inference_geo, service_tier, 'short',
      input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cache_write_1h_tokens,
      web_search_requests, web_fetch_requests, code_execution_requests,
      baseline_input, baseline_output, baseline_cache_read, baseline_cache_write,
      baseline_cache_write_1h, baseline_web_search, baseline_web_fetch, baseline_code_execution
    FROM token_usage_pre_context_size
  `);
  db.prepare("DROP TABLE token_usage_pre_context_size").run();
  db.pragma("foreign_keys = ON");
}

// Startup cleanup: mark stale active sessions as completed.
// Legacy sessions (created before SessionEnd hook) will never receive a SessionEnd event,
// so they stay "active" forever. Complete any active session whose last event is older than
// 1 hour — the CLI process is certainly gone by then.
// A healthy remote source remains exempt because its freshly mirrored transcript
// is authoritative. A source that has failed, or has been stuck "syncing" for
// the same hour, cannot provide that authority; fall back to the global stale
// rule so its old Waiting cards do not become permanent.
db.prepare(
  `
  UPDATE sessions SET
    status = 'completed',
    ended_at = COALESCE(ended_at, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  WHERE status = 'active'
    AND (
      source = 'local'
      OR source IS NULL
      OR NOT EXISTS (SELECT 1 FROM remote_sources rs WHERE rs.id = sessions.source)
      OR EXISTS (
        SELECT 1 FROM remote_sources rs
        WHERE rs.id = sessions.source
          AND (
            (
              COALESCE(sessions.provider, 'claude') = 'codex'
              AND (
                COALESCE(rs.codex_status, rs.status) IN ('error', 'unavailable')
                OR (
                  COALESCE(rs.codex_status, rs.status) = 'syncing'
                  AND rs.updated_at < strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-1 hour')
                )
              )
            )
            OR (
              COALESCE(sessions.provider, 'claude') != 'codex'
              AND (
                COALESCE(rs.claude_status, rs.status) IN ('error', 'unavailable')
                OR (
                  COALESCE(rs.claude_status, rs.status) = 'syncing'
                  AND rs.updated_at < strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-1 hour')
                )
              )
            )
          )
      )
    )
    AND started_at < strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-1 hour')
    AND NOT EXISTS (
      SELECT 1 FROM events e
      WHERE e.session_id = sessions.id
        AND e.created_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-1 hour')
    )
`
).run();

// Startup cleanup: complete orphaned agents on finished sessions
db.prepare(
  `
  UPDATE agents SET
    status = 'completed',
    ended_at = COALESCE(ended_at, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  WHERE status IN ('working', 'waiting')
    AND session_id IN (SELECT id FROM sessions WHERE status IN ('completed', 'error', 'abandoned'))
`
).run();

// Startup repair: normalize compaction agents whose started_at > ended_at.
// Earlier hook ingestion (pre-#156) stamped started_at = NOW (ingestion wall
// clock) and ended_at = transcript timestamp (in the past), producing
// impossible negative durations that corrupted workflow analytics. Compaction
// is instantaneous from the user's perspective, so the transcript timestamp
// (preserved in ended_at) is the canonical value — collapse started_at to it.
// Idempotent: only touches rows where the invariant is broken.
db.prepare(
  `
  UPDATE agents SET
    started_at = ended_at,
    updated_at = ended_at
  WHERE subagent_type = 'compaction'
    AND ended_at IS NOT NULL
    AND julianday(ended_at) < julianday(started_at)
`
).run();

// `updated_at` includes local bookkeeping (such as title/card-context
// backfills), so API card/list "last activity" must use the latest durable
// event instead. Eventless historical rows fall back to their lifecycle time.
const LAST_ACTIVITY_SQL = `COALESCE(
  (SELECT MAX(e.created_at) FROM events e WHERE e.session_id = s.id),
  s.ended_at,
  s.started_at
)`;

// Agent cards have the same distinction: lifecycle and metadata state updates
// are not a new CLI action. Resolve their activity from their own durable
// events, then retain a safe lifecycle fallback for imported legacy rows.
const AGENT_LAST_ACTIVITY_SQL = `COALESCE(
  (SELECT MAX(e.created_at) FROM events e WHERE e.agent_id = a.id),
  a.ended_at,
  a.started_at
)`;

// Shared compact-card context: both providers persist their two most recent
// distinct human turns (newline-separated). Claude fills that compact cache
// from its JSONL scanner; Codex's append-only user-message events are already
// durable. Main-agent task remains a safe fallback for historical data.
const CARD_PROMPT_PREVIEW_SQL = `COALESCE(
  NULLIF(s.card_prompt_preview, ''),
  CASE WHEN s.provider = 'codex' THEN (
    SELECT group_concat(prompt, char(10))
    FROM (
      SELECT prompt
      FROM (
        SELECT e.summary AS prompt, e.created_at, e.id
        FROM events e
        WHERE e.session_id = s.id
          AND e.event_type = 'codex_user_message'
          AND e.summary IS NOT NULL
          AND trim(e.summary) != ''
        ORDER BY e.created_at DESC, e.id DESC
        LIMIT 2
      ) latest_prompts
      ORDER BY created_at ASC, id ASC
    ) ordered_prompts
  ) END,
  NULLIF((
    SELECT main.task
    FROM agents main
    WHERE main.session_id = s.id
      AND main.type = 'main'
      AND main.task IS NOT NULL
      AND trim(main.task) != ''
    ORDER BY main.updated_at DESC
    LIMIT 1
  ), ''),
  (
    SELECT e.summary
    FROM events e
    WHERE e.session_id = s.id
      AND e.event_type = 'codex_user_message'
      AND e.summary IS NOT NULL
      AND trim(e.summary) != ''
    ORDER BY e.created_at DESC, e.id DESC
    LIMIT 1
  )
)`;

/** Bounded SQLite 3.46+ statistics maintenance; never fall back to a full ANALYZE. */
function optimizeQueryPlanner(connection = db) {
  try {
    const version = connection.prepare("SELECT sqlite_version() AS version").get().version;
    const [major, minor] = String(version).split(".").map(Number);
    if (
      !Number.isInteger(major) ||
      !Number.isInteger(minor) ||
      major < 3 ||
      (major === 3 && minor < 46)
    )
      return false;
    const started = performance.now();
    console.error(`[db] Optimizing query planner statistics (SQLite ${version})`);
    connection.pragma("optimize(0x10002)");
    console.error(
      `[db] Query planner statistics ready in ${Math.round(performance.now() - started)}ms`
    );
    return true;
  } catch (error) {
    console.warn("[db] query planner optimization skipped:", error?.message || error);
    return false;
  }
}

// All migrations/index creation have finished. Prepared statements below should
// be planned using the actual distribution of a populated history database.
optimizeQueryPlanner();

const TASK_EVENTS_SQL = `SELECT id, session_id, agent_id, event_type, tool_name, summary, created_at,
  CASE WHEN event_type IN ('TaskCreated', 'TaskCompleted') THEN data END AS data
  FROM events WHERE session_id = ? AND event_type IN (
    'TaskCreated', 'TaskCompleted', 'UserPromptSubmit', 'cursor_user_message',
    'Stop', 'SubagentStop', 'SessionEnd', 'Interrupted'
  ) ORDER BY created_at ASC, id ASC`;

// Publish the derived counter only after all event-table migrations. Failed
// initialization leaves the exact legacy COUNT available to every reader.
try {
  const started = Date.now();
  if (require("./lib/global-event-count").ensureGlobalEventCount(db))
    console.error(`[db] Global event count initialized in ${Date.now() - started}ms`);
} catch (error) {
  console.warn("[db] Global event counter unavailable; using COUNT:", error.message);
}

const stmts = {
  getSession: db.prepare("SELECT * FROM sessions WHERE id = ?"),
  listSessions: db.prepare(
    `SELECT s.*, COUNT(a.id) as agent_count, ${LAST_ACTIVITY_SQL} as last_activity,
            ${CARD_PROMPT_PREVIEW_SQL} AS prompt_preview
     FROM sessions s LEFT JOIN agents a ON a.session_id = s.id
     GROUP BY s.id ORDER BY last_activity DESC LIMIT ? OFFSET ?`
  ),
  listSessionsByStatus: db.prepare(
    `SELECT s.*, COUNT(a.id) as agent_count, ${LAST_ACTIVITY_SQL} as last_activity,
            ${CARD_PROMPT_PREVIEW_SQL} AS prompt_preview
     FROM sessions s LEFT JOIN agents a ON a.session_id = s.id
     WHERE s.status = ? GROUP BY s.id ORDER BY last_activity DESC LIMIT ? OFFSET ?`
  ),
  insertSession: db.prepare(
    "INSERT INTO sessions (id, name, status, cwd, model, started_at, updated_at, metadata) VALUES (?, ?, ?, ?, ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), ?)"
  ),
  insertCodexSession: db.prepare(
    "INSERT INTO sessions (id, name, status, cwd, model, provider, source, started_at, updated_at, metadata) VALUES (?, ?, ?, ?, ?, 'codex', ?, ?, ?, ?)"
  ),
  updateSession: db.prepare(
    "UPDATE sessions SET name = COALESCE(?, name), status = COALESCE(?, status), ended_at = COALESCE(?, ended_at), metadata = COALESCE(?, metadata), updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?"
  ),
  setSessionProvider: db.prepare(
    "UPDATE sessions SET provider = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?"
  ),
  reactivateSession: db.prepare(
    "UPDATE sessions SET status = 'active', ended_at = NULL, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?"
  ),
  // Updates session.model only when the new value differs from what's stored,
  // so the broadcast/refresh path stays quiet across the common no-op case.
  // Used by the hook ingestor to keep the displayed model in sync after the
  // user invokes /model mid-session.
  updateSessionModel: db.prepare(
    "UPDATE sessions SET model = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ? AND COALESCE(model, '') != ?"
  ),
  // Updates session.name only when the new value differs from what's stored.
  // Used by the hook ingestor / watchdog to keep the displayed session name in
  // sync with the transcript's title (set via /rename, `claude -n`, or the
  // auto-generated ai-title). No-op (zero changes) on the common unchanged
  // case so the broadcast path stays quiet.
  updateSessionName: db.prepare(
    "UPDATE sessions SET name = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ? AND COALESCE(name, '') != ?"
  ),
  // A compact, durable summary of the two newest real human turns. It is
  // intentionally not a transcript cache: full content stays in JSONL, while
  // cards can render useful context even after an import or server restart.
  // No-op on unchanged previews so the real-time path does not create needless
  // session_updated broadcasts.
  updateSessionCardPromptPreview: db.prepare(
    "UPDATE sessions SET card_prompt_preview = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ? AND COALESCE(card_prompt_preview, '') != ?"
  ),
  // One-shot writer for sessions.transcript_path. The NULL/'' guard makes
  // every subsequent hook event for the same session a SQL no-op, so the
  // periodic compaction sweep can read transcript_path off the row instead
  // of scanning events.
  setSessionTranscriptPath: db.prepare(
    "UPDATE sessions SET transcript_path = ? WHERE id = ? AND (transcript_path IS NULL OR transcript_path = '')"
  ),
  // First observed remote wins. A later hook must not silently rewrite the
  // repository identity that a client already used for cross-machine mapping.
  setSessionRepoRemoteUrl: db.prepare(
    "UPDATE sessions SET repo_remote_url = ? WHERE id = ? AND (repo_remote_url IS NULL OR repo_remote_url = '')"
  ),
  // Used only when an imported Codex snapshot is promoted to its matching live
  // rollout. The byte cursors move with it in codex-ingest before this pointer
  // changes, so a later watcher pass continues from the accounted offset.
  replaceSessionTranscriptPath: db.prepare("UPDATE sessions SET transcript_path = ? WHERE id = ?"),
  // Tag a session with the machine it was collected from (see remote-sync.js).
  // Remote-pulled sessions are stamped after the shared importer runs over the
  // per-source staging dir; local sessions keep the 'local' default.
  setSessionSource: db.prepare("UPDATE sessions SET source = ? WHERE id = ?"),
  // Distinct origins present in the data, for the Sessions source facet. Always
  // includes at least 'local' via the column default.
  distinctSessionSources: db.prepare(
    "SELECT DISTINCT source FROM sessions WHERE source IS NOT NULL AND source != '' ORDER BY source"
  ),
  distinctSessionProviders: db.prepare(
    "SELECT DISTINCT provider FROM sessions WHERE provider IS NOT NULL AND provider != '' ORDER BY provider"
  ),

  // ── Remote sources (SSH machines the dashboard pulls history from) ──────────
  listRemoteSources: db.prepare("SELECT * FROM remote_sources ORDER BY created_at ASC"),
  listEnabledRemoteSources: db.prepare(
    "SELECT * FROM remote_sources WHERE enabled = 1 ORDER BY created_at ASC"
  ),
  getRemoteSource: db.prepare("SELECT * FROM remote_sources WHERE id = ?"),
  insertRemoteSource: db.prepare(
    `INSERT INTO remote_sources (
       id, label, host, ssh_port, identity_file, remote_home, remote_codex_home, enabled
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ),
  updateRemoteSource: db.prepare(
    `UPDATE remote_sources SET
       label = COALESCE(?, label),
       host = COALESCE(?, host),
       ssh_port = ?,
       identity_file = ?,
       remote_home = ?,
       remote_codex_home = ?,
       enabled = COALESCE(?, enabled),
       updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
     WHERE id = ?`
  ),
  deleteRemoteSource: db.prepare("DELETE FROM remote_sources WHERE id = ?"),
  setRemoteSourceStatus: db.prepare(
    `UPDATE remote_sources SET status = ?, last_error = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?`
  ),
  // A source may serve only one provider. These individual states let the
  // stale-session sweep trust a fresh Codex mirror without leaving old Claude
  // sessions alive when the Claude half of that source has disappeared (and
  // vice versa). `status` remains the concise overall status shown in Settings.
  setRemoteSourceProviderStatus: db.prepare(
    `UPDATE remote_sources SET
       status = ?, last_error = ?, claude_status = ?, codex_status = ?,
       updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
     WHERE id = ?`
  ),
  setRemoteSourceSyncResult: db.prepare(
    `UPDATE remote_sources SET
       status = ?, last_error = ?, last_sync_at = ?, last_sync_counts = ?,
       claude_status = ?, codex_status = ?,
       updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
     WHERE id = ?`
  ),

  getAgent: db.prepare("SELECT * FROM agents WHERE id = ?"),
  listAgents: db.prepare(
    `SELECT a.*, ${AGENT_LAST_ACTIVITY_SQL} AS last_activity
     FROM agents a ORDER BY last_activity DESC LIMIT ? OFFSET ?`
  ),
  listAgentsBySession: db.prepare(
    `SELECT a.*, ${AGENT_LAST_ACTIVITY_SQL} AS last_activity
     FROM agents a WHERE a.session_id = ? ORDER BY last_activity DESC`
  ),
  listAgentsByStatus: db.prepare(
    `SELECT a.*, ${AGENT_LAST_ACTIVITY_SQL} AS last_activity
     FROM agents a WHERE a.status = ? ORDER BY last_activity DESC LIMIT ? OFFSET ?`
  ),
  insertAgent: db.prepare(
    "INSERT INTO agents (id, session_id, name, type, subagent_type, status, task, started_at, updated_at, parent_agent_id, metadata) VALUES (?, ?, ?, ?, ?, ?, ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), ?, ?)"
  ),
  updateAgent: db.prepare(
    "UPDATE agents SET name = COALESCE(?, name), status = COALESCE(?, status), task = COALESCE(?, task), current_tool = ?, ended_at = COALESCE(?, ended_at), metadata = COALESCE(?, metadata), updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?"
  ),
  reactivateAgent: db.prepare(
    "UPDATE agents SET status = 'working', ended_at = NULL, current_tool = NULL, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?"
  ),
  // Repoint a subagent at its true spawner. Used by reconcileSubagentParents to
  // fix nested subagents that were inserted flat under the main agent (hook and
  // JSONL ingestion can't know the spawner from a single file). Authoritative
  // parent comes from the spawner transcript's Task tool_result (agentId).
  setAgentParent: db.prepare(
    "UPDATE agents SET parent_agent_id = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?"
  ),
  // Awaiting-input state. Stamping awaiting_input_since marks the row as
  // "waiting" for user attention without touching the underlying status
  // enum (kept stable for legacy CHECK constraints and aggregations).
  // awaiting_reason records WHY ('notification' | 'stop' | 'session_start' |
  // 'interrupted'), and is cleared back to NULL alongside the timestamp.
  setSessionAwaitingInput: db.prepare(
    "UPDATE sessions SET awaiting_input_since = ?, awaiting_reason = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?"
  ),
  clearSessionAwaitingInput: db.prepare(
    "UPDATE sessions SET awaiting_input_since = NULL, awaiting_reason = NULL, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ? AND awaiting_input_since IS NOT NULL"
  ),
  setAgentAwaitingInput: db.prepare(
    "UPDATE agents SET awaiting_input_since = ?, awaiting_reason = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?"
  ),
  clearAgentAwaitingInput: db.prepare(
    "UPDATE agents SET awaiting_input_since = NULL, awaiting_reason = NULL, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ? AND awaiting_input_since IS NOT NULL"
  ),
  clearSessionAgentsAwaitingInput: db.prepare(
    "UPDATE agents SET awaiting_input_since = NULL, awaiting_reason = NULL, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE session_id = ? AND awaiting_input_since IS NOT NULL"
  ),
  // Find the deepest currently-working subagent in a session using a recursive CTE.
  // Used to infer which agent is spawning a new subagent when hook events don't
  // carry an explicit agent ID. Returns the most recently created deepest agent.
  findDeepestWorkingAgent: db.prepare(`
    WITH RECURSIVE agent_depth AS (
      SELECT id, parent_agent_id, 0 as depth
      FROM agents
      WHERE session_id = ? AND parent_agent_id IS NULL
      UNION ALL
      SELECT a.id, a.parent_agent_id, ad.depth + 1
      FROM agents a
      JOIN agent_depth ad ON a.parent_agent_id = ad.id
      WHERE a.session_id = ?
    )
    SELECT ad.id, ad.depth
    FROM agent_depth ad
    JOIN agents a ON a.id = ad.id
    WHERE a.status = 'working' AND a.type = 'subagent'
    ORDER BY ad.depth DESC, a.started_at DESC
    LIMIT 1
  `),

  touchSession: db.prepare(
    "UPDATE sessions SET updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?"
  ),
  // Metadata-only transcript synchronization may update names, models, and card previews, but it
  // is not proof that the remote session is alive. Restore the activity clock after those writes
  // so inactivity alerts continue to measure real hook activity.
  restoreSessionUpdatedAt: db.prepare(
    "UPDATE sessions SET updated_at = ? WHERE id = ? AND updated_at IS NOT ?"
  ),
  // A healthy remote provider is excluded: its mirror reconciliation owns
  // state, and import cadence is not remote activity. Claude and Codex may be
  // independently present on one SSH source, so use the matching provider
  // state when it exists and fall back to the legacy source-wide status for
  // rows created before provider-aware remote sync. A stuck or failed provider
  // falls through to the ordinary stale rule instead of leaving cards waiting.
  findStaleSessions: db.prepare(
    `SELECT s.id FROM sessions s
     LEFT JOIN remote_sources rs ON rs.id = s.source
     WHERE s.status = 'active' AND s.id != ?
       AND s.updated_at < strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-' || ? || ' minutes')
       AND (
         s.source = 'local'
         OR s.source IS NULL
         OR rs.id IS NULL
         OR (
           COALESCE(s.provider, 'claude') = 'codex'
           AND (
             COALESCE(rs.codex_status, rs.status) IN ('error', 'unavailable')
             OR (
               COALESCE(rs.codex_status, rs.status) = 'syncing'
               AND rs.updated_at < strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-' || ? || ' minutes')
             )
           )
         )
         OR (
           COALESCE(s.provider, 'claude') != 'codex'
           AND (
             COALESCE(rs.claude_status, rs.status) IN ('error', 'unavailable')
             OR (
               COALESCE(rs.claude_status, rs.status) = 'syncing'
               AND rs.updated_at < strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-' || ? || ' minutes')
             )
           )
         )
       )`
  ),

  insertEvent: db.prepare(
    "INSERT INTO events (session_id, agent_id, event_type, tool_name, summary, data, created_at) VALUES (?, ?, ?, ?, ?, ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))"
  ),
  insertEventAt: db.prepare(
    "INSERT INTO events (session_id, agent_id, event_type, tool_name, summary, data, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)"
  ),
  listEvents: db.prepare("SELECT * FROM events ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?"),
  listEventsBySession: db.prepare(
    "SELECT * FROM events WHERE session_id = ? ORDER BY created_at DESC, id DESC"
  ),
  // Task progress reads `data` only from TaskCreated / TaskCompleted rows;
  // lifecycle rows act purely as owner boundaries (see observationFromEvent
  // in lib/task-progress.js). Lifecycle payloads can carry tens of KB each
  // (background_tasks, last_assistant_message), so return them as NULL
  // instead of shipping and parsing them on every list call.
  listTaskEventsBySession: db.prepare(TASK_EVENTS_SQL),
  // Codex rollout lifecycle reconciliation reads only the terminal/current
  // turn markers, never the high-volume tool/result records.
  getLatestCodexLifecycleEvent: db.prepare(
    `SELECT event_type FROM events
     WHERE session_id = ? AND event_type IN ('codex_task_complete', 'codex_turn_aborted',
       'codex_task_started', 'codex_user_message')
     ORDER BY id DESC LIMIT 1`
  ),
  countEvents: db.prepare("SELECT COUNT(*) as count FROM events"),
  countEventsSince: db.prepare("SELECT COUNT(*) as count FROM events WHERE created_at >= ?"),

  stats: db.prepare(require("./lib/scoped-stats").GLOBAL_STATS_SQL),
  agentStatusCounts: db.prepare("SELECT status, COUNT(*) as count FROM agents GROUP BY status"),
  sessionStatusCounts: db.prepare("SELECT status, COUNT(*) as count FROM sessions GROUP BY status"),

  // Legacy additive upsert. Targets the standard/global/standard bucket; kept
  // for backward compatibility with any caller using the original 6-arg shape.
  upsertTokenUsage: db.prepare(`
    INSERT INTO token_usage (session_id, model, speed, inference_geo, service_tier, context_size,
                             input_tokens, output_tokens, cache_read_tokens, cache_write_tokens)
    VALUES (?, ?, 'standard', 'global', 'standard', 'short', ?, ?, ?, ?)
    ON CONFLICT(session_id, model, speed, inference_geo, service_tier, context_size) DO UPDATE SET
      input_tokens = input_tokens + excluded.input_tokens,
      output_tokens = output_tokens + excluded.output_tokens,
      cache_read_tokens = cache_read_tokens + excluded.cache_read_tokens,
      cache_write_tokens = cache_write_tokens + excluded.cache_write_tokens
  `),
  // Replace a bucket's totals with the latest full re-parse, keeping the
  // effective total (`live + baseline`) a monotonic HIGH-WATER MARK: it never
  // decreases, but it also never inflates past the largest value ever seen.
  //
  //   baseline := max(old_live + old_baseline - new_live, 0)
  //   live     := new_live
  //   ⇒ effective = new_live + baseline = max(old_effective, new_live)
  //
  // Why not the old `baseline += old_live` on any decrease: two writers hit the
  // same (session, model, …) bucket with DIFFERENT scopes — the live hook writer
  // stores main-transcript-only tokens (server/routes/hooks.js), while
  // importSession stores main+subagents combined (combineSessionTokens). Every
  // time the smaller write followed the larger, the old formula mistook it for a
  // compaction and ADDED the current value into baseline, so a long-lived,
  // frequently-reswept session accumulated a baseline many times its real usage
  // (a 26-day/80-repo session reached ~11× — its transcript proved 774M
  // cache-read while baseline claimed 8.5B). Transcripts are append-only, so a
  // full re-parse always sees the complete total; the high-water mark preserves
  // the true max across writer-scope noise and re-imports without ever
  // double-counting. Args, in order:
  //   session_id, model, speed, inference_geo, service_tier,
  //   input, output, cache_read, cache_write, cache_write_1h,
  //   web_search, web_fetch, code_execution
  replaceTokenUsage: db.prepare(`
    INSERT INTO token_usage (session_id, model, speed, inference_geo, service_tier, context_size,
                             input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cache_write_1h_tokens,
                             web_search_requests, web_fetch_requests, code_execution_requests,
                             baseline_input, baseline_output, baseline_cache_read, baseline_cache_write, baseline_cache_write_1h,
                             baseline_web_search, baseline_web_fetch, baseline_code_execution)
    VALUES (?, ?, ?, ?, ?, 'short', ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 0, 0, 0, 0, 0, 0)
    ON CONFLICT(session_id, model, speed, inference_geo, service_tier, context_size) DO UPDATE SET
      baseline_input = MAX(input_tokens + baseline_input - excluded.input_tokens, 0),
      baseline_output = MAX(output_tokens + baseline_output - excluded.output_tokens, 0),
      baseline_cache_read = MAX(cache_read_tokens + baseline_cache_read - excluded.cache_read_tokens, 0),
      baseline_cache_write = MAX(cache_write_tokens + baseline_cache_write - excluded.cache_write_tokens, 0),
      baseline_cache_write_1h = MAX(cache_write_1h_tokens + baseline_cache_write_1h - excluded.cache_write_1h_tokens, 0),
      baseline_web_search = MAX(web_search_requests + baseline_web_search - excluded.web_search_requests, 0),
      baseline_web_fetch = MAX(web_fetch_requests + baseline_web_fetch - excluded.web_fetch_requests, 0),
      baseline_code_execution = MAX(code_execution_requests + baseline_code_execution - excluded.code_execution_requests, 0),
      input_tokens = excluded.input_tokens,
      output_tokens = excluded.output_tokens,
      cache_read_tokens = excluded.cache_read_tokens,
      cache_write_tokens = excluded.cache_write_tokens,
      cache_write_1h_tokens = excluded.cache_write_1h_tokens,
      web_search_requests = excluded.web_search_requests,
      web_fetch_requests = excluded.web_fetch_requests,
      code_execution_requests = excluded.code_execution_requests
  `),

  // Repair variant of replaceTokenUsage: writes the given totals as the full
  // truth and ZEROES the compaction baselines instead of folding a decrease
  // into them. The high-water-mark fold above is correct for append-only
  // transcripts, but it also preserves historical over-counts forever — a
  // parser fix that lowers a session's re-derived totals gets silently folded
  // back in. Used by `import-history.js --reconcile-tokens --reset-baselines`
  // when the transcript was fully re-parsed, so the new reading IS the total.
  resetTokenUsage: db.prepare(`
    INSERT INTO token_usage (session_id, model, speed, inference_geo, service_tier, context_size,
                             input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cache_write_1h_tokens,
                             web_search_requests, web_fetch_requests, code_execution_requests,
                             baseline_input, baseline_output, baseline_cache_read, baseline_cache_write, baseline_cache_write_1h,
                             baseline_web_search, baseline_web_fetch, baseline_code_execution)
    VALUES (?, ?, ?, ?, ?, 'short', ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 0, 0, 0, 0, 0, 0)
    ON CONFLICT(session_id, model, speed, inference_geo, service_tier, context_size) DO UPDATE SET
      input_tokens = excluded.input_tokens,
      output_tokens = excluded.output_tokens,
      cache_read_tokens = excluded.cache_read_tokens,
      cache_write_tokens = excluded.cache_write_tokens,
      cache_write_1h_tokens = excluded.cache_write_1h_tokens,
      web_search_requests = excluded.web_search_requests,
      web_fetch_requests = excluded.web_fetch_requests,
      code_execution_requests = excluded.code_execution_requests,
      baseline_input = 0,
      baseline_output = 0,
      baseline_cache_read = 0,
      baseline_cache_write = 0,
      baseline_cache_write_1h = 0,
      baseline_web_search = 0,
      baseline_web_fetch = 0,
      baseline_code_execution = 0
  `),
  upsertCursorTurnUsage: db.prepare(`
    INSERT INTO cursor_turn_usage (
      generation_id, session_id, model, speed,
      input_tokens, output_tokens, cache_read_tokens, cache_write_tokens
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(generation_id) DO UPDATE SET
      session_id = excluded.session_id,
      model = excluded.model,
      speed = excluded.speed,
      input_tokens = excluded.input_tokens,
      output_tokens = excluded.output_tokens,
      cache_read_tokens = excluded.cache_read_tokens,
      cache_write_tokens = excluded.cache_write_tokens,
      updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  `),
  sumCursorTurnUsage: db.prepare(`
    SELECT model, speed,
      SUM(input_tokens) AS input_tokens,
      SUM(output_tokens) AS output_tokens,
      SUM(cache_read_tokens) AS cache_read_tokens,
      SUM(cache_write_tokens) AS cache_write_tokens
    FROM cursor_turn_usage WHERE session_id = ? GROUP BY model, speed
  `),
  getCursorTurn: db.prepare(`
    SELECT session_id, model, speed, input_tokens, output_tokens,
      cache_read_tokens, cache_write_tokens
    FROM cursor_turn_usage WHERE generation_id = ?
  `),
  getCursorEventModel: db.prepare(`
    SELECT COALESCE(json_extract(data, '$.model_id'), json_extract(data, '$.model')) AS model
    FROM events
    WHERE session_id = ? AND json_valid(data) = 1
      AND json_extract(data, '$.generation_id') = ?
      AND LOWER(COALESCE(json_extract(data, '$.model_id'), json_extract(data, '$.model'), ''))
        NOT IN ('', 'default', 'auto', 'unknown')
    ORDER BY id DESC LIMIT 1
  `),
  getLatestCursorSessionModel: db.prepare(`
    SELECT model FROM cursor_turn_usage
    WHERE session_id = ? AND LOWER(model) NOT IN ('', 'default', 'auto', 'unknown')
    ORDER BY updated_at DESC LIMIT 1
  `),
  deleteTokenUsageBucket: db.prepare(`
    DELETE FROM token_usage
    WHERE session_id = ? AND model = ? AND speed = ?
      AND inference_geo = 'global' AND service_tier = 'standard' AND context_size = 'short'
  `),
  // Incremental Codex counter deltas. Unlike the full Claude re-parser, Codex
  // rollouts expose an authoritative per-request delta, so we only ever add a
  // newly observed request to its model/tier/context-size bucket.
  upsertCodexTokenDelta: db.prepare(`
    INSERT INTO token_usage (
      session_id, model, speed, inference_geo, service_tier, context_size,
      input_tokens, output_tokens, cache_read_tokens, cache_write_tokens
    ) VALUES (?, ?, ?, 'global', 'standard', ?, ?, ?, ?, ?)
    ON CONFLICT(session_id, model, speed, inference_geo, service_tier, context_size) DO UPDATE SET
      input_tokens = input_tokens + excluded.input_tokens,
      output_tokens = output_tokens + excluded.output_tokens,
      cache_read_tokens = cache_read_tokens + excluded.cache_read_tokens,
      cache_write_tokens = cache_write_tokens + excluded.cache_write_tokens
  `),
  getCodexIngestState: db.prepare("SELECT * FROM codex_ingest_state WHERE transcript_path = ?"),
  upsertCodexIngestState: db.prepare(`
    INSERT INTO codex_ingest_state (
      transcript_path, session_id, byte_offset, remainder,
      input_tokens, cached_input_tokens, cache_write_input_tokens,
      output_tokens, reasoning_output_tokens, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    ON CONFLICT(transcript_path) DO UPDATE SET
      session_id = excluded.session_id,
      byte_offset = excluded.byte_offset,
      remainder = excluded.remainder,
      input_tokens = excluded.input_tokens,
      cached_input_tokens = excluded.cached_input_tokens,
      cache_write_input_tokens = excluded.cache_write_input_tokens,
      output_tokens = excluded.output_tokens,
      reasoning_output_tokens = excluded.reasoning_output_tokens,
      updated_at = excluded.updated_at
  `),
  getCodexToolIngestState: db.prepare(
    "SELECT * FROM codex_tool_ingest_state WHERE transcript_path = ?"
  ),
  upsertCodexToolIngestState: db.prepare(`
    INSERT INTO codex_tool_ingest_state (transcript_path, session_id, byte_offset, updated_at)
    VALUES (?, ?, ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    ON CONFLICT(transcript_path) DO UPDATE SET
      session_id = excluded.session_id,
      byte_offset = excluded.byte_offset,
      updated_at = excluded.updated_at
  `),
  getTokenTotals: db.prepare(`
    SELECT
      COALESCE(SUM(input_tokens + baseline_input), 0) as total_input,
      COALESCE(SUM(output_tokens + baseline_output), 0) as total_output,
      COALESCE(SUM(cache_read_tokens + baseline_cache_read), 0) as total_cache_read,
      COALESCE(SUM(cache_write_tokens + baseline_cache_write), 0) as total_cache_write,
      COALESCE(SUM(cache_write_1h_tokens + baseline_cache_write_1h), 0) as total_cache_write_1h,
      COALESCE(SUM(web_search_requests + baseline_web_search), 0) as total_web_search,
      COALESCE(SUM(web_fetch_requests + baseline_web_fetch), 0) as total_web_fetch,
      COALESCE(SUM(code_execution_requests + baseline_code_execution), 0) as total_code_execution
    FROM token_usage
  `),
  getTokensBySession: db.prepare(
    `SELECT model, speed, inference_geo, service_tier, context_size,
      input_tokens + baseline_input as input_tokens,
      output_tokens + baseline_output as output_tokens,
      cache_read_tokens + baseline_cache_read as cache_read_tokens,
      cache_write_tokens + baseline_cache_write as cache_write_tokens,
      cache_write_1h_tokens + baseline_cache_write_1h as cache_write_1h_tokens,
      web_search_requests + baseline_web_search as web_search_requests,
      web_fetch_requests + baseline_web_fetch as web_fetch_requests,
      code_execution_requests + baseline_code_execution as code_execution_requests
    FROM token_usage WHERE session_id = ?`
  ),

  // Model pricing
  listPricing: db.prepare("SELECT * FROM model_pricing ORDER BY display_name ASC"),
  getPricing: db.prepare("SELECT * FROM model_pricing WHERE model_pattern = ?"),
  upsertPricing: db.prepare(`
    INSERT INTO model_pricing (model_pattern, display_name, input_per_mtok, output_per_mtok, cache_read_per_mtok, cache_write_per_mtok, cache_write_1h_per_mtok, fast_input_per_mtok, fast_output_per_mtok, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    ON CONFLICT(model_pattern) DO UPDATE SET
      display_name = excluded.display_name,
      input_per_mtok = excluded.input_per_mtok,
      output_per_mtok = excluded.output_per_mtok,
      cache_read_per_mtok = excluded.cache_read_per_mtok,
      cache_write_per_mtok = excluded.cache_write_per_mtok,
      cache_write_1h_per_mtok = excluded.cache_write_1h_per_mtok,
      fast_input_per_mtok = excluded.fast_input_per_mtok,
      fast_output_per_mtok = excluded.fast_output_per_mtok,
      updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  `),
  // Update ONLY the time-limited introductory rates for an existing row. Kept
  // separate from upsertPricing so a standard-rate edit never touches intro
  // columns (and vice versa): the PUT route calls this only when the caller
  // actually sends intro fields, so legacy callers that omit them preserve any
  // promo untouched. intro_until = NULL clears the promo (row reverts to
  // standard rates at all dates). This is fully generic — any model pattern can
  // carry a promo window, not just Sonnet 5.
  setIntroPricing: db.prepare(`
    UPDATE model_pricing SET
      intro_input_per_mtok = ?,
      intro_output_per_mtok = ?,
      intro_cache_read_per_mtok = ?,
      intro_cache_write_per_mtok = ?,
      intro_cache_write_1h_per_mtok = ?,
      intro_until = ?,
      updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
    WHERE model_pattern = ?
  `),
  deletePricing: db.prepare("DELETE FROM model_pricing WHERE model_pattern = ?"),
  // ORDER BY length DESC picks the MOST SPECIFIC matching pattern, mirroring
  // calculateCost() in routes/pricing.js. Patterns overlap by design —
  // "claude-fable-5-1" matches both `claude-fable-5-1%` and `claude-fable-5%`,
  // and the two differ on cache reads ($0.25 vs $1) — so a bare LIMIT 1 with no
  // ordering could return either row and silently bill 5.1 at the 5 rate.
  matchPricing: db.prepare(
    `SELECT * FROM model_pricing
      WHERE ? LIKE REPLACE(model_pattern, '%', '%')
      ORDER BY LENGTH(model_pattern) DESC
      LIMIT 1`
  ),
  // GPT / Codex pricing
  listGptPricing: db.prepare("SELECT * FROM gpt_model_pricing ORDER BY display_name ASC"),
  getGptPricing: db.prepare("SELECT * FROM gpt_model_pricing WHERE model_pattern = ?"),
  upsertGptPricing: db.prepare(`
    INSERT INTO gpt_model_pricing (
      model_pattern, display_name,
      short_input_per_mtok, short_cached_input_per_mtok, short_cache_write_per_mtok, short_output_per_mtok,
      long_input_per_mtok, long_cached_input_per_mtok, long_cache_write_per_mtok, long_output_per_mtok,
      fast_input_per_mtok, fast_cached_input_per_mtok, fast_cache_write_per_mtok, fast_output_per_mtok, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    ON CONFLICT(model_pattern) DO UPDATE SET
      display_name = excluded.display_name,
      short_input_per_mtok = excluded.short_input_per_mtok,
      short_cached_input_per_mtok = excluded.short_cached_input_per_mtok,
      short_cache_write_per_mtok = excluded.short_cache_write_per_mtok,
      short_output_per_mtok = excluded.short_output_per_mtok,
      long_input_per_mtok = excluded.long_input_per_mtok,
      long_cached_input_per_mtok = excluded.long_cached_input_per_mtok,
      long_cache_write_per_mtok = excluded.long_cache_write_per_mtok,
      long_output_per_mtok = excluded.long_output_per_mtok,
      fast_input_per_mtok = excluded.fast_input_per_mtok,
      fast_cached_input_per_mtok = excluded.fast_cached_input_per_mtok,
      fast_cache_write_per_mtok = excluded.fast_cache_write_per_mtok,
      fast_output_per_mtok = excluded.fast_output_per_mtok,
      updated_at = excluded.updated_at
  `),
  setGptFastLongPricing: db.prepare(`UPDATE gpt_model_pricing SET
    ${GPT_FAST_LONG_FIELDS.map((field) => `${field} = ?`).join(", ")} WHERE model_pattern = ?`),
  deleteGptPricing: db.prepare("DELETE FROM gpt_model_pricing WHERE model_pattern = ?"),
  // Cursor pricing uses the four columns published by Cursor for both native
  // and routed third-party models.
  listCursorPricing: db.prepare("SELECT * FROM cursor_model_pricing ORDER BY display_name ASC"),
  getCursorPricing: db.prepare("SELECT * FROM cursor_model_pricing WHERE model_pattern = ?"),
  upsertCursorPricing: db.prepare(`
    INSERT INTO cursor_model_pricing
      (model_pattern, display_name, input_per_mtok, cache_write_per_mtok, cache_read_per_mtok, output_per_mtok, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    ON CONFLICT(model_pattern) DO UPDATE SET
      display_name = excluded.display_name,
      input_per_mtok = excluded.input_per_mtok,
      cache_write_per_mtok = excluded.cache_write_per_mtok,
      cache_read_per_mtok = excluded.cache_read_per_mtok,
      output_per_mtok = excluded.output_per_mtok,
      updated_at = excluded.updated_at
  `),
  deleteCursorPricing: db.prepare("DELETE FROM cursor_model_pricing WHERE model_pattern = ?"),
  toolUsageCounts: db.prepare(`
    SELECT tool_name, COUNT(*) as count
    FROM events
    WHERE tool_name IS NOT NULL
    GROUP BY tool_name
    ORDER BY count DESC
    LIMIT 20
  `),
  // Accept a timezone modifier (e.g. '-420 minutes') so GROUP BY uses local dates
  dailyEventCounts: db.prepare(`
    SELECT DATE(created_at, ?) as date, COUNT(*) as count
    FROM events
    WHERE created_at >= DATE('now', '-365 days')
    GROUP BY 1
    ORDER BY date ASC
  `),
  dailySessionCounts: db.prepare(`
    SELECT DATE(started_at, ?) as date, COUNT(*) as count
    FROM sessions
    WHERE started_at >= DATE('now', '-365 days')
    GROUP BY 1
    ORDER BY date ASC
  `),
  agentTypeDistribution: db.prepare(`
    SELECT subagent_type, COUNT(*) as count
    FROM agents
    WHERE type = 'subagent' AND subagent_type IS NOT NULL
    GROUP BY subagent_type
    ORDER BY count DESC
  `),
  totalSubagentCount: db.prepare("SELECT COUNT(*) as count FROM agents WHERE type = 'subagent'"),
  eventTypeCounts: db.prepare(`
    SELECT event_type, COUNT(*) as count
    FROM events
    GROUP BY event_type
    ORDER BY count DESC
  `),
  avgEventsPerSession: db.prepare(`
    SELECT ROUND(CAST(COUNT(*) AS REAL) / MAX(1, (SELECT COUNT(*) FROM sessions)), 1) as avg
    FROM events
  `),

  // Per-session aggregations powering the SessionOverview panel.
  sessionEventCount: db.prepare("SELECT COUNT(*) as count FROM events WHERE session_id = ?"),
  sessionEventTypeCounts: db.prepare(`
    SELECT event_type, COUNT(*) as count
    FROM events
    WHERE session_id = ?
    GROUP BY event_type
    ORDER BY count DESC
  `),
  sessionToolUsageCounts: db.prepare(`
    SELECT tool_name, COUNT(*) as count
    FROM events
    WHERE session_id = ? AND tool_name IS NOT NULL
    GROUP BY tool_name
    ORDER BY count DESC
    LIMIT 15
  `),
  // Errors are surfaced via a couple of conventions: event_type containing
  // "error" (case-insensitive) OR a summary prefixed with "Error" / "Failed".
  // We accept both so legacy and current hook conventions both count.
  sessionErrorCount: db.prepare(`
    SELECT COUNT(*) as count
    FROM events
    WHERE session_id = ?
      AND (
        LOWER(event_type) LIKE '%error%'
        OR LOWER(event_type) LIKE '%failed%'
        OR LOWER(summary) LIKE 'error%'
        OR LOWER(summary) LIKE 'failed%'
      )
  `),
  sessionEventTimeRange: db.prepare(`
    SELECT MIN(created_at) as first_at, MAX(created_at) as last_at
    FROM events
    WHERE session_id = ?
  `),
  sessionAgentTypeCounts: db.prepare(`
    SELECT
      COALESCE(subagent_type, 'unknown') as subagent_type,
      COUNT(*) as count
    FROM agents
    WHERE session_id = ? AND type = 'subagent'
    GROUP BY COALESCE(subagent_type, 'unknown')
    ORDER BY count DESC
  `),
  sessionAgentStatusCounts: db.prepare(`
    SELECT status, COUNT(*) as count
    FROM agents
    WHERE session_id = ?
    GROUP BY status
  `),
  sessionTokenTotals: db.prepare(`
    SELECT
      COALESCE(SUM(input_tokens), 0) as input_tokens,
      COALESCE(SUM(output_tokens), 0) as output_tokens,
      COALESCE(SUM(cache_read_tokens), 0) as cache_read_tokens,
      COALESCE(SUM(cache_write_tokens), 0) as cache_write_tokens
    FROM token_usage
    WHERE session_id = ?
  `),

  // ── Alerting engine ───────────────────────────────────────────────────────
  listAlertRules: db.prepare("SELECT * FROM alert_rules ORDER BY created_at DESC"),
  listEnabledAlertRules: db.prepare("SELECT * FROM alert_rules WHERE enabled = 1"),
  getAlertRule: db.prepare("SELECT * FROM alert_rules WHERE id = ?"),
  insertAlertRule: db.prepare(
    "INSERT INTO alert_rules (id, name, rule_type, config, enabled, cooldown_seconds) VALUES (?, ?, ?, ?, ?, ?)"
  ),
  updateAlertRule: db.prepare(
    "UPDATE alert_rules SET name = COALESCE(?, name), config = COALESCE(?, config), enabled = COALESCE(?, enabled), cooldown_seconds = COALESCE(?, cooldown_seconds), updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?"
  ),
  deleteAlertRule: db.prepare("DELETE FROM alert_rules WHERE id = ?"),

  // Cost budgets (see the cost_budgets table) — CRUD used by routes/budgets.js.
  listCostBudgets: db.prepare("SELECT * FROM cost_budgets ORDER BY created_at DESC"),
  getCostBudget: db.prepare("SELECT * FROM cost_budgets WHERE id = ?"),
  insertCostBudget: db.prepare(
    "INSERT INTO cost_budgets (id, name, scope_type, scope_value, period, limit_usd, warn_at_percent, enabled) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
  ),
  updateCostBudget: db.prepare(
    "UPDATE cost_budgets SET name = COALESCE(?, name), scope_type = COALESCE(?, scope_type), scope_value = ?, period = COALESCE(?, period), limit_usd = COALESCE(?, limit_usd), warn_at_percent = COALESCE(?, warn_at_percent), enabled = COALESCE(?, enabled), updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?"
  ),
  deleteCostBudget: db.prepare("DELETE FROM cost_budgets WHERE id = ?"),

  insertAlertEvent: db.prepare(
    "INSERT INTO alert_events (rule_id, rule_name, rule_type, session_id, agent_id, message, details) VALUES (?, ?, ?, ?, ?, ?, ?)"
  ),
  getAlertEvent: db.prepare("SELECT * FROM alert_events WHERE id = ?"),
  listAlertEvents: db.prepare(
    "SELECT * FROM alert_events ORDER BY triggered_at DESC, id DESC LIMIT ? OFFSET ?"
  ),
  listUnackedAlertEvents: db.prepare(
    "SELECT * FROM alert_events WHERE acknowledged_at IS NULL ORDER BY triggered_at DESC, id DESC LIMIT ? OFFSET ?"
  ),
  countAlertEvents: db.prepare("SELECT COUNT(*) as count FROM alert_events"),
  countUnackedAlertEvents: db.prepare(
    "SELECT COUNT(*) as count FROM alert_events WHERE acknowledged_at IS NULL"
  ),
  ackAlertEvent: db.prepare(
    "UPDATE alert_events SET acknowledged_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ? AND acknowledged_at IS NULL"
  ),
  ackAllAlertEvents: db.prepare(
    "UPDATE alert_events SET acknowledged_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE acknowledged_at IS NULL"
  ),
  // Cooldown lookup: most recent firing of a rule for a given scope (session,
  // or session+agent for per-agent rules). COALESCE folds NULL scopes to ''.
  lastAlertFor: db.prepare(
    `SELECT triggered_at FROM alert_events
     WHERE rule_id = ? AND COALESCE(session_id, '') = COALESCE(?, '') AND COALESCE(agent_id, '') = COALESCE(?, '')
     ORDER BY triggered_at DESC, id DESC LIMIT 1`
  ),

  // ── Webhook delivery ──────────────────────────────────────────────────────
  listWebhookTargets: db.prepare("SELECT * FROM webhook_targets ORDER BY created_at DESC"),
  listEnabledWebhookTargets: db.prepare("SELECT * FROM webhook_targets WHERE enabled = 1"),
  getWebhookTarget: db.prepare("SELECT * FROM webhook_targets WHERE id = ?"),
  insertWebhookTarget: db.prepare(
    "INSERT INTO webhook_targets (id, name, type, url, enabled, secret, headers, rule_ids, config) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"
  ),
  // Partial update: COALESCE keeps the existing value when a column arg is
  // NULL. url/secret/headers/rule_ids/config are nullable *values*, so they use
  // a companion "_set" flag arg to distinguish "leave alone" from "clear".
  updateWebhookTarget: db.prepare(
    `UPDATE webhook_targets SET
       name = COALESCE(?, name),
       url = COALESCE(?, url),
       enabled = COALESCE(?, enabled),
       secret = CASE WHEN ? = 1 THEN ? ELSE secret END,
       headers = CASE WHEN ? = 1 THEN ? ELSE headers END,
       rule_ids = CASE WHEN ? = 1 THEN ? ELSE rule_ids END,
       config = CASE WHEN ? = 1 THEN ? ELSE config END,
       updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
     WHERE id = ?`
  ),
  deleteWebhookTarget: db.prepare("DELETE FROM webhook_targets WHERE id = ?"),

  insertWebhookDelivery: db.prepare(
    "INSERT INTO webhook_deliveries (target_id, target_name, target_type, alert_id, status, status_code, attempts, error) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
  ),
  listWebhookDeliveriesForTarget: db.prepare(
    "SELECT * FROM webhook_deliveries WHERE target_id = ? ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?"
  ),
  lastWebhookDeliveryForTarget: db.prepare(
    "SELECT * FROM webhook_deliveries WHERE target_id = ? ORDER BY created_at DESC, id DESC LIMIT 1"
  ),
  // Keep the delivery log bounded — prune everything older than the newest
  // 2000 rows after each insert (cheap with the created_at index).
  pruneWebhookDeliveries: db.prepare(
    `DELETE FROM webhook_deliveries WHERE id NOT IN (
       SELECT id FROM webhook_deliveries ORDER BY created_at DESC, id DESC LIMIT 2000
     )`
  ),

  // ── Workflow-tool runs ────────────────────────────────────────────────────
  // Upsert keyed by run_id. started_at and created_at are written only on first
  // insert (COALESCE keeps the existing launch time across a running→completed
  // transition); every other field reflects the latest journal/scan.
  upsertWorkflow: db.prepare(
    `INSERT INTO workflows
       (run_id, session_id, task_id, name, status, default_model, started_at, ended_at,
        duration_ms, agent_count, total_tokens, total_tool_calls, phases, progress,
        script_path, journal_path, source, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
             strftime('%Y-%m-%dT%H:%M:%fZ','now'), strftime('%Y-%m-%dT%H:%M:%fZ','now'))
     ON CONFLICT(run_id) DO UPDATE SET
       session_id = excluded.session_id,
       task_id = COALESCE(excluded.task_id, workflows.task_id),
       name = COALESCE(excluded.name, workflows.name),
       status = excluded.status,
       default_model = COALESCE(excluded.default_model, workflows.default_model),
       started_at = COALESCE(workflows.started_at, excluded.started_at),
       ended_at = excluded.ended_at,
       duration_ms = excluded.duration_ms,
       agent_count = excluded.agent_count,
       total_tokens = excluded.total_tokens,
       total_tool_calls = excluded.total_tool_calls,
       phases = COALESCE(excluded.phases, workflows.phases),
       progress = COALESCE(excluded.progress, workflows.progress),
       script_path = COALESCE(excluded.script_path, workflows.script_path),
       journal_path = COALESCE(excluded.journal_path, workflows.journal_path),
       source = excluded.source,
       updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')`
  ),
  getWorkflow: db.prepare("SELECT * FROM workflows WHERE run_id = ?"),
  listWorkflowsBySession: db.prepare(
    "SELECT * FROM workflows WHERE session_id = ? ORDER BY started_at DESC, created_at DESC"
  ),
  listWorkflows: db.prepare(
    "SELECT * FROM workflows ORDER BY COALESCE(started_at, created_at) DESC LIMIT ? OFFSET ?"
  ),
  listWorkflowsByStatus: db.prepare(
    "SELECT * FROM workflows WHERE status = ? ORDER BY COALESCE(started_at, created_at) DESC LIMIT ? OFFSET ?"
  ),
  listWorkflowsBySessionFilter: db.prepare(
    "SELECT * FROM workflows WHERE session_id = ? ORDER BY COALESCE(started_at, created_at) DESC LIMIT ? OFFSET ?"
  ),
  countWorkflows: db.prepare("SELECT COUNT(*) AS n FROM workflows"),
  countWorkflowsByStatus: db.prepare("SELECT COUNT(*) AS n FROM workflows WHERE status = ?"),
  workflowStatusCounts: db.prepare("SELECT status, COUNT(*) AS n FROM workflows GROUP BY status"),
  setAgentWorkflow: db.prepare(
    "UPDATE agents SET workflow_run_id = ?, workflow_phase = ?, status = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?"
  ),
  listAgentsByWorkflow: db.prepare(
    "SELECT * FROM agents WHERE workflow_run_id = ? ORDER BY started_at ASC, id ASC"
  ),
};

// Heavy HTTP counts use a lazy read-only worker. In-memory databases retain
// their existing synchronous connection; a different worker cannot share them.
const { ReadonlyQuery, databaseGeneration } = require("./lib/readonly-query");
const queryReader = DB_PATH === ":memory:" ? null : new ReadonlyQuery(DB_PATH);
const closeDatabase = db.close.bind(db);
db.close = () => {
  if (queryReader) queryReader.close();
  return closeDatabase();
};

// Cache only compact counts whose committed generation is verified on both
// sides of the worker read. Payload reads and rolling time windows bypass it.
const readCache = { generation: "", results: new Map(), hits: 0, misses: 0 };
const readCacheFile = (() => {
  try {
    const stat = fs.statSync(DB_PATH, { bigint: true });
    return `${stat.dev}:${stat.ino}`;
  } catch {
    return null;
  }
})();
function sameReadCacheFile() {
  if (readCacheFile === null) return false;
  try {
    fs.accessSync(DB_PATH, fs.constants.R_OK);
    const stat = fs.statSync(DB_PATH, { bigint: true });
    return `${stat.dev}:${stat.ino}` === readCacheFile;
  } catch {
    return false;
  }
}

const STATIC_COUNT_SQL = new Set(
  ["events", "sessions", "agents"].map((table) => `select count(*) as count from ${table}`)
);
function compactRead(query, cacheKey, stillCurrent = () => true) {
  const generation = databaseGeneration(db);
  const eligible =
    db.inTransaction === false &&
    sameReadCacheFile() &&
    typeof cacheKey === "string" &&
    cacheKey.length <= 4096;
  if (eligible) {
    if (readCache.generation !== generation) {
      readCache.generation = generation;
      readCache.results.clear();
    }
    if (stillCurrent() && readCache.results.has(cacheKey)) {
      readCache.hits++;
      return Promise.resolve(structuredClone(readCache.results.get(cacheKey)));
    }
    readCache.misses++;
  }
  return queryReader.read(query, generation).then((result) => {
    // A flight from an older generation must never replace a newer cache.
    if (
      eligible &&
      db.inTransaction === false &&
      sameReadCacheFile() &&
      stillCurrent() &&
      readCache.generation === generation &&
      databaseGeneration(db) === generation
    ) {
      try {
        if (Buffer.byteLength(JSON.stringify(result)) <= 64 * 1024) {
          const copy = structuredClone(result);
          if (readCache.results.size >= 32 && !readCache.results.has(cacheKey))
            readCache.results.delete(readCache.results.keys().next().value);
          readCache.results.set(cacheKey, copy);
          return structuredClone(copy);
        }
      } catch {
        /* Non-compact/non-cloneable results remain uncached. */
      }
    }
    return result;
  });
}
function readCountQuery(sql, params = [], counterSql = null) {
  sql = sql.trim();
  if (!queryReader) {
    const resolved = require("./lib/global-event-count").resolveEventCountSql(db, sql, counterSql);
    return Promise.resolve(db.prepare(resolved).get(...params));
  }
  const query = { op: "get", sql, params, ...(counterSql ? { counterSql } : {}) };
  const normalized = sql.replace(/\s+/g, " ").toLowerCase();
  const cacheKey =
    STATIC_COUNT_SQL.has(normalized) && params.length === 0 ? JSON.stringify(query) : null;
  return compactRead(query, cacheKey);
}

function readRowsQuery(sql, params = [], probe = null) {
  sql = sql.trim();
  if (!queryReader) {
    if (probe) {
      const rows = db.prepare(probe.sql).all(...probe.params);
      if (rows.length === probe.limit) return Promise.resolve(rows);
    }
    return Promise.resolve(db.prepare(sql).all(...params));
  }
  return queryReader.read(
    { op: probe ? "page" : "all", sql, params, ...(probe ? { probe } : {}) },
    databaseGeneration(db)
  );
}

function readEventPageSync(page, count) {
  return db.transaction(() => {
    let events;
    if (page.probe) {
      const rows = db.prepare(page.probe.sql).all(...page.probe.params);
      if (rows.length === page.probe.limit) events = rows;
    }
    if (!events) events = db.prepare(page.sql).all(...(page.params || []));
    const resolved = require("./lib/global-event-count").resolveEventCountSql(
      db,
      count.sql,
      count.counterSql ?? null
    );
    const { count: total } = db.prepare(resolved).get(...(count.params || []));
    return { events, total };
  })();
}

// Page payloads and their exact total must describe one SQLite snapshot, even
// when a hook commits between the page query and count/counter resolution.
// The worker measures payload bytes first; a page too large for its heap is
// read here on the main thread, exactly as it was before the worker existed.
function readEventPageQuery(page, count) {
  page = { ...page, sql: page.sql.trim() };
  count = { ...count, sql: count.sql.trim() };
  if (!queryReader) return Promise.resolve(readEventPageSync(page, count));
  const sizeSql = (sql) =>
    `SELECT id, IFNULL(length(CAST(summary AS BLOB)), 0) + IFNULL(length(CAST(data AS BLOB)), 0) AS bytes FROM (${sql})`;
  const measured = {
    ...page,
    sizeSql: sizeSql(page.sql),
    fetchSql: "SELECT * FROM events WHERE id IN (SELECT value FROM json_each(?))",
    ...(page.probe ? { probe: { ...page.probe, sizeSql: sizeSql(page.probe.sql) } } : {}),
  };
  return queryReader.read({ op: "eventPage", page: measured, count }, databaseGeneration(db)).then(
    (result) => (result.overflow ? readEventPageSync(page, count) : result),
    (error) => {
      if (error?.cause?.code === "ERR_WORKER_OUT_OF_MEMORY") return readEventPageSync(page, count);
      throw error;
    }
  );
}

// Keep usage and all provider rate cards on one worker snapshot. Otherwise a
// pricing edit during the await could price old usage using a newer rate card.
function readCostQuery(sql, params = []) {
  sql = sql.trim();
  if (!queryReader)
    return Promise.resolve({
      dailyTokens: db.prepare(sql).all(...params),
      rules: stmts.listPricing.all(),
      gptRules: stmts.listGptPricing.all(),
      cursorRules: stmts.listCursorPricing.all(),
    });
  return queryReader.read({ op: "cost", sql, params }, databaseGeneration(db));
}

function readDashboardStats(sources, providers, todayStart) {
  if (!queryReader) {
    const scoped = require("./lib/scoped-stats");
    const isScoped = !!sources || !!providers;
    return Promise.resolve({
      ...(isScoped
        ? scoped.statsOverview(db, sources, providers)
        : db.prepare(scoped.globalStatsSql(db)).get()),
      events_today: (isScoped
        ? scoped.countEventsToday(db, sources, providers, todayStart)
        : stmts.countEventsSince.get(todayStart)
      ).count,
      agents_by_status: Object.fromEntries(
        (isScoped
          ? scoped.agentStatusCounts(db, sources, providers)
          : stmts.agentStatusCounts.all()
        ).map((row) => [row.status, row.count])
      ),
      sessions_by_status: Object.fromEntries(
        (isScoped
          ? scoped.sessionStatusCounts(db, sources, providers)
          : stmts.sessionStatusCounts.all()
        ).map((row) => [row.status, row.count])
      ),
    });
  }
  const query = { op: "stats", sources, providers, todayStart };
  const cacheKey =
    typeof todayStart === "string" && Number.isFinite(Date.parse(todayStart))
      ? JSON.stringify(query)
      : null;
  return compactRead(query, cacheKey);
}

module.exports = {
  optimizeQueryPlanner,
  readCountQuery,
  readRowsQuery,
  readEventPageQuery,
  readCostQuery,
  readDashboardStats,
  TASK_EVENTS_SQL,
  db,
  stmts,
  DB_PATH,
  DEFAULT_PRICING,
  DEFAULT_GPT_PRICING,
  DEFAULT_CURSOR_PRICING,
  applyIntroPricing,
  correctSonnet5StandardRate,
  seedGptPricing,
  seedCursorPricing,
  repairLegacyGptPricing,
  correctPublishedPricing,
  GPT_FAST_LONG_FIELDS,
};
