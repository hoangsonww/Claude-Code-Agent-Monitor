/**
 * @file agent-cooccurrence.js
 * @description Directed subagent co-occurrence for the Workflows page: for each
 * pair of subagent types, how many times a subagent of the first type started
 * before one of the second in the same session. The cost grows with each
 * session's subagents times its distinct subagent types, not with the square of
 * its subagents.
 * @author Son Nguyen <hoangson091104@gmail.com>
 */

// Sessions with more subagents than this count pairs with a running total per
// type; shorter ones join their subagents pairwise, which is cheaper there.
const PAIRWISE_JOIN_MAX_SUBAGENTS = 64;

/**
 * The 40 heaviest source → target edges seen at least twice, heaviest first and
 * then by source and target.
 *
 * @param {object} db a better-sqlite3 or node:sqlite compat connection
 * @param {(column: string) => {clause: string, params: unknown[]}} sessionScope
 *   builds the ` AND ...` session filter for the given session_id column
 * @returns {{source: string, target: string, weight: number}[]}
 */
function agentCooccurrence(db, sessionScope) {
  const firstAgentSessions = sessionScope("a1.session_id");
  const longSessionAgents = sessionScope("session_id");

  // A long session groups its subagents by type and start time. For each group
  // and each type in the session, the window sums that type's subagents that
  // started strictly earlier: same-start subagents of the group's own type sort
  // after the rest, so a frame ending one row back leaves them out. Rows with a
  // NULL id stay out, as the pairwise join's id comparison leaves them out.
  // CROSS JOIN keeps a1 as the outer loop, so the long-session check runs once
  // per subagent rather than once per pair, whatever the planner's statistics.
  return db
    .prepare(
      `WITH long_sessions AS (
         SELECT session_id FROM agents
         WHERE type = 'subagent'
         GROUP BY session_id
         HAVING COUNT(*) > ?
       ),
       starts AS (
         SELECT session_id, subagent_type, started_at, COUNT(*) as agents
         FROM agents
         WHERE type = 'subagent' AND subagent_type IS NOT NULL AND subagent_type != 'compaction'
           AND id IS NOT NULL AND session_id IN long_sessions${longSessionAgents.clause}
         GROUP BY session_id, subagent_type, started_at
       ),
       session_types AS (
         SELECT DISTINCT session_id, subagent_type as source FROM starts
       ),
       earlier AS (
         SELECT t.source, a.subagent_type as target, a.agents,
                SUM(CASE WHEN a.subagent_type = t.source THEN a.agents ELSE 0 END) OVER (
                  PARTITION BY a.session_id, t.source
                  ORDER BY a.started_at, a.subagent_type = t.source
                  ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING
                ) as started_before
         FROM starts a JOIN session_types t ON t.session_id = a.session_id
       ),
       weights AS (
         SELECT a1.subagent_type as source, a2.subagent_type as target, COUNT(*) as weight
         FROM agents a1
         CROSS JOIN agents a2 ON a1.session_id = a2.session_id
           AND a1.started_at < a2.started_at
           AND a1.id != a2.id
         WHERE a1.type = 'subagent' AND a2.type = 'subagent'
           AND a1.subagent_type IS NOT NULL AND a2.subagent_type IS NOT NULL
           AND a1.subagent_type != 'compaction' AND a2.subagent_type != 'compaction'
           AND a1.session_id NOT IN long_sessions${firstAgentSessions.clause}
         GROUP BY a1.subagent_type, a2.subagent_type
         UNION ALL
         SELECT source, target, SUM(agents * started_before)
         FROM earlier
         GROUP BY source, target
       )
       SELECT source, target, SUM(weight) as weight
       FROM weights
       GROUP BY source, target
       HAVING SUM(weight) >= 2
       ORDER BY weight DESC, source, target
       LIMIT 40`
    )
    .all(PAIRWISE_JOIN_MAX_SUBAGENTS, ...longSessionAgents.params, ...firstAgentSessions.params);
}

module.exports = { agentCooccurrence, PAIRWISE_JOIN_MAX_SUBAGENTS };
