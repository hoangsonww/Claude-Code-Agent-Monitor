/**
 * @file Workflow intelligence aggregates behind GET /api/workflows. Every function reads through
 * the connection it is given, so the read-only worker can build the whole bundle on one snapshot
 * without blocking the HTTP thread.
 * @author Son Nguyen <hoangson091104@gmail.com>
 */

const { providerColumnClause, sessionIdInProvidersClause } = require("./provider-filter");
const { sourceColumnClause, sessionIdInSourcesClause } = require("./source-filter");

function normalizedScope(scopeOrStatus) {
  if (scopeOrStatus && typeof scopeOrStatus === "object") {
    return {
      status: scopeOrStatus.status || null,
      providers: scopeOrStatus.providers || null,
      sources: scopeOrStatus.sources || null,
    };
  }
  return { status: scopeOrStatus || null, providers: null, sources: null };
}

function includesProvider(scopeOrStatus, provider) {
  const { providers } = normalizedScope(scopeOrStatus);
  return !providers || providers.includes(provider);
}

// ── Helper: compute session duration in seconds ──
function durationSec(s) {
  if (!s.started_at) return 0;
  const end = s.ended_at || new Date().toISOString();
  return Math.max(0, (new Date(end) - new Date(s.started_at)) / 1000);
}

/**
 * Build a SQL WHERE clause for session status filtering.
 * Returns { clause, params } where clause is either empty or " AND s.status = ?".
 * Use `sessionAlias` to match the table alias used in your query (default "s").
 */
function statusClause(scopeOrStatus, alias = "s") {
  const scope = normalizedScope(scopeOrStatus);
  const clauses = [];
  const params = [];
  if (scope.status && scope.status !== "all") {
    clauses.push(`${alias}.status = ?`);
    params.push(scope.status);
  }
  const providers = providerColumnClause(scope.providers, `${alias}.provider`);
  if (providers.clause) {
    clauses.push(providers.clause);
    params.push(...providers.params);
  }
  const sources = sourceColumnClause(scope.sources, `${alias}.source`);
  if (sources.clause) {
    clauses.push(sources.clause);
    params.push(...sources.params);
  }
  return { clause: clauses.length ? ` AND ${clauses.join(" AND ")}` : "", params };
}

/** Same but for agents table joins where we need to filter via session_id */
function sessionIdFilter(scopeOrStatus, sessionIdColumn = "session_id") {
  const scope = normalizedScope(scopeOrStatus);
  const clauses = [];
  const params = [];
  if (scope.status && scope.status !== "all") {
    clauses.push(`${sessionIdColumn} IN (SELECT id FROM sessions WHERE status = ?)`);
    params.push(scope.status);
  }
  const providers = sessionIdInProvidersClause(scope.providers, sessionIdColumn);
  if (providers.clause) {
    clauses.push(providers.clause.replace(/^ AND /, ""));
    params.push(...providers.params);
  }
  const sources = sessionIdInSourcesClause(scope.sources, sessionIdColumn);
  if (sources.clause) {
    clauses.push(sources.clause.replace(/^ AND /, ""));
    params.push(...sources.params);
  }
  return { clause: clauses.length ? ` AND ${clauses.join(" AND ")}` : "", params };
}

/**
 * Claude records compaction as a short-lived pseudo-agent; Codex emits a
 * `context_compacted` rollout event. Normalize both into one honest per-session
 * count for the provider-scoped aggregate views. SQLite does the per-session
 * work, so only the 50 sessions the Compaction panel lists reach JavaScript.
 * Ties keep the order they had when Claude sessions were counted first.
 */
