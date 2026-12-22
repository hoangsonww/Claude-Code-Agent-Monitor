/**
 * @file Complete live subagent rows from Claude Code's on-disk evidence that
 * they finished, without waiting for a SubagentStop hook (issue #427).
 *
 * Claude Code writes `<project>/<sessionId>/subagents/agent-<id>.meta.json`
 * next to each subagent transcript. It carries the spawning Agent tool call's
 * `toolUseId` and `description`, and gains `"finished": true` once the subagent
 * is done. A SubagentStop hook is not guaranteed to arrive (a foreground
 * subagent that ends by calling SubagentHandback was seen with none), and
 * without one the row stayed `working` for ever.
 *
 * Matching is exact, never "oldest working": the meta's `toolUseId` is looked
 * up in the session's hook-created `PreToolUse Agent` events, which the hook
 * route stored under the subagent row's id (imported JSONL events are skipped:
 * they sit under the spawning agent). Only when no such event exists do we fall
 * back to the meta's description, and only when exactly one subagent row of
 * any status has that name and started before the meta was written.
 *
 * @author Son Nguyen <hoangson091104@gmail.com>
 */

const fs = require("fs");
const path = require("path");

// Claude Code agent ids are short hex strings; accept a conservative charset so
// an id taken from a hook payload can never walk out of the subagents dir.
const CLAUDE_AGENT_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

// Real metas are a few hundred bytes; anything past this is not one.
const MAX_META_BYTES = 64 * 1024;

/** Same display-name rule the PreToolUse "Agent" hook uses for a description. */
function subagentDisplayName(description) {
  if (typeof description !== "string" || !description) return null;
  return description.length > 60 ? description.slice(0, 57) + "..." : description;
}

/** Both on-disk layouts Claude Code has used for a session's subagent files. */
function subagentDirs(transcriptPath, sessionId) {
  const dir = path.dirname(transcriptPath);
  return [path.join(dir, sessionId, "subagents"), path.join(dir, "subagents", sessionId)];
}

/**
 * Read one meta file, or null when it is missing, partial (mid-write), not a
 * regular file, or larger than MAX_META_BYTES.
 *
 * This runs synchronously during hook ingestion and the watchdog tick, so it
 * must never block or read without a bound: opening a named pipe waits for a
 * writer. The path is checked before opening, opened non-blocking where the
 * platform supports it (in case it is swapped in between), and the opened
 * descriptor is checked again. The read itself is capped too, because a file
 * can grow after its size was checked.
 */
function readMetaFile(file) {
  let fd;
  try {
    if (!fs.statSync(file).isFile()) return null;
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK || 0));
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_META_BYTES) return null;
    const buf = Buffer.alloc(MAX_META_BYTES + 1);
    let length = 0;
    while (length < buf.length) {
      const n = fs.readSync(fd, buf, length, buf.length - length, null);
      if (n === 0) break;
      length += n;
    }
    if (length > MAX_META_BYTES) return null;
    const meta = JSON.parse(buf.toString("utf8", 0, length));
    if (!meta || typeof meta !== "object" || Array.isArray(meta)) return null;
    return { meta, mtimeMs: stat.mtimeMs };
  } catch {
    return null; // try again on the next hook or sweep
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        /* ignore */
      }
    }
  }
}

/** Does this session's subagents dir hold any `.meta.json` files at all? */
function sessionHasSubagentMetas(transcriptPath, sessionId) {
  if (!transcriptPath || !sessionId) return false;
  for (const dir of subagentDirs(transcriptPath, sessionId)) {
    try {
      if (fs.readdirSync(dir).some((f) => f.endsWith(".meta.json"))) return true;
    } catch {
      /* dir absent */
    }
  }
  return false;
}

/** Read `agent-<claudeAgentId>.meta.json` for a session, or null. */
function readSubagentMeta(transcriptPath, sessionId, claudeAgentId) {
  if (!transcriptPath || !sessionId || !CLAUDE_AGENT_ID_RE.test(claudeAgentId || "")) return null;
  for (const dir of subagentDirs(transcriptPath, sessionId)) {
    const found = readMetaFile(path.join(dir, `agent-${claudeAgentId}.meta.json`));
    if (found) return { claudeAgentId, ...found };
  }
  return null;
}

