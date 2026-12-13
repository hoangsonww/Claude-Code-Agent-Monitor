/**
 * @file Workflow pattern detection counts patterns in SQLite and returns only the top ten. The
 * result must match walking every session's subagent sequence in JavaScript, with both SQLite
 * drivers: the same counts, the order of patterns that tie on count, subagents that started at
 * the same moment, long sessions, and subagent types that contain the step separator or a NUL
 * character or are stored as blobs.
 * @author Son Nguyen <hoangson091104@gmail.com>
 */

const { after, describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), `ccam-workflow-patterns-${process.pid}-`));
const FILE = path.join(ROOT, "dashboard.db");
process.env.DASHBOARD_DB_PATH = FILE;

const { db } = require("../db");
const { workflowAggregate } = require("../lib/workflow-aggregate");
const Compat = require("../compat-sqlite");

let Native;
try {
  Native = require("better-sqlite3");
  new Native(":memory:").close();
} catch {
  Native = null;
}

const TYPES = ["Explore", "Plan", "general-purpose", "code-reviewer", "compaction"];
const ID_CHARS = "aZ0bY1cX2dW3";

let seed = 20261213;
function rand(n) {
  seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
  return (seed >>> 16) % n;
}

const insertSession = db.prepare(
  "INSERT INTO sessions (id, name, status, started_at, provider, source) VALUES (?, ?, ?, ?, ?, ?)"
);
const insertAgent = db.prepare(
  `INSERT INTO agents (id, session_id, name, type, subagent_type, status, started_at)
   VALUES (?, ?, ?, ?, ?, 'completed', ?)`
);

function craftedSession(id, source, types) {
  insertSession.run(id, id, "completed", "2026-12-02T00:00:00.000Z", "claude", source);
  types.forEach((type, i) => {
    const startedAt = new Date(Date.UTC(2026, 11, 2) + i * 1000).toISOString();
    insertAgent.run(`${id}-${i}`, id, "Sub", "subagent", type, startedAt);
  });
}

db.transaction(() => {
  // Session ids whose byte order differs from insertion order, few subagent types so patterns
  // tie on count, and start times drawn from four minutes so subagents often start together.
  const ids = new Set();
  while (ids.size < 600) {
    let id = "";
    for (let c = 0; c < 4; c++) id += ID_CHARS[rand(ID_CHARS.length)];
    ids.add(id);
  }
  for (const id of ids) {
    insertSession.run(
      id,
      id,
      rand(3) ? "completed" : "active",
      "2026-12-01T00:00:00.000Z",
      rand(4) ? "claude" : "codex",
      "local"
    );
    insertAgent.run(`${id}-main`, id, "Main", "main", null, "2026-12-01T00:00:00.000Z");
    const subagents = rand(8);
    for (let a = 0; a < subagents; a++) {
      const type = rand(10) ? TYPES[rand(TYPES.length)] : null;
      insertAgent.run(
        `${id}-${a}`,
        id,
        "Sub",
        "subagent",
        type,
        `2026-12-01T00:0${rand(4)}:00.000Z`
      );
    }
  }

  // Nine patterns that tie in a known order, a sequence seen once, and a type containing '→'.
  craftedSession("crafted-1", "crafted", ["A", "B", "C", "D"]);
  craftedSession("crafted-2", "crafted", ["A", "B", "C", "D"]);
  craftedSession("crafted-3", "crafted", ["E", "F", "G", "H"]);
  craftedSession("crafted-4", "crafted", ["x→y", "z"]);
  craftedSession("crafted-5", "crafted", ["x→y", "z"]);
  // Types bound as blobs, types with a NUL character, and two sessions of 1,000 subagents
  // that include a type with 500 separators.
  craftedSession("blob-1", "blob", [Buffer.from("P"), Buffer.from("Q")]);
  craftedSession("blob-2", "blob", [Buffer.from("P"), Buffer.from("Q")]);
  craftedSession("nul-1", "nul", ["A\u0000B", "C", "D"]);
  craftedSession("nul-2", "nul", ["A\u0000B", "C", "D"]);
  craftedSession("nul-3", "nul", ["E\u0000→F", "C", "D"]);
  const long = Array.from({ length: 999 }, (_, i) => TYPES[(i * i) % TYPES.length]);
  long.splice(500, 0, "x→".repeat(500) + "y");
  craftedSession("long-1", "long", long);
  craftedSession("long-2", "long", long.slice().reverse());
})();

after(() => {
  db.close();
  fs.rmSync(ROOT, { recursive: true, force: true });
});