function compactionSummary(db, scopeOrStatus) {
  const agents = sessionIdFilter(scopeOrStatus);
  const events = sessionIdFilter(scopeOrStatus, "e.session_id");
  const top = db
    .prepare(
      `WITH per_source AS (
         SELECT session_id, COUNT(*) as count, 0 as source_rank
         FROM agents WHERE subagent_type = 'compaction'${agents.clause}
         GROUP BY session_id
         UNION ALL
         SELECT e.session_id, COUNT(*) as count, 1 as source_rank
         FROM events e WHERE e.event_type = 'codex_context_compacted'${events.clause}
         GROUP BY e.session_id
       ),
       per_session AS (
         SELECT session_id, SUM(count) as compactions, MIN(source_rank) as source_rank
         FROM per_source GROUP BY session_id
       )
       SELECT session_id, compactions,
         COUNT(*) OVER () as session_total, SUM(compactions) OVER () as compaction_total
       FROM per_session
       ORDER BY compactions DESC, source_rank, session_id
       LIMIT 50`
    )
    .all(...agents.params, ...events.params);
  return {
    total: top[0]?.compaction_total ?? 0,
    sessions: top[0]?.session_total ?? 0,
    top: top.map(({ session_id, compactions }) => ({ session_id, compactions })),
  };
}

function getWorkflowStats(db, statusFilter, compactions, topTransition) {
  const sf = sessionIdFilter(statusFilter);
  const ss = statusClause(statusFilter);
  const totalSessions = db
    .prepare(`SELECT COUNT(*) as c FROM sessions s WHERE 1=1${ss.clause}`)
    .get(...ss.params).c;
  const totalAgents = db
    .prepare(`SELECT COUNT(*) as c FROM agents WHERE 1=1${sf.clause}`)
    .get(...sf.params).c;
  const totalSubagents = db
    .prepare(`SELECT COUNT(*) as c FROM agents WHERE type = 'subagent'${sf.clause}`)
    .get(...sf.params).c;

  // Average subagents per session
  const avgSubagents = totalSessions > 0 ? +(totalSubagents / totalSessions).toFixed(1) : 0;

  // Agent success rate
  const completedAgents = db
    .prepare(`SELECT COUNT(*) as c FROM agents WHERE status = 'completed'${sf.clause}`)
    .get(...sf.params).c;
  const errorAgents = db
    .prepare(`SELECT COUNT(*) as c FROM agents WHERE status = 'error'${sf.clause}`)
    .get(...sf.params).c;
  const finishedAgents = completedAgents + errorAgents;
  const successRate =
    finishedAgents > 0 ? +((completedAgents / finishedAgents) * 100).toFixed(1) : 100;

  // Average max depth per session
  const depth = db
    .prepare(
      `WITH RECURSIVE agent_depth AS (
        SELECT id, session_id, parent_agent_id, 0 as depth FROM agents WHERE parent_agent_id IS NULL
        UNION ALL
        SELECT a.id, a.session_id, a.parent_agent_id, ad.depth + 1
        FROM agents a JOIN agent_depth ad ON a.parent_agent_id = ad.id
      )
      SELECT COUNT(*) as sessions, COALESCE(SUM(max_depth), 0) as total_depth FROM (
        SELECT session_id, MAX(depth) as max_depth FROM agent_depth
        WHERE 1=1${sf.clause}
        GROUP BY session_id
      )`
    )
    .get(...sf.params);
  const avgDepth = depth.sessions > 0 ? +(depth.total_depth / depth.sessions).toFixed(1) : 0;

  // Average session duration
  let endedSessions = 0;
  let totalDuration = 0;
  for (const sess of db
    .prepare(`SELECT started_at, ended_at FROM sessions s WHERE ended_at IS NOT NULL${ss.clause}`)
    .iterate(...ss.params)) {
    totalDuration += durationSec(sess);
    endedSessions++;
  }
  const avgDurationSec = endedSessions > 0 ? Math.round(totalDuration / endedSessions) : 0;

  const totalCompactions = compactions.total;
  const avgCompactions = totalSessions > 0 ? +(totalCompactions / totalSessions).toFixed(1) : 0;

  return {
    totalSessions,
    totalAgents,
    totalSubagents,
    avgSubagents,
    successRate,
    avgDepth,
    avgDurationSec,
    totalCompactions,
    avgCompactions,
    topFlow: topTransition
      ? { source: topTransition.source, target: topTransition.target, count: topTransition.value }
      : null,
  };
}