/** Every meta in the session's subagents dir that says `"finished": true`. */
function listFinishedSubagentMetas(transcriptPath, sessionId) {
  if (!transcriptPath || !sessionId) return [];
  const out = [];
  for (const dir of subagentDirs(transcriptPath, sessionId)) {
    let files;
    try {
      files = fs.readdirSync(dir);
    } catch {
      continue;
    }
    for (const f of files) {
      const m = /^agent-(.+)\.meta\.json$/.exec(f);
      if (!m) continue;
      const found = readMetaFile(path.join(dir, f));
      if (found && found.meta.finished === true) out.push({ claudeAgentId: m[1], ...found });
    }
  }
  return out;
}

/**
 * Map tool_use_id -> spawned agent row for every hook-created spawn in the
 * session. Built once per sweep so resolving N metas costs one query, not N.
 *
 * Only live hook records count: the hook route stores the PreToolUse "Agent"
 * event under the spawned row's id. The JSONL importer also writes
 * PreToolUse "Agent" events (marked `imported: true`), but records a
 * subagent's own nested Agent calls under the SPAWNING subagent, so they must
 * never be read as the child's identity.
 */
function buildSpawnIndex(dbModule, sessionId) {
  const rows = dbModule.db
    .prepare(
      `SELECT json_extract(e.data, '$.tool_use_id') AS spawn_tool_use_id, a.*
         FROM events e JOIN agents a ON a.id = e.agent_id
        WHERE e.session_id = ? AND e.event_type = 'PreToolUse' AND e.tool_name = 'Agent'
          AND a.type = 'subagent' AND json_valid(e.data) = 1
          AND json_extract(e.data, '$.imported') IS NULL
          AND json_extract(e.data, '$.tool_use_id') IS NOT NULL`
    )
    .all(sessionId);
  const index = new Map();
  // Reverse map: agent row id -> the spawn tool_use_id recorded for it.
  index.spawnIdByRow = new Map();
  for (const r of rows) {
    const { spawn_tool_use_id: key, ...row } = r;
    if (typeof key !== "string" || !key) continue;
    if (!index.has(key)) index.set(key, row);
    if (!index.spawnIdByRow.has(row.id)) index.spawnIdByRow.set(row.id, key);
  }
  return index;
}

/**
 * Resolve which agent row a subagent meta belongs to.
 *
 * Returns `{ identified, row }`:
 *   - identified=true, row=<agent>: the exact row (whatever its status).
 *   - identified=false, row=null: nothing in the DB can be tied to this meta.
 * Callers must check `row.status` themselves; an identified row that is already
 * completed means "nothing to do", never "go and complete some other row".
 *
 * `spawnIndex` (from buildSpawnIndex) is optional; pass it when resolving many
 * metas for one session.
 */
function resolveSubagentRow(dbModule, sessionId, metaInfo, spawnIndex) {
  const { db } = dbModule;
  const meta = metaInfo && metaInfo.meta;
  if (!meta) return { identified: false, row: null };

  const metaSpawnId = typeof meta.toolUseId === "string" && meta.toolUseId ? meta.toolUseId : null;
  const index = spawnIndex || buildSpawnIndex(dbModule, sessionId);
  if (metaSpawnId) {
    const row = index.get(metaSpawnId);
    if (row) return { identified: true, row };
  }

  // Fallback for a spawn whose PreToolUse event never reached us (or predates
  // tool_use_id): the description names the row. Consider EVERY subagent row
  // with that name (completed ones too) that started before this meta was
  // written. Only when exactly one such row exists is the meta its own;
  // otherwise it is ambiguous and nothing is completed. Counting completed
  // rows keeps a finished run's meta from being reassigned to an overlapping
  // run with the same description, and the start-time bound keeps it from a
  // later re-run. The bound is strict: a row that started after the meta was
  // written cannot own it, however close the two times are.
  //
  // A row whose recorded spawn tool_use_id differs from the meta's toolUseId
  // is a different agent (e.g. a parent and its unrecorded child sharing the
  // description "Review"), so it is never a candidate. Rows with no recorded
  // spawn id, or metas without a toolUseId, keep the description fallback.
  const name = subagentDisplayName(meta.description);
  if (!name) return { identified: false, row: null };
  const candidates = db
    .prepare(`SELECT * FROM agents WHERE session_id = ? AND type = 'subagent' AND name = ?`)
    .all(sessionId, name)
    .filter((a) => {
      const recordedSpawnId = index.spawnIdByRow.get(a.id);
      if (metaSpawnId && recordedSpawnId && recordedSpawnId !== metaSpawnId) return false;
      const started = Date.parse(a.started_at || "");
      return !Number.isFinite(started) || !metaInfo.mtimeMs || started <= metaInfo.mtimeMs;
    });
  if (candidates.length === 1) return { identified: true, row: candidates[0] };
  return { identified: false, row: null };
}