// Every pattern with its count, in the order a walk first meets it: the full sequences, then
// per session its 2-step windows and then its 3-step windows.
function walkPatterns(sessionWhere, params) {
  const sequences = db
    .prepare(
      `SELECT session_id, GROUP_CONCAT(subagent_type, '→') as sequence
       FROM (
         SELECT session_id, subagent_type
         FROM agents
         WHERE type = 'subagent' AND subagent_type IS NOT NULL
           AND session_id IN (SELECT id FROM sessions s WHERE ${sessionWhere})
         ORDER BY session_id, started_at ASC
       )
       GROUP BY session_id
       HAVING COUNT(*) >= 2`
    )
    .all(...params);
  const counts = new Map();
  const add = (pattern) => counts.set(pattern, (counts.get(pattern) || 0) + 1);
  for (const { sequence } of sequences) add(sequence);
  for (const { sequence } of sequences) {
    const steps = sequence.split("→");
    for (let i = 0; i < steps.length - 1; i++) add(steps.slice(i, i + 2).join("→"));
    for (let i = 0; i < steps.length - 2; i++) add(steps.slice(i, i + 3).join("→"));
  }
  const total = db
    .prepare(`SELECT COUNT(*) as c FROM sessions s WHERE ${sessionWhere}`)
    .get(...params).c;
  return [...counts.entries()]
    .filter(([, count]) => count >= 2)
    .sort((a, b) => b[1] - a[1])
    .map(([pattern, count]) => ({
      steps: pattern.split("→"),
      count,
      percentage: total > 0 ? +((count / total) * 100).toFixed(1) : 0,
    }));
}

const SCOPES = [
  ["unscoped", null, "1=1", []],
  ["active", { status: "active" }, "s.status = ?", ["active"]],
  ["completed", { status: "completed" }, "s.status = ?", ["completed"]],
  ["codex", { providers: ["codex"] }, "s.provider IN (?)", ["codex"]],
  [
    "completed claude",
    { status: "completed", providers: ["claude"] },
    "s.status = ? AND s.provider IN (?)",
    ["completed", "claude"],
  ],
  ["crafted", { sources: ["crafted"] }, "s.source IN (?)", ["crafted"]],
  ["blob", { sources: ["blob"] }, "s.source IN (?)", ["blob"]],
  ["nul", { sources: ["nul"] }, "s.source IN (?)", ["nul"]],
  ["long", { sources: ["long"] }, "s.source IN (?)", ["long"]],
];

// node:sqlite on Node 22 and 24 returns a text value only up to its first NUL, whatever the
// query, so patterns with a NUL can only be compared on drivers that return them whole.
function returnsTextWithNul(Constructor) {
  const probe = new Constructor(":memory:");
  try {
    const value = probe.prepare("SELECT 'a' || char(0) || 'b' as value").get().value;
    return value.length === 3;
  } finally {
    probe.close();
  }
}

describe("workflow patterns", () => {
  it("has subagents that start together and patterns that tie at the cut", () => {
    const together = db
      .prepare(
        `SELECT COUNT(*) as c FROM (
           SELECT session_id, started_at FROM agents
           WHERE type = 'subagent' AND subagent_type IS NOT NULL
           GROUP BY session_id, started_at HAVING COUNT(DISTINCT subagent_type) > 1)`
      )
      .get().c;
    assert.ok(together > 50, `${together} groups of subagents starting together`);
    const walked = walkPatterns("s.source = 'local'", []);
    assert.equal(walked[9].count, walked[10].count);
  });

  it("orders tied patterns as a left-to-right walk meets them", () => {
    const pattern = (steps, count) => ({ steps, count, percentage: (count / 5) * 100 });
    assert.deepEqual(walkPatterns("s.source IN (?)", ["crafted"]), [
      pattern(["x", "y", "z"], 4),
      pattern(["A", "B", "C", "D"], 2),
      pattern(["A", "B"], 2),
      pattern(["B", "C"], 2),
      pattern(["C", "D"], 2),
      pattern(["A", "B", "C"], 2),
      pattern(["B", "C", "D"], 2),
      pattern(["x", "y"], 2),
      pattern(["y", "z"], 2),
    ]);
  });

  for (const [driver, Constructor] of [
    ["native", Native],
    ["compat", Compat],
  ]) {
    for (const [label, scope, sessionWhere, params] of SCOPES) {
      let skip = !Constructor;
      if (Constructor && label === "nul" && !returnsTextWithNul(Constructor)) {
        skip = "this driver returns text only up to its first NUL";
      }
      it(`${driver}: matches walking every session (${label})`, { skip }, () => {
        const connection = new Constructor(FILE, { readonly: true });
        try {
          const { patterns } = workflowAggregate(connection, scope).patterns;
          assert.deepEqual(patterns, walkPatterns(sessionWhere, params).slice(0, 10));
        } finally {
          connection.close();
        }
      });
    }
  }
});