function getOrchestrationData(db, statusFilter, compactions) {
  const sf = sessionIdFilter(statusFilter);
  const ss = statusClause(statusFilter);
  const agentSessions = sessionIdFilter(statusFilter, "a.session_id");

  // Count sessions
  const sessionCount = db
    .prepare(`SELECT COUNT(*) as c FROM sessions s WHERE 1=1${ss.clause}`)
    .get(...ss.params).c;

  // Main agents count
  const mainCount = db
    .prepare(`SELECT COUNT(*) as c FROM agents WHERE type = 'main'${sf.clause}`)
    .get(...sf.params).c;

  // Subagent types with counts and parent info
  const subagentTypes = db
    .prepare(
      `SELECT subagent_type, COUNT(*) as count,
        SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) as completed,
        SUM(CASE WHEN status = 'error' THEN 1 ELSE 0 END) as errors
       FROM agents WHERE type = 'subagent' AND subagent_type IS NOT NULL${sf.clause}
       GROUP BY subagent_type ORDER BY count DESC`
    )
    .all(...sf.params);

  // Edges: parent_subagent_type -> child_subagent_type with frequency
  const edges = db
    .prepare(
      `SELECT
        COALESCE(p.subagent_type, 'main') as source,
        a.subagent_type as target,
        COUNT(*) as weight
       FROM agents a
       LEFT JOIN agents p ON a.parent_agent_id = p.id
       WHERE a.type = 'subagent' AND a.subagent_type IS NOT NULL${agentSessions.clause}
       GROUP BY source, target
       ORDER BY weight DESC`
    )
    .all(...agentSessions.params);

  // Outcome counts
  const outcomes = db
    .prepare(
      `SELECT status, COUNT(*) as count FROM agents
       WHERE status IN ('completed', 'error')${sf.clause}
       GROUP BY status`
    )
    .all(...sf.params);

  return {
    sessionCount,
    mainCount,
    subagentTypes,
    edges,
    outcomes,
    compactions: { total: compactions.total, sessions: compactions.sessions },
  };
}

/**
 * Tool-to-tool transitions: each tool event paired with the next tool event of its
 * session. LEAD walks idx_events_session_tool in (session_id, id) order, so the read
 * never touches the events table; a self-join on MIN(id) instead fetches table rows
 * in tool_name order, which is random I/O across the whole table.
 */
function toolTransitionsQuery(statusFilter) {
  const sf = sessionIdFilter(statusFilter);
  return {
    sql: `SELECT source, target, COUNT(*) as value
       FROM (
         SELECT tool_name as source,
                LEAD(tool_name) OVER (PARTITION BY session_id ORDER BY id) as target
         FROM events
         WHERE tool_name IS NOT NULL${sf.clause}
       )
       WHERE target IS NOT NULL
       GROUP BY source, target
       ORDER BY value DESC, source, target
       LIMIT 50`,
    params: sf.params,
  };
}

function getToolFlowData(db, statusFilter) {
  const sf = sessionIdFilter(statusFilter);
  const transitionsQuery = toolTransitionsQuery(statusFilter);
  const transitions = db.prepare(transitionsQuery.sql).all(...transitionsQuery.params);

  // Tool counts for sizing nodes
  const toolCounts = db
    .prepare(
      `SELECT tool_name, COUNT(*) as count FROM events
       WHERE tool_name IS NOT NULL${sf.clause}
       GROUP BY tool_name ORDER BY count DESC LIMIT 15`
    )
    .all(...sf.params);

  return { transitions, toolCounts };
}

