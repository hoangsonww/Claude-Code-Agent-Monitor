/**
 * @file scoped-stats.js
 * @description Provider- and source-scoped variants of the dashboard aggregate
 * queries. They keep all statistics aligned with the global data selectors
 * without changing the fast prepared-statement path when no scope is active.
 * @author Son Nguyen <hoangson091104@gmail.com>
 */

const { pricedWithClaudeRates } = require("./pricing-constants");

function placeholders(values) {
  return values.map(() => "?").join(",");
}

function sessionScope(sources, providers, alias = "") {
  const prefix = alias ? `${alias}.` : "";
  const clauses = [];
  const params = [];
  if (sources?.length) {
    clauses.push(`${prefix}source IN (${placeholders(sources)})`);
    params.push(...sources);
  }
  if (providers?.length) {
    clauses.push(`${prefix}provider IN (${placeholders(providers)})`);
    params.push(...providers);
  }
  return { where: clauses.length ? `WHERE ${clauses.join(" AND ")}` : "", params };
}

function sessionSubquery(sources, providers) {
  const scope = sessionScope(sources, providers);
  return { sql: `SELECT id FROM sessions ${scope.where}`, params: scope.params };
}

const GLOBAL_STATS_SQL = `SELECT
  (SELECT COUNT(*) FROM sessions) as total_sessions,
  (SELECT COUNT(*) FROM sessions WHERE status = 'active') as active_sessions,
  (SELECT COUNT(*) FROM agents WHERE status IN ('working', 'waiting')) as active_agents,
  (SELECT COUNT(*) FROM agents) as total_agents,
  (SELECT COUNT(*) FROM events) as total_events`;

function globalStatsSql(db) {
  return require("./global-event-count").trustedGlobalEventCount(db) === null
    ? GLOBAL_STATS_SQL
    : GLOBAL_STATS_SQL.replace(
        "(SELECT COUNT(*) FROM events)",
        "(SELECT total FROM monitor_event_count WHERE singleton = 1)"
      );
}

function statsOverview(db, sources, providers) {
  const scope = sessionScope(sources, providers);
  const sessions = `SELECT id FROM sessions ${scope.where}`;
  const active = sessionScope(sources, providers);
  const activeWhere = active.where
    ? `${active.where} AND status = 'active'`
    : "WHERE status = 'active'";
  const eventCount =
    require("./global-event-count").trustedGlobalEventCount(db) !== null
      ? `SELECT COALESCE(SUM(total),0) FROM monitor_session_event_counts WHERE session_id IN (${sessions})`
      : `SELECT COUNT(*) FROM events WHERE session_id IN (${sessions})`;
  return db
    .prepare(
      `SELECT
        (SELECT COUNT(*) FROM sessions ${scope.where}) as total_sessions,
        (SELECT COUNT(*) FROM sessions ${activeWhere}) as active_sessions,
        (SELECT COUNT(*) FROM agents WHERE status IN ('working','waiting') AND session_id IN (${sessions})) as active_agents,
        (SELECT COUNT(*) FROM agents WHERE session_id IN (${sessions})) as total_agents,
        (${eventCount}) as total_events`
    )
    .get(...scope.params, ...active.params, ...scope.params, ...scope.params, ...scope.params);
}

const AGENT_STATUS_COUNTS_SQL = "SELECT status, COUNT(*) as count FROM agents GROUP BY status";
const SESSION_STATUS_COUNTS_SQL = "SELECT status, COUNT(*) as count FROM sessions GROUP BY status";

function agentStatusCounts(db, sources, providers) {
  const scope = sessionSubquery(sources, providers);
  return db
    .prepare(
      `SELECT status, COUNT(*) as count FROM agents WHERE session_id IN (${scope.sql}) GROUP BY status`
    )
    .all(...scope.params);
}

function sessionStatusCounts(db, sources, providers) {
  const scope = sessionScope(sources, providers);
  return db
    .prepare(`SELECT status, COUNT(*) as count FROM sessions ${scope.where} GROUP BY status`)
    .all(...scope.params);
}

function countEventsToday(db, sources, providers, todayStart) {
  const scope = sessionSubquery(sources, providers);
  return db
    .prepare(
      `SELECT COUNT(*) as count FROM events
       WHERE created_at >= ?
         AND session_id IN (${scope.sql})`
    )
    .get(todayStart, ...scope.params);
}

function tokenTotals(db, sources, providers) {
  const scope = sessionSubquery(sources, providers);
  return db
    .prepare(
      `SELECT
        COALESCE(SUM(input_tokens + baseline_input), 0) as total_input,
        COALESCE(SUM(output_tokens + baseline_output), 0) as total_output,
        COALESCE(SUM(cache_read_tokens + baseline_cache_read), 0) as total_cache_read,
        COALESCE(SUM(cache_write_tokens + baseline_cache_write), 0) as total_cache_write,
        COALESCE(SUM(cache_write_1h_tokens + baseline_cache_write_1h), 0) as total_cache_write_1h,
        COALESCE(SUM(web_search_requests + baseline_web_search), 0) as total_web_search,
        COALESCE(SUM(web_fetch_requests + baseline_web_fetch), 0) as total_web_fetch,
        COALESCE(SUM(code_execution_requests + baseline_code_execution), 0) as total_code_execution
       FROM token_usage WHERE session_id IN (${scope.sql})`
    )
    .get(...scope.params);
}

function toolUsageCounts(db, sources, providers) {
  const scope = sessionSubquery(sources, providers);
  return db
    .prepare(
      `SELECT tool_name, COUNT(*) as count FROM events
       WHERE tool_name IS NOT NULL AND session_id IN (${scope.sql})
       GROUP BY tool_name ORDER BY count DESC LIMIT 20`
    )
    .all(...scope.params);
}

