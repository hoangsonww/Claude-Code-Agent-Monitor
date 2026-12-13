/**
 * @file The analytics and workflow aggregates run on the read-only worker, whose heap is capped.
 * Their memory there must not grow with the number of sessions: a 50,000-session history, each
 * session with usage, tool events, a compaction and its own sequence of subagents, still builds
 * both bundles.
 * @author Son Nguyen <hoangson091104@gmail.com>
 */

const { after, before, describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), `ccam-aggregate-scale-${process.pid}-`));
process.env.DASHBOARD_DB_PATH = path.join(ROOT, "dashboard.db");

const { db, readAnalyticsAggregate, readWorkflowAggregate } = require("../db");

const SESSIONS = 50000;
// Each session runs one subagent per digit of its index, so every session has a different
// sequence and the pattern counts cannot collapse to a few distinct sequences. Plugin agents
// carry the plugin's name, which makes each sequence a few hundred bytes.
const SUBAGENT_TYPES = Array.from({ length: 10 }, (_, d) => `example-plugin:subagent-type-${d}`);
const SEQUENCE_DIGITS = 6;

before(() => {
  const insertSession = db.prepare(
    `INSERT INTO sessions (id, name, status, model, started_at, ended_at, provider, source)
     VALUES (?, ?, 'completed', 'claude-sonnet-5', ?, ?, 'claude', 'local')`
  );
  const insertAgent = db.prepare(
    `INSERT INTO agents (id, session_id, name, type, subagent_type, status, started_at, ended_at, parent_agent_id)
     VALUES (?, ?, ?, ?, ?, 'completed', ?, ?, ?)`
  );
  const insertUsage = db.prepare(
    "INSERT INTO token_usage (session_id, model, input_tokens, output_tokens) VALUES (?, ?, ?, ?)"
  );
  const insertEvent = db.prepare(
    "INSERT INTO events (session_id, event_type, tool_name, created_at) VALUES (?, ?, ?, ?)"
  );
  const now = Date.now();
  db.transaction(() => {
    for (let i = 0; i < SESSIONS; i++) {
      const id = `scale-${String(i).padStart(6, "0")}`;
      const start = new Date(now - (i % 300) * 86400000);
      const at = (minutes) => new Date(start.getTime() + minutes * 60000).toISOString();
      insertSession.run(id, `Session ${i}`, at(0), at(30));
      insertAgent.run(`${id}-main`, id, "Main", "main", null, at(0), at(30), null);
      const digits = String(i).padStart(SEQUENCE_DIGITS, "0");
      for (let d = 0; d < SEQUENCE_DIGITS; d++) {
        const type = SUBAGENT_TYPES[Number(digits[d])];
        insertAgent.run(
          `${id}-s${d}`,
          id,
          type,
          "subagent",
          type,
          at(1 + d),
          at(2 + d),
          `${id}-main`
        );
      }
      // Read, a non-tool event, Edit, Read: one Read→Edit and one Edit→Read transition.
      insertEvent.run(id, "PreToolUse", "Read", at(1));
      insertEvent.run(id, "Notification", null, at(2));
      insertEvent.run(id, "PreToolUse", "Edit", at(3));
      insertEvent.run(id, "PreToolUse", "Read", at(4));
      insertAgent.run(
        `${id}-c`,
        id,
        "Compaction",
        "subagent",
        "compaction",
        at(10),
        at(10),
        `${id}-main`
      );
      insertUsage.run(id, "claude-sonnet-5-20260801", 1000 + i, 100 + i);
    }
  })();
});

after(() => {
  db.close();
  fs.rmSync(ROOT, { recursive: true, force: true });
});

describe("read-only aggregates at scale", { timeout: 120000 }, () => {
  it("builds the analytics bundle", async () => {
    const { metrics, pricing } = await readAnalyticsAggregate({
      sources: null,
      providers: null,
      tzModifier: "+0 minutes",
    });
    assert.equal(metrics.overview.total_sessions, SESSIONS);
    assert.ok(pricing.tokenUsage.length <= 300, `${pricing.tokenUsage.length} usage groups`);
  });

  it("builds the workflows bundle", async () => {
    const bundle = await readWorkflowAggregate({ status: null, providers: null, sources: null });
    assert.equal(bundle.stats.totalSessions, SESSIONS);
    assert.equal(bundle.stats.totalCompactions, SESSIONS);
    assert.equal(bundle.compaction.sessionsWithCompactions, SESSIONS);
    assert.equal(bundle.compaction.perSession.length, 50);
    assert.equal(bundle.stats.avgDurationSec, 1800);
    assert.equal(bundle.stats.avgDepth, 1);
    assert.equal(bundle.patterns.patterns.length, 10);
    const transitions = bundle.toolFlow.transitions.map(({ source, target, value }) => ({
      source,
      target,
      value,
    }));
    assert.deepEqual(transitions, [
      { source: "Edit", target: "Read", value: SESSIONS },
      { source: "Read", target: "Edit", value: SESSIONS },
    ]);
  });
});