function getSubagentEffectiveness(db, statusFilter) {
  const sf = sessionIdFilter(statusFilter);
  const agentSessions = sessionIdFilter(statusFilter, "a.session_id");

  const types = db
    .prepare(
      `SELECT
        a.subagent_type,
        COUNT(*) as total,
        SUM(CASE WHEN a.status = 'completed' THEN 1 ELSE 0 END) as completed,
        SUM(CASE WHEN a.status = 'error' THEN 1 ELSE 0 END) as errors,
        COUNT(DISTINCT a.session_id) as sessions
       FROM agents a
       WHERE a.type = 'subagent' AND a.subagent_type IS NOT NULL${agentSessions.clause}
       GROUP BY a.subagent_type
       ORDER BY total DESC
       LIMIT 12`
    )
    .all(...agentSessions.params);

  // Get token usage per subagent type (approximate via session token totals)
  // Also get average duration per type
  const withMetrics = types.map((t) => {
    const durRow = db
      .prepare(
        // Clamp each row's duration to >= 0 before averaging. The #156 startup
        // repair only heals compaction rows; any other subagent type whose
        // ended_at < started_at (clock skew, replayed/synced transcripts) would
        // otherwise drag this average negative. MAX(0, …) mirrors the Math.max(0)
        // guard durationSec() already applies to every other duration here.
        `SELECT AVG(
          CASE WHEN ended_at IS NOT NULL THEN
            MAX(0, (julianday(ended_at) - julianday(started_at)) * 86400)
          ELSE NULL END
        ) as avg_duration
        FROM agents WHERE subagent_type = ? AND type = 'subagent'${sf.clause}`
      )
      .get(t.subagent_type, ...sf.params);

    // Weekly trend: count per day-of-week (Mon–Sun) over last 8 weeks.
    // SQLite strftime('%w') → 0=Sun, 1=Mon, ..., 6=Sat.
    // Frontend expects index 0=Mon → 6=Sun, so remap with (dow + 6) % 7.
    const trendRows = db
      .prepare(
        `SELECT CAST(strftime('%w', started_at) AS INTEGER) as dow, COUNT(*) as count
         FROM agents WHERE subagent_type = ? AND type = 'subagent'
           AND started_at >= date('now', '-56 days')${sf.clause}
         GROUP BY dow ORDER BY dow ASC`
      )
      .all(t.subagent_type, ...sf.params);

    // Build 7-slot array: [Mon, Tue, Wed, Thu, Fri, Sat, Sun]
    const trendByDay = [0, 0, 0, 0, 0, 0, 0];
    for (const row of trendRows) {
      const idx = (row.dow + 6) % 7; // Sun(0)→6, Mon(1)→0, Tue(2)→1, ...
      trendByDay[idx] = row.count;
    }

    return {
      ...t,
      successRate:
        t.completed + t.errors > 0
          ? +((t.completed / (t.completed + t.errors)) * 100).toFixed(1)
          : 100,
      avgDuration: durRow?.avg_duration ? Math.round(durRow.avg_duration) : null,
      trend: trendByDay,
    };
  });

  return withMetrics;
}