function dailyEventCounts(db, sources, providers, tzModifier) {
  const scope = sessionSubquery(sources, providers);
  return db
    .prepare(
      `SELECT DATE(created_at, ?) as date, COUNT(*) as count FROM events
       WHERE created_at >= DATE('now', '-365 days') AND session_id IN (${scope.sql})
       GROUP BY 1 ORDER BY date ASC`
    )
    .all(tzModifier, ...scope.params);
}

function dailySessionCounts(db, sources, providers, tzModifier) {
  const scope = sessionScope(sources, providers);
  const where = scope.where
    ? `${scope.where} AND started_at >= DATE('now', '-365 days')`
    : "WHERE started_at >= DATE('now', '-365 days')";
  return db
    .prepare(
      `SELECT DATE(started_at, ?) as date, COUNT(*) as count FROM sessions
       ${where} GROUP BY 1 ORDER BY date ASC`
    )
    .all(tzModifier, ...scope.params);
}

function agentTypeDistribution(db, sources, providers) {
  const scope = sessionSubquery(sources, providers);
  return db
    .prepare(
      `SELECT subagent_type, COUNT(*) as count FROM agents
       WHERE type = 'subagent' AND subagent_type IS NOT NULL AND session_id IN (${scope.sql})
       GROUP BY subagent_type ORDER BY count DESC`
    )
    .all(...scope.params);
}

function totalSubagentCount(db, sources, providers) {
  const scope = sessionSubquery(sources, providers);
  return db
    .prepare(
      `SELECT COUNT(*) as count FROM agents WHERE type = 'subagent' AND session_id IN (${scope.sql})`
    )
    .get(...scope.params);
}

function eventTypeCounts(db, sources, providers) {
  const scope = sessionSubquery(sources, providers);
  return db
    .prepare(
      `SELECT event_type, COUNT(*) as count FROM events
       WHERE session_id IN (${scope.sql}) GROUP BY event_type ORDER BY count DESC`
    )
    .all(...scope.params);
}

function avgEventsPerSession(db, sources, providers) {
  const scope = sessionSubquery(sources, providers);
  const sessions = sessionScope(sources, providers);
  return db
    .prepare(
      `SELECT ROUND(CAST(COUNT(*) AS REAL) /
         MAX(1, (SELECT COUNT(*) FROM sessions ${sessions.where})), 1) as avg
       FROM events WHERE session_id IN (${scope.sql})`
    )
    .get(...sessions.params, ...scope.params);
}

/**
 * Token usage for pricing, grouped by every field the cost functions in
 * routes/pricing.js read from a row: the owning session's provider and start
 * date (date-effective rates), the model and its rate modifiers. The parts of
 * the Claude calculation that are decided per row are settled before summing:
 * code execution is counted only where the row would be charged for it, and
 * rows with web search or fetch requests are grouped apart so their surcharges
 * cannot make another row's code execution free; Claude-priced cache writes are
 * summed as at least the row's 1h subset, which the 5m remainder is clamped to.
 * Pricing the groups therefore costs the same as pricing each token_usage row,
 * up to floating-point rounding, and the result grows with distinct days and
 * models rather than with sessions.
 */
function tokenUsageForPricing(db, sources, providers) {
  const scope = sessionScope(sources, providers, "s");
  const groups = db
    .prepare(
      `SELECT
        s.provider as provider,
        DATE(s.started_at) as date,
        tu.model as model,
        tu.speed as speed,
        tu.inference_geo as inference_geo,
        tu.service_tier as service_tier,
        tu.context_size as context_size,
        SUM(tu.input_tokens) as input_tokens,
        SUM(tu.output_tokens) as output_tokens,
        SUM(tu.cache_read_tokens) as cache_read_tokens,
        SUM(tu.cache_write_tokens) as cache_write_tokens,
        SUM(MAX(tu.cache_write_tokens, tu.cache_write_1h_tokens)) as claude_cache_write_tokens,
        SUM(tu.cache_write_1h_tokens) as cache_write_1h_tokens,
        SUM(tu.web_search_requests) as web_search_requests,
        SUM(tu.web_fetch_requests) as web_fetch_requests,
        SUM(CASE WHEN tu.web_search_requests > 0 OR tu.web_fetch_requests > 0 THEN 0
                 ELSE MAX(tu.code_execution_requests, 0) END) as code_execution_requests
       FROM token_usage tu JOIN sessions s ON s.id = tu.session_id ${scope.where}
       GROUP BY s.provider, DATE(s.started_at), tu.model, tu.speed, tu.inference_geo,
         tu.service_tier, tu.context_size, tu.web_search_requests > 0 OR tu.web_fetch_requests > 0`
    )
    .all(...scope.params);
  return groups.map(({ claude_cache_write_tokens, ...group }) => {
    if (!pricedWithClaudeRates(group.provider)) return group;
    return { ...group, cache_write_tokens: claude_cache_write_tokens };
  });
}

module.exports = {
  GLOBAL_STATS_SQL,
  AGENT_STATUS_COUNTS_SQL,
  SESSION_STATUS_COUNTS_SQL,
  globalStatsSql,
  statsOverview,
  agentStatusCounts,
  sessionStatusCounts,
  countEventsToday,
  tokenTotals,
  toolUsageCounts,
  dailyEventCounts,
  dailySessionCounts,
  agentTypeDistribution,
  totalSubagentCount,
  eventTypeCounts,
  avgEventsPerSession,
  tokenUsageForPricing,
};
