/**
 * @file Express router for analytics endpoints, providing aggregated statistics on token usage, tool usage, daily events/sessions, agent types, and more. The aggregates run on the read-only worker (see lib/analytics-aggregate.js) and are returned in a structured JSON format for frontend consumption.
 * @author Son Nguyen <hoangson091104@gmail.com>
 */

const { Router } = require("express");
const { readAnalyticsAggregate } = require("../db");
const { parseSources } = require("../lib/source-filter");
const { parseProviders } = require("../lib/provider-filter");

const { calculateProviderCost } = require("./pricing");

const router = Router();

router.get("/", async (req, res, next) => {
  try {
    // Client sends tz_offset (minutes from getTimezoneOffset(), e.g. 420 for PDT)
    // Negate it to get the SQLite modifier: 420 → '-420 minutes'
    const rawOffset = parseInt(req.query.tz_offset, 10);
    const tzModifier = Number.isFinite(rawOffset) ? `${-rawOffset} minutes` : "+0 minutes";

    // Data-scope: restrict every metric to a subset of source machines when the
    // user has chosen one.
    const sources = parseSources(req);
    const providers = parseProviders(req);
    const { metrics, pricing } = await readAnalyticsAggregate({ sources, providers, tzModifier });

    // Usage and rate cards come from the same snapshot, so a pricing edit during
    // the read cannot price old usage with a newer rate card.
    const totalCost = calculateProviderCost(
      pricing.tokenUsage,
      pricing.rules,
      pricing.gptRules,
      pricing.cursorRules
    ).total_cost;

    res.json({
      tokens: metrics.tokens,
      total_cost: totalCost,
      tool_usage: metrics.tool_usage,
      daily_events: metrics.daily_events,
      daily_sessions: metrics.daily_sessions,
      agent_types: metrics.agent_types,
      event_types: metrics.event_types,
      avg_events_per_session: metrics.avg_events_per_session,
      total_subagents: metrics.total_subagents,
      overview: metrics.overview,
      agents_by_status: metrics.agents_by_status,
      sessions_by_status: metrics.sessions_by_status,
    });
  } catch (error) {
    next(error);
  }
});

module.exports = router;