function getWorkflowPatterns(db, statusFilter) {
  const sf = sessionIdFilter(statusFilter);
  const ss = statusClause(statusFilter);

  const totalSessions = db
    .prepare(`SELECT COUNT(*) as c FROM sessions s WHERE 1=1${ss.clause}`)
    .get(...ss.params).c;

  // Each session's ordered subagent sequence counts once as a pattern, and so does
  // every 2- and 3-step window of it. The ten most frequent patterns seen at least
  // twice are returned; ties keep the order in which a walk would first meet them:
  // every session's full sequence by session id, then session by session its
  // 2-step windows and then its 3-step windows, left to right. SQLite does the
  // counting, so only those ten rows reach JavaScript however varied the history.
  //
  // Subagents that start at the same moment run in insertion order, as the ordered
  // scan has always returned them. A step is a subagent type split on '→' (the
  // separator the pattern steps are split on below). Sessions whose types contain
  // no '→' take their windows straight from the ordered rows, one row per step. A
  // session with such a type is split piece by piece: the type is quoted as a JSON
  // string with each '→' turned into '","', so json_each yields its pieces in one
  // pass, escapes and embedded NULs included. Every intermediate row holds one step,
  // so a long session or type costs rows, not copies of what remains. The ORDER BY
  // packs the walk position into one integer so MIN() finds a pattern's first
  // occurrence: phase (0 full sequence, 1 window) above 32 bits of session rank,
  // 2 bits of window width and 24 bits of step position. It stays out of the result
  // columns because node:sqlite rejects integers above 2^53.
  const top = db
    .prepare(
      `WITH ordered AS (
         SELECT session_id, subagent_type,
                ROW_NUMBER() OVER by_start - 1 as agent_position,
                LAG(subagent_type, 1) OVER by_start as previous,
                LAG(subagent_type, 2) OVER by_start as before_previous
         FROM agents
         WHERE type = 'subagent' AND subagent_type IS NOT NULL${sf.clause}
         WINDOW by_start AS (PARTITION BY session_id ORDER BY started_at, rowid)
       ),
       sequences AS (
         SELECT session_id, ROW_NUMBER() OVER (ORDER BY session_id) as session_rank, sequence
         FROM (
           SELECT session_id, GROUP_CONCAT(subagent_type, '→') as sequence
           FROM (SELECT session_id, subagent_type FROM ordered ORDER BY session_id, agent_position)
           GROUP BY session_id
           HAVING COUNT(*) >= 2
         )
       ),
       split_sessions AS (
         SELECT DISTINCT session_id FROM ordered
         WHERE instr(CAST(subagent_type AS BLOB), X'E28692') > 0
       ),
       parts(session_id, agent_position, part, step) AS (
         SELECT session_id, agent_position, 0, subagent_type
         FROM ordered
         WHERE session_id IN split_sessions
           AND instr(CAST(subagent_type AS BLOB), X'E28692') = 0
         UNION ALL
         SELECT o.session_id, o.agent_position, piece.key, piece.value
         FROM ordered o,
              json_each('[' || replace(json_quote(CAST(o.subagent_type AS TEXT)), '→', '","') || ']') piece
         WHERE instr(CAST(o.subagent_type AS BLOB), X'E28692') > 0
       ),
       steps(session_rank, position, step, previous, before_previous) AS (
         SELECT s.session_rank, o.agent_position, o.subagent_type, o.previous, o.before_previous
         FROM ordered o JOIN sequences s ON s.session_id = o.session_id
         WHERE o.session_id NOT IN split_sessions
         UNION ALL
         SELECT s.session_rank, ROW_NUMBER() OVER by_piece - 1, p.step,
                LAG(p.step, 1) OVER by_piece, LAG(p.step, 2) OVER by_piece
         FROM parts p JOIN sequences s ON s.session_id = p.session_id
         WINDOW by_piece AS (PARTITION BY p.session_id ORDER BY p.agent_position, p.part)
       ),
       occurrences(pattern, phase, session_rank, width, position) AS (
         SELECT sequence, 0, session_rank, 0, 0 FROM sequences
         UNION ALL
         SELECT previous || '→' || step, 1, session_rank, 2, position - 1
         FROM steps WHERE position >= 1
         UNION ALL
         SELECT before_previous || '→' || previous || '→' || step, 1, session_rank, 3, position - 2
         FROM steps WHERE position >= 2
       )
       SELECT pattern, COUNT(*) as count
       FROM occurrences
       GROUP BY pattern
       HAVING count >= 2
       ORDER BY count DESC,
         MIN(((phase * 4294967296 + session_rank) * 4 + width) * 16777216 + position)
       LIMIT 10`
    )
    .all(...sf.params);

  const patterns = top.map(({ pattern, count }) => ({
    steps: pattern.split("→"),
    count,
    percentage: totalSessions > 0 ? +((count / totalSessions) * 100).toFixed(1) : 0,
  }));

  // Also track solo sessions (no subagents)
  const soloCount = db
    .prepare(
      `SELECT COUNT(*) as c FROM sessions s
       WHERE NOT EXISTS (SELECT 1 FROM agents a WHERE a.session_id = s.id AND a.type = 'subagent')${ss.clause}`
    )
    .get(...ss.params).c;

  return {
    patterns,
    soloSessionCount: soloCount,
    soloPercentage: totalSessions > 0 ? +((soloCount / totalSessions) * 100).toFixed(1) : 0,
  };
}

