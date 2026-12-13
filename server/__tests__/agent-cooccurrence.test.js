/**
 * @file Subagent co-occurrence counts long sessions with a running total per type instead
 * of joining every subagent with every later one. The result must match the pairwise join
 * on both SQLite drivers: the same weights, the same order of edges that tie on weight,
 * subagents that start at the same moment, and sessions on either side of the threshold.
 * @author Son Nguyen <hoangson091104@gmail.com>
 */

const { describe, it, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "agent-cooccurrence-"));
const FILE = path.join(ROOT, "dashboard.db");
process.env.DASHBOARD_DB_PATH = FILE;

const { db } = require("../db");
const { agentCooccurrence, PAIRWISE_JOIN_MAX_SUBAGENTS } = require("../lib/agent-cooccurrence");
const Compat = require("../compat-sqlite");

let Native = null;
try {
  Native = require("better-sqlite3");
  new Native(":memory:").close();
} catch {
  Native = null;
}

const TYPES = Array.from({ length: 40 }, (_, i) => `example-plugin:subagent-type-${i}`);
let seed = 20261213;
function random(n) {
  seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
  return (seed >>> 8) % n;
}

const insertSession = db.prepare(
  "INSERT INTO sessions (id, name, status, started_at, provider, source) VALUES (?, ?, ?, '2026-12-01T00:00:00.000Z', ?, ?)"
);
const insertAgent = db.prepare(
  "INSERT INTO agents (id, session_id, name, type, subagent_type, status, started_at) VALUES (?, ?, 'Agent', ?, ?, 'completed', ?)"
);

// Most agents are subagents with a known type; some are main agents, compactions,
// untyped or without an id, which the edges leave out. The boundary sessions get no
// id-less rows, so their subagent counts stay exact. Few distinct start times make
// ties common.
function addSession(id, subagents, startSlots, source = "local", withoutIds = true) {
  const status = random(3) === 0 ? "active" : "completed";
  const provider = random(4) === 0 ? "codex" : "claude";
  insertSession.run(id, id, status, provider, source);
  for (let i = 0; i < subagents; i++) {
    const roll = random(20);
    let type = TYPES[random(TYPES.length)];
    if (roll === 0) type = "compaction";
    if (roll === 1) type = null;
    if (roll === 2) type = Buffer.from(TYPES[0]);
    const startedAt = new Date(Date.UTC(2026, 11, 1) + random(startSlots) * 1000).toISOString();
    insertAgent.run(`${id}-${i}`, id, "subagent", type, startedAt);
    if (random(8) === 0) insertAgent.run(`${id}-main-${i}`, id, "main", null, startedAt);
    if (withoutIds && random(40) === 0) insertAgent.run(null, id, "subagent", TYPES[0], startedAt);
  }
}

db.transaction(() => {
  for (let s = 0; s < 400; s++) addSession(`short-${s}`, 2 + random(7), 4);
  addSession("boundary-at", PAIRWISE_JOIN_MAX_SUBAGENTS, 20, "long", false);
  addSession("boundary-over", PAIRWISE_JOIN_MAX_SUBAGENTS + 1, 20, "long", false);
  for (let s = 0; s < 4; s++) addSession(`long-${s}`, 300 + random(200), 60, "long");
  addSession("long-1500", 1500, 400, "long");
  addSession("long-two-starts", 900, 2, "long");
})();

after(() => {
  db.close();
  fs.rmSync(ROOT, { recursive: true, force: true });
});

// The pairwise join this module replaced, run on the same connection.
function pairwiseJoin(connection, scope, limit = 40) {
  const filter = scope("a1.session_id");
  return connection
    .prepare(
      `SELECT a1.subagent_type as source, a2.subagent_type as target,
              COUNT(*) as weight
       FROM agents a1
       JOIN agents a2 ON a1.session_id = a2.session_id
         AND a1.started_at < a2.started_at
         AND a1.id != a2.id
       WHERE a1.type = 'subagent' AND a2.type = 'subagent'
         AND a1.subagent_type IS NOT NULL AND a2.subagent_type IS NOT NULL
         AND a1.subagent_type != 'compaction' AND a2.subagent_type != 'compaction'${filter.clause}
       GROUP BY a1.subagent_type, a2.subagent_type
       HAVING weight >= 2
       ORDER BY weight DESC
       LIMIT ${limit}`
    )
    .all(...filter.params);
}

const everySession = () => ({ clause: "", params: [] });
function sessionsWhere(where, params) {
  return (column) => ({
    clause: ` AND ${column} IN (SELECT id FROM sessions WHERE ${where})`,
    params,
  });
}
const SCOPES = [
  ["every session", everySession],
  ["completed", sessionsWhere("status = ?", ["completed"])],
  ["active", sessionsWhere("status = ?", ["active"])],
  ["codex", sessionsWhere("provider IN (?)", ["codex"])],
  ["short sessions only", sessionsWhere("source = ?", ["local"])],
  ["long sessions only", sessionsWhere("source = ?", ["long"])],
  [
    "completed claude local",
    sessionsWhere("status = ? AND provider = ? AND source = ?", ["completed", "claude", "local"]),
  ],
];

describe("agent co-occurrence", () => {
  it("has sessions at and over the threshold, id-less subagents and edges that tie at the cut", () => {
    const subagents = db.prepare(
      "SELECT COUNT(*) as count FROM agents WHERE type = 'subagent' AND session_id = ?"
    );
    assert.equal(subagents.get("boundary-at").count, PAIRWISE_JOIN_MAX_SUBAGENTS);
    assert.equal(subagents.get("boundary-over").count, PAIRWISE_JOIN_MAX_SUBAGENTS + 1);
    const withoutIds = db.prepare("SELECT COUNT(*) as count FROM agents WHERE id IS NULL").get();
    assert.ok(withoutIds.count > 0);
    const edges = pairwiseJoin(db, sessionsWhere("source = ?", ["local"]), 41);
    assert.equal(edges.length, 41);
    assert.equal(edges[39].weight, edges[40].weight);
  });

  for (const [driver, Constructor] of [
    ["native", Native],
    ["compat", Compat],
  ]) {
    for (const [label, scope] of SCOPES) {
      it(`${driver}: matches the pairwise join (${label})`, { skip: !Constructor }, () => {
        const connection = new Constructor(FILE, { readonly: true });
        try {
          assert.deepEqual(agentCooccurrence(connection, scope), pairwiseJoin(connection, scope));
        } finally {
          connection.close();
        }
      });
    }
  }
});
