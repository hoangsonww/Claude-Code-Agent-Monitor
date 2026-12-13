/**
 * @file The analytics and workflow aggregates run on the read-only worker, whose heap is capped.
 * Their memory there must not grow with the number of sessions: a 50,000-session history, each
 * session with usage, subagents and a compaction, still builds both bundles.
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
const SUBAGENT_TYPES = ["Explore", "Plan", "general-purpose", "code-reviewer"];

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
  const now = Date.now();
  db.transaction(() => {
    for (let i = 0; i < SESSIONS; i++) {
      const id = `scale-${String(i).padStart(6, "0")}`;
      const start = new Date(now - (i % 300) * 86400000);
      const at = (minutes) => new Date(start.getTime() + minutes * 60000).toISOString();
      insertSession.run(id, `Session ${i}`, at(0), at(30));
      insertAgent.run(`${id}-main`, id, "Main", "main", null, at(0), at(30), null);
      insertAgent.run(
        `${id}-a`,
        id,
        "A",
        "subagent",
        SUBAGENT_TYPES[i % 4],
        at(1),
        at(5),
        `${id}-main`
      );
      insertAgent.run(
        `${id}-b`,
        id,
        "B",
        "subagent",
        SUBAGENT_TYPES[(i + 1) % 4],
        at(6),
        at(9),
        `${id}-main`
      );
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
    assert.ok(bundle.patterns.patterns.length > 0);
  });
});