function getModelDelegation(db, statusFilter) {
  const ss = statusClause(statusFilter);

  // Model usage for main agents
  const mainModels = db
    .prepare(
      `SELECT s.model, COUNT(DISTINCT a.id) as agent_count, COUNT(DISTINCT s.id) as session_count
       FROM agents a JOIN sessions s ON a.session_id = s.id
       WHERE a.type = 'main' AND s.model IS NOT NULL${ss.clause}
       GROUP BY s.model ORDER BY agent_count DESC`
    )
    .all(...ss.params);

  // Model usage for subagents (via session model — best approximation)
  const subagentModels = db
    .prepare(
      `SELECT s.model, COUNT(a.id) as agent_count
       FROM agents a JOIN sessions s ON a.session_id = s.id
       WHERE a.type = 'subagent' AND s.model IS NOT NULL${ss.clause}
       GROUP BY s.model ORDER BY agent_count DESC`
    )
    .all(...ss.params);

  // Token cost per model — filter via session_id on token_usage table
  const sfToken = sessionIdFilter(statusFilter);
  const tokensByModel = db
    .prepare(
      `SELECT model,
        SUM(input_tokens + baseline_input) as input_tokens,
        SUM(output_tokens + baseline_output) as output_tokens,
        SUM(cache_read_tokens + baseline_cache_read) as cache_read_tokens,
        SUM(cache_write_tokens + baseline_cache_write) as cache_write_tokens
       FROM token_usage WHERE 1=1${sfToken.clause}
       GROUP BY model ORDER BY (input_tokens + output_tokens) DESC`
    )
    .all(...sfToken.params);

  return { mainModels, subagentModels, tokensByModel };
}

function getErrorPropagation(db, statusFilter) {
  const sf = sessionIdFilter(statusFilter);
  const ss = statusClause(statusFilter);
  const eventSessions = sessionIdFilter(statusFilter, "e.session_id");

  // Error count by depth — include both agent-level errors (status = 'error')
  // AND session-level errors (session status = 'error' mapped to depth 0 for main agent).
  const errorsByDepth = db
    .prepare(
      `WITH RECURSIVE agent_depth AS (
        SELECT id, session_id, subagent_type, status, 0 as depth
        FROM agents WHERE parent_agent_id IS NULL
        UNION ALL
        SELECT a.id, a.session_id, a.subagent_type, a.status, ad.depth + 1
        FROM agents a JOIN agent_depth ad ON a.parent_agent_id = ad.id
      )
      SELECT depth, COUNT(*) as count FROM agent_depth
      WHERE status = 'error'${sf.clause}
      GROUP BY depth ORDER BY depth ASC`
    )
    .all(...sf.params);

  // Also count sessions that ended in error but whose main agent wasn't marked error.
  // Map these to depth 0 (session-level errors: quota limits, crashes, etc.)
  const sessionErrorsNotInAgents = db
    .prepare(
      `SELECT COUNT(*) as c FROM sessions s
       WHERE s.status = 'error'${ss.clause}
         AND NOT EXISTS (
           SELECT 1 FROM agents a WHERE a.session_id = s.id AND a.status = 'error'
         )`
    )
    .get(...ss.params).c;

  if (sessionErrorsNotInAgents > 0) {
    const existing = errorsByDepth.find((d) => d.depth === 0);
    if (existing) {
      existing.count += sessionErrorsNotInAgents;
    } else {
      errorsByDepth.unshift({ depth: 0, count: sessionErrorsNotInAgents });
    }
  }

  // Error-prone subagent types — from agent errors + from error events on subagents
  const errorTypes = db
    .prepare(
      `SELECT subagent_type, COUNT(*) as count
       FROM agents WHERE status = 'error' AND subagent_type IS NOT NULL${sf.clause}
       GROUP BY subagent_type ORDER BY count DESC LIMIT 5`
    )
    .all(...sf.params);

  // Also capture error events (Stop with error summary, API errors from transcripts)
  const eventErrors = db
    .prepare(
      `SELECT e.summary, COUNT(*) as count
       FROM events e
       WHERE ((e.event_type = 'Stop' AND e.summary LIKE 'Error in%')
          OR e.event_type IN ('APIError', 'codex_error'))${eventSessions.clause}
       GROUP BY e.summary ORDER BY count DESC LIMIT 10`
    )
    .all(...eventSessions.params);

  // Error rate per session (sessions with error status OR sessions with error events)
  const sessionsWithErrors = db
    .prepare(
      `SELECT COUNT(DISTINCT id) as c FROM (
        SELECT id FROM sessions s WHERE s.status = 'error'${ss.clause}
        UNION
        SELECT DISTINCT session_id as id FROM agents WHERE status = 'error'${sf.clause}
        UNION
        SELECT DISTINCT session_id as id FROM events
        WHERE ((event_type = 'Stop' AND summary LIKE 'Error in%')
           OR event_type IN ('APIError', 'codex_error'))${sf.clause}
      )`
    )
    .get(...ss.params, ...sf.params, ...sf.params).c;
  const totalSessions = db
    .prepare(`SELECT COUNT(*) as c FROM sessions s WHERE 1=1${ss.clause}`)
    .get(...ss.params).c;

  return {
    byDepth: errorsByDepth,
    byType: errorTypes,
    eventErrors,
    sessionsWithErrors,
    totalSessions,
    errorRate: totalSessions > 0 ? +((sessionsWithErrors / totalSessions) * 100).toFixed(1) : 0,
  };
}

