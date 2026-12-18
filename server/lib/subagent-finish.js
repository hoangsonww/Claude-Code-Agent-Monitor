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
 * up in the session's `PreToolUse Agent` event, which the hook route stored
 * under the subagent row's id. Only when that event is missing do we fall back
 * to the row whose name equals the meta's description, and only when exactly
 * one working row has that name and it started before the meta was written.
 *
 * @author Son Nguyen <hoangson091104@gmail.com>
 */

const fs = require("fs");
const path = require("path");

// Claude Code agent ids are short hex strings; accept a conservative charset so
// an id taken from a hook payload can never walk out of the subagents dir.
const CLAUDE_AGENT_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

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

function readMetaFile(file) {
  try {
    const meta = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!meta || typeof meta !== "object" || Array.isArray(meta)) return null;
    return { meta, mtimeMs: fs.statSync(file).mtimeMs };
  } catch {
    return null; // missing, partial (mid-write) or unreadable — try again later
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
 * Resolve which agent row a subagent meta belongs to.
 *
 * Returns `{ identified, row }`:
 *   - identified=true, row=<agent>: the exact row (whatever its status).
 *   - identified=false, row=null: nothing in the DB can be tied to this meta.
 * Callers must check `row.status` themselves; an identified row that is already
 * completed means "nothing to do", never "go and complete some other row".
 */
function resolveSubagentRow(dbModule, sessionId, metaInfo) {
  const { db } = dbModule;
  const meta = metaInfo && metaInfo.meta;
  if (!meta) return { identified: false, row: null };

  if (typeof meta.toolUseId === "string" && meta.toolUseId) {
    const row = db
      .prepare(
        `SELECT a.* FROM events e JOIN agents a ON a.id = e.agent_id
          WHERE e.session_id = ? AND e.event_type = 'PreToolUse' AND e.tool_name = 'Agent'
            AND a.type = 'subagent' AND json_valid(e.data) = 1
            AND json_extract(e.data, '$.tool_use_id') = ?
          LIMIT 1`
      )
      .get(sessionId, meta.toolUseId);
    if (row) return { identified: true, row };
  }

  // Fallback for a spawn whose PreToolUse event never reached us (or predates
  // tool_use_id): the unique working row carrying the description as its name,
  // started before this meta was last written (so a later re-run with the same
  // description is never completed by an earlier run's meta).
  const name = subagentDisplayName(meta.description);
  if (!name) return { identified: false, row: null };
  const candidates = db
    .prepare(
      `SELECT * FROM agents
        WHERE session_id = ? AND type = 'subagent' AND status = 'working' AND name = ?`
    )
    .all(sessionId, name)
    .filter((a) => {
      const started = Date.parse(a.started_at || "");
      return !Number.isFinite(started) || !metaInfo.mtimeMs || started <= metaInfo.mtimeMs;
    });
  if (candidates.length === 1) return { identified: true, row: candidates[0] };
  return { identified: false, row: null };
}

/** Mark a working subagent row completed. Returns the updated row, or null. */
function completeSubagentRow(dbModule, row, endedAt) {
  if (!row || row.type !== "subagent" || row.status !== "working") return null;
  const { stmts } = dbModule;
  stmts.updateAgent.run(
    null,
    "completed",
    null,
    null,
    endedAt || new Date().toISOString(),
    null,
    row.id
  );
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

  const completed = [];
  for (const metaInfo of listFinishedSubagentMetas(transcriptPath, sessionId)) {
    const { row } = resolveSubagentRow(dbModule, sessionId, metaInfo);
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
  resolveSubagentRow,
  completeSubagentRow,
  completeSubagentByClaudeId,
  completeFinishedSubagents,
  sweepFinishedSubagents,
};
