/**
 * @file Aggregates behind GET /api/analytics. Every metric reads through the connection it is
 * given, so the read-only worker can build the whole response on one snapshot without blocking
 * the HTTP thread. Cost is priced by the caller from the usage rows and rate cards returned here.
 * @author Son Nguyen <hoangson091104@gmail.com>
 */

const scoped = require("./scoped-stats");
const { readPricingRules } = require("./pricing-rules");

// Unscoped forms of the scoped-stats queries; they skip the session-id
// semi-join when no source or provider selector is active.
const UNSCOPED_SQL = {
  tokenTotals: `
    SELECT
      COALESCE(SUM(input_tokens + baseline_input), 0) as total_input,
      COALESCE(SUM(output_tokens + baseline_output), 0) as total_output,
      COALESCE(SUM(cache_read_tokens + baseline_cache_read), 0) as total_cache_read,
      COALESCE(SUM(cache_write_tokens + baseline_cache_write), 0) as total_cache_write,
      COALESCE(SUM(cache_write_1h_tokens + baseline_cache_write_1h), 0) as total_cache_write_1h,
      COALESCE(SUM(web_search_requests + baseline_web_search), 0) as total_web_search,
      COALESCE(SUM(web_fetch_requests + baseline_web_fetch), 0) as total_web_fetch,
      COALESCE(SUM(code_execution_requests + baseline_code_execution), 0) as total_code_execution
    FROM token_usage`,
  toolUsageCounts: `
    SELECT tool_name, COUNT(*) as count
    FROM events
    WHERE tool_name IS NOT NULL
    GROUP BY tool_name
    ORDER BY count DESC
    LIMIT 20`,
  // The tz modifier (e.g. '-420 minutes') makes GROUP BY use the client's local dates.
  dailyEventCounts: `
    SELECT DATE(created_at, ?) as date, COUNT(*) as count
    FROM events
    WHERE created_at >= DATE('now', '-365 days')
    GROUP BY 1
    ORDER BY date ASC`,
  dailySessionCounts: `
    SELECT DATE(started_at, ?) as date, COUNT(*) as count
    FROM sessions
    WHERE started_at >= DATE('now', '-365 days')
    GROUP BY 1
    ORDER BY date ASC`,
  agentTypeDistribution: `
    SELECT subagent_type, COUNT(*) as count
    FROM agents
    WHERE type = 'subagent' AND subagent_type IS NOT NULL
    GROUP BY subagent_type
    ORDER BY count DESC`,
  totalSubagentCount: "SELECT COUNT(*) as count FROM agents WHERE type = 'subagent'",
  eventTypeCounts: `
    SELECT event_type, COUNT(*) as count
    FROM events
    GROUP BY event_type
    ORDER BY count DESC`,
  avgEventsPerSession: `
    SELECT ROUND(CAST(COUNT(*) AS REAL) / MAX(1, (SELECT COUNT(*) FROM sessions)), 1) as avg
    FROM events`,
};

/**
 * Build every analytics metric plus the grouped usage and rate cards its total
 * cost is priced from. `tzModifier` is a SQLite date modifier such as
 * '-420 minutes'; `sources` and `providers` are the data-scope selectors.
 */
function analyticsAggregate(db, { sources, providers, tzModifier }) {
  const isScoped = !!sources || !!providers;
  const one = (sql, ...params) => db.prepare(sql).get(...params);
  const all = (sql, ...params) => db.prepare(sql).all(...params);

  const tokenTotals = isScoped
    ? scoped.tokenTotals(db, sources, providers)
    : one(UNSCOPED_SQL.tokenTotals);
  const toolUsage = isScoped
    ? scoped.toolUsageCounts(db, sources, providers)
    : all(UNSCOPED_SQL.toolUsageCounts);
  const dailyEvents = isScoped
    ? scoped.dailyEventCounts(db, sources, providers, tzModifier)
    : all(UNSCOPED_SQL.dailyEventCounts, tzModifier);
  const dailySessions = isScoped
    ? scoped.dailySessionCounts(db, sources, providers, tzModifier)
    : all(UNSCOPED_SQL.dailySessionCounts, tzModifier);
  const agentTypes = isScoped
    ? scoped.agentTypeDistribution(db, sources, providers)
    : all(UNSCOPED_SQL.agentTypeDistribution);
  const overview = isScoped
    ? scoped.statsOverview(db, sources, providers)
    : one(scoped.globalStatsSql(db));
  const agentsByStatus = isScoped
    ? scoped.agentStatusCounts(db, sources, providers)
    : all(scoped.AGENT_STATUS_COUNTS_SQL);
  const sessionsByStatus = isScoped
    ? scoped.sessionStatusCounts(db, sources, providers)
    : all(scoped.SESSION_STATUS_COUNTS_SQL);
  const totalSubagents = isScoped
    ? scoped.totalSubagentCount(db, sources, providers)
    : one(UNSCOPED_SQL.totalSubagentCount);
  const eventTypes = isScoped
    ? scoped.eventTypeCounts(db, sources, providers)
    : all(UNSCOPED_SQL.eventTypeCounts);
  const avgEvents = isScoped
    ? scoped.avgEventsPerSession(db, sources, providers)
    : one(UNSCOPED_SQL.avgEventsPerSession);
  // The owning session's start date prices each bucket at the rate effective
  // when it was used (date-effective promo rates, e.g. Sonnet 5 intro).
  const tokenUsage = scoped.tokenUsageForPricing(db, sources, providers);

  return {
    metrics: {
      tokens: {
        total_input: tokenTotals?.total_input ?? 0,
        total_output: tokenTotals?.total_output ?? 0,
        total_cache_read: tokenTotals?.total_cache_read ?? 0,
        total_cache_write: tokenTotals?.total_cache_write ?? 0,
      },
      tool_usage: toolUsage,
      daily_events: dailyEvents,
      daily_sessions: dailySessions,
      agent_types: agentTypes,
      event_types: eventTypes,
      avg_events_per_session: avgEvents?.avg ?? 0,
      total_subagents: totalSubagents?.count ?? 0,
      overview,
      agents_by_status: Object.fromEntries(agentsByStatus.map((r) => [r.status, r.count])),
      sessions_by_status: Object.fromEntries(sessionsByStatus.map((r) => [r.status, r.count])),
    },
    pricing: { tokenUsage, ...readPricingRules(db) },
  };
}

module.exports = { analyticsAggregate };