function getConcurrencyData(db, statusFilter) {
  const ss = statusClause(statusFilter);

  // For aggregate: average agent types per position in session timeline
  // Get agent start/end as fraction of session duration per session
  const lanes = db
    .prepare(
      `SELECT
        a.id, a.name, a.type, a.subagent_type, a.status,
        a.started_at, a.ended_at, a.session_id,
        s.started_at as session_start, s.ended_at as session_end
       FROM agents a
       JOIN sessions s ON a.session_id = s.id
       WHERE s.ended_at IS NOT NULL${ss.clause}
       ORDER BY a.started_at ASC
       LIMIT 2000`
    )
    .all(...ss.params);

  // Build aggregate: for each subagent_type, average start% and end%
  const typeAgg = {};
  for (const lane of lanes) {
    const sessStart = new Date(lane.session_start).getTime();
    const sessEnd = new Date(lane.session_end).getTime();
    const sessDur = sessEnd - sessStart;
    if (sessDur <= 0) continue;

    const agStart = new Date(lane.started_at).getTime();
    const agEnd = lane.ended_at ? new Date(lane.ended_at).getTime() : sessEnd;

    const startPct = Math.max(0, Math.min(1, (agStart - sessStart) / sessDur));
    const endPct = Math.max(0, Math.min(1, (agEnd - sessStart) / sessDur));

    const key = lane.type === "main" ? "Main Agent" : lane.subagent_type || "unknown";
    if (!typeAgg[key]) typeAgg[key] = { starts: [], ends: [], status: lane.status };
    typeAgg[key].starts.push(startPct);
    typeAgg[key].ends.push(endPct);
  }

  // Average start/end per type
  const aggregateLanes = Object.entries(typeAgg)
    .map(([name, data]) => ({
      name,
      avgStart: +(data.starts.reduce((s, v) => s + v, 0) / data.starts.length).toFixed(3),
      avgEnd: +(data.ends.reduce((s, v) => s + v, 0) / data.ends.length).toFixed(3),
      count: data.starts.length,
    }))
    .sort((a, b) => a.avgStart - b.avgStart);

  return { aggregateLanes };
}