/**
 * Mark a working subagent row completed. Returns the updated row, or null.
 * `ended_at` is never earlier than the row's `started_at`.
 */
function completeSubagentRow(dbModule, row, endedAt) {
  if (!row || row.type !== "subagent" || row.status !== "working") return null;
  const { db, stmts } = dbModule;
  let ended = endedAt || new Date().toISOString();
  const startedMs = Date.parse(row.started_at || "");
  if (Number.isFinite(startedMs) && Date.parse(ended) < startedMs) {
    ended = new Date(startedMs).toISOString();
  }
  // Conditional on the STORED status: `row` may be a cached copy (e.g. from a
  // spawn index built before an earlier completion in the same sweep), so a
  // second completion must neither overwrite ended_at nor be reported again.
  const result = db
    .prepare(
      `UPDATE agents SET status = 'completed', current_tool = NULL, ended_at = ?,
              updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
        WHERE id = ? AND type = 'subagent' AND status = 'working'`
    )
    .run(ended, row.id);
  if (result.changes === 0) return null;
  return stmts.getAgent.get(row.id);
}

/**
 * Complete the subagent whose Claude Code agent id is `claudeAgentId` (taken
 * from a hook payload's `agent_id`). The caller already knows it finished
 * (e.g. its SubagentHandback tool call completed), so `finished` is not
 * required. Returns the updated row, or null when nothing changed.
 */
function completeSubagentByClaudeId(dbModule, sessionId, transcriptPath, claudeAgentId) {
  const metaInfo = readSubagentMeta(transcriptPath, sessionId, claudeAgentId);
  if (!metaInfo) return null;
  const { row } = resolveSubagentRow(dbModule, sessionId, metaInfo);
  return completeSubagentRow(dbModule, row, new Date().toISOString());
}

/**
 * Complete every working subagent row in the session whose meta file says
 * `"finished": true`. Returns the updated rows. Cheap when the session has no
 * working subagents (one indexed query, no filesystem access).
 */
function completeFinishedSubagents(dbModule, sessionId, transcriptPath) {
  if (!sessionId || !transcriptPath) return [];
  const { db } = dbModule;
  const working = db
    .prepare(
      "SELECT COUNT(*) AS n FROM agents WHERE session_id = ? AND type = 'subagent' AND status = 'working'"
    )
    .get(sessionId);
  if (!working || working.n === 0) return [];

  const metas = listFinishedSubagentMetas(transcriptPath, sessionId);
  if (metas.length === 0) return [];
  const spawnIndex = buildSpawnIndex(dbModule, sessionId);
  const completed = [];
  for (const metaInfo of metas) {
    const { row } = resolveSubagentRow(dbModule, sessionId, metaInfo, spawnIndex);
    // ended_at = when Claude Code wrote "finished", not when we noticed it, so
    // a row healed hours later still shows its real duration.
    const endedAt = new Date(metaInfo.mtimeMs || Date.now()).toISOString();
    const updated = completeSubagentRow(dbModule, row, endedAt);
    if (updated) completed.push(updated);
  }
  return completed;
}

/**
 * Sweep every local Claude session that still has a working subagent row and
 * complete the ones whose meta says finished. Heals rows that were already
 * stuck before this fix, and any whose hooks were lost while the dashboard was
 * down. Returns the updated rows.
 */
function sweepFinishedSubagents(dbModule) {
  const { db } = dbModule;
  let sessions;
  try {
    sessions = db
      .prepare(
        `SELECT DISTINCT s.id, s.transcript_path FROM agents a JOIN sessions s ON s.id = a.session_id
          WHERE a.type = 'subagent' AND a.status = 'working'
            AND (s.provider = 'claude' OR s.provider IS NULL)
            AND (s.source = 'local' OR s.source IS NULL)
            AND s.transcript_path IS NOT NULL`
      )
      .all();
  } catch {
    return [];
  }
  const completed = [];
  for (const s of sessions) {
    try {
      completed.push(...completeFinishedSubagents(dbModule, s.id, s.transcript_path));
    } catch {
      /* non-fatal — retried on the next sweep */
    }
  }
  return completed;
}

module.exports = {
  subagentDisplayName,
  sessionHasSubagentMetas,
  readSubagentMeta,
  listFinishedSubagentMetas,
  buildSpawnIndex,
  resolveSubagentRow,
  completeSubagentRow,
  completeSubagentByClaudeId,
  completeFinishedSubagents,
  sweepFinishedSubagents,
};