function getSessionComplexity(db, statusFilter) {
  const ss = statusClause(statusFilter);

  const rows = db
    .prepare(
      `SELECT
        s.id, s.name, s.status, s.started_at, s.ended_at, s.model,
        COUNT(a.id) as agent_count,
        SUM(CASE WHEN a.type = 'subagent' THEN 1 ELSE 0 END) as subagent_count
       FROM sessions s
       LEFT JOIN agents a ON a.session_id = s.id
       WHERE 1=1${ss.clause}
       GROUP BY s.id
       ORDER BY s.started_at DESC
       LIMIT 200`
    )
    .all(...ss.params);

  const sessions = rows.map((r) => {
    const dur = durationSec(r);
    // Get token count for this session
    const tokens = db
      .prepare(
        `SELECT SUM(input_tokens + baseline_input + output_tokens + baseline_output +
                    cache_read_tokens + baseline_cache_read + cache_write_tokens + baseline_cache_write) as total
         FROM token_usage WHERE session_id = ?`
      )
      .get(r.id);

    return {
      id: r.id,
      name: r.name,
      status: r.status,
      duration: Math.round(dur),
      agentCount: r.agent_count,
      subagentCount: r.subagent_count,
      totalTokens: tokens?.total || 0,
      model: r.model,
    };
  });

  return sessions;
}

function getCompactionImpact(db, statusFilter, compactions) {
  const sf = sessionIdFilter(statusFilter);
  const ss = statusClause(statusFilter);

  // Total baseline tokens (tokens "recovered" through compaction)
  const recovered = db
    .prepare(
      `SELECT
        SUM(baseline_input + baseline_output + baseline_cache_read + baseline_cache_write) as total
       FROM token_usage WHERE 1=1${sf.clause}`
    )
    .get(...sf.params);

  // Sessions with compactions vs without
  const totalSessions = db
    .prepare(`SELECT COUNT(*) as c FROM sessions s WHERE 1=1${ss.clause}`)
    .get(...ss.params).c;

  return {
    totalCompactions: compactions.total,
    tokensRecovered: recovered?.total || 0,
    perSession: compactions.top,
    sessionsWithCompactions: compactions.sessions,
    totalSessions,
  };
}

function getAgentCooccurrence(db, statusFilter) {
  const sf = sessionIdFilter(statusFilter);
  const firstAgentSessions = sessionIdFilter(statusFilter, "a1.session_id");

  // Directed: which agent type runs AFTER which other type in the same session
  // a1 started before a2 → edge a1 → a2 with count
  const pairs = db
    .prepare(
      `SELECT a1.subagent_type as source, a2.subagent_type as target,
              COUNT(*) as weight
       FROM agents a1
       JOIN agents a2 ON a1.session_id = a2.session_id
         AND a1.started_at < a2.started_at
         AND a1.id != a2.id
       WHERE a1.type = 'subagent' AND a2.type = 'subagent'
         AND a1.subagent_type IS NOT NULL AND a2.subagent_type IS NOT NULL
         AND a1.subagent_type != 'compaction' AND a2.subagent_type != 'compaction'${firstAgentSessions.clause}
       GROUP BY a1.subagent_type, a2.subagent_type
       HAVING weight >= 2
       ORDER BY weight DESC
       LIMIT 40`
    )
    .all(...firstAgentSessions.params);

  return pairs;
}

/**
 * Build the full GET /api/workflows bundle from one connection. The transitions
 * and per-session compaction counts are computed once and shared by the panels
 * that report them.
 */
function workflowAggregate(db, scope) {
  const compactions = compactionSummary(db, scope);
  const toolFlow = getToolFlowData(db, scope);
  return {
    stats: getWorkflowStats(db, scope, compactions, toolFlow.transitions[0]),
    orchestration: getOrchestrationData(db, scope, compactions),
    toolFlow,
    effectiveness: getSubagentEffectiveness(db, scope),
    patterns: getWorkflowPatterns(db, scope),
    modelDelegation: getModelDelegation(db, scope),
    errorPropagation: getErrorPropagation(db, scope),
    concurrency: getConcurrencyData(db, scope),
    complexity: getSessionComplexity(db, scope),
    compaction: getCompactionImpact(db, scope, compactions),
    cooccurrence: getAgentCooccurrence(db, scope),
  };
}

module.exports = { workflowAggregate, toolTransitionsQuery, normalizedScope, includesProvider };
