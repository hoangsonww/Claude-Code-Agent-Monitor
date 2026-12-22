/**
 * @file Regression tests for issue #427: a subagent row stayed `working` for
 * ever when no SubagentStop hook arrived for it.
 *
 * Real case: a foreground web-fetch subagent finished by calling
 * SubagentHandback; the dashboard saw PreToolUse Agent and the handback's
 * Pre/PostToolUse, but no SubagentStop. Its agent-<id>.meta.json said
 * `"finished": true`. A later SubagentStop for an unrelated internal agent
 * (no transcript, empty agent_type) then completed it via the "oldest working"
 * fallback — the wrong row, by luck.
 *
 * These tests drive the real hook route and verify that:
 *   1. PostToolUse SubagentHandback (with agent_id) completes exactly that
 *      subagent, matched through its meta file's toolUseId.
 *   2. The watchdog sweep completes a stuck row whose meta says finished,
 *      with no hook at all, and leaves other working subagents alone.
 *   3. The description fallback never completes a later re-run that reuses
 *      the same description, an overlapping run, or a row whose recorded
 *      spawn id contradicts the meta's; ended_at never precedes started_at.
 *   4. A SubagentStop for an agent this session has no meta for does not
 *      complete an unrelated working subagent, even one that shares its type,
 *      description or prompt. Sessions without metas keep the heuristics.
 *   5. A malformed meta (named pipe, directory, oversized) is skipped and
 *      cannot stall the hook, the watchdog or the dashboard.
 *
 * @author Son Nguyen <hoangson091104@gmail.com>
 */

const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const fs = require("fs");
const os = require("os");
const http = require("http");
const { execFile, execFileSync } = require("child_process");
const { promisify } = require("util");

const TEST_DB = path.join(os.tmpdir(), `subagent-finish-${Date.now()}-${process.pid}.db`);
process.env.DASHBOARD_DB_PATH = TEST_DB;
process.env.DASHBOARD_LIVENESS_PROBE = "0";

const { createApp, startServer } = require("../index");
const { db, stmts } = require("../db");
const hooksRouter = require("../routes/hooks");
const subagentFinish = require("../lib/subagent-finish");

const PROJECT_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "subagent-finish-proj-"));

let server;
let BASE;

function request(urlPath, body) {
  return new Promise((resolve, reject) => {
    const url = new URL(urlPath, BASE);
    const req = http.request(
      {
        hostname: url.hostname,
        port: url.port,
        path: url.pathname,
        method: "POST",
        headers: { "Content-Type": "application/json" },
      },
      (res) => {
        let out = "";
        res.on("data", (c) => (out += c));
        res.on("end", () => resolve({ status: res.statusCode, body: out }));
      }
    );
    req.on("error", reject);
    req.write(JSON.stringify(body));
    req.end();
  });
}

const hook = (hook_type, data) => request("/api/hooks/event", { hook_type, data });
// Let the hook route's setImmediate follow-ups run.
const settle = () => new Promise((r) => setTimeout(r, 50));

function transcriptFor(sid) {
  const p = path.join(PROJECT_DIR, `${sid}.jsonl`);
  fs.writeFileSync(p, "");
  return p;
}

// `mtime` pins the file's write time. Tests that rely on the description
// fallback's "started before the meta was written" bound set it explicitly:
// on Linux a freshly written file's mtime can trail the DB clock by a few ms.
function writeMeta(sid, claudeAgentId, meta, mtime) {
  const dir = path.join(PROJECT_DIR, sid, "subagents");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `agent-${claudeAgentId}.meta.json`);
  fs.writeFileSync(file, JSON.stringify(meta));
  if (mtime) fs.utimesSync(file, mtime, mtime);
}

function subagentsOf(sid) {
  return db
    .prepare("SELECT * FROM agents WHERE session_id = ? AND type = 'subagent' ORDER BY started_at")
    .all(sid);
}

function byName(sid, name) {
  const rows = subagentsOf(sid).filter((a) => a.name === name);
  assert.equal(rows.length, 1, `expected exactly one subagent named ${name}`);
  return rows[0];
}

async function startSession(sid) {
  const transcript_path = transcriptFor(sid);
  await hook("SessionStart", { session_id: sid, transcript_path });
  await hook("UserPromptSubmit", { session_id: sid, transcript_path, prompt: "go" });
  return transcript_path;
}

async function spawn(sid, transcript_path, { description, subagent_type, tool_use_id }) {
  await hook("PreToolUse", {
    session_id: sid,
    transcript_path,
    tool_name: "Agent",
    tool_use_id,
    tool_input: { description, subagent_type, prompt: `Do: ${description}` },
  });
}

before(async () => {
  server = await startServer(createApp(), 0);
  BASE = `http://127.0.0.1:${server.address().port}`;
});

after(() => {
  if (server) server.close();
  try {
    fs.rmSync(PROJECT_DIR, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      fs.unlinkSync(TEST_DB + suffix);
    } catch {
      /* ignore — the db handle may still be open on Windows */
    }
  }
});

describe("issue #427: subagents complete without SubagentStop", () => {
  it("PostToolUse SubagentHandback completes exactly the handing-back subagent", async () => {
    const sid = "finish-handback";
    const tp = await startSession(sid);
    await spawn(sid, tp, {
      description: "Check Star Wars Episode II title dash",
      subagent_type: "web-fetch",
      tool_use_id: "toolu_star_wars",
    });
    await spawn(sid, tp, {
      description: "Unrelated background reviewer",
      subagent_type: "web-fetch",
      tool_use_id: "toolu_other",
    });
    writeMeta(sid, "a97d14d186f5c05a4", {
      agentType: "web-fetch",
      description: "Check Star Wars Episode II title dash",
      toolUseId: "toolu_star_wars",
      requestShape: "foreground",
    });

    await hook("PostToolUse", {
      session_id: sid,
      transcript_path: tp,
      tool_name: "SubagentHandback",
      agent_id: "a97d14d186f5c05a4",
      agent_type: "web-fetch",
      tool_use_id: "toolu_handback",
    });
    await settle();

    assert.equal(byName(sid, "Check Star Wars Episode II title dash").status, "completed");
    assert.ok(byName(sid, "Check Star Wars Episode II title dash").ended_at);
    assert.equal(byName(sid, "Unrelated background reviewer").status, "working");
  });

  it("the watchdog sweep completes an already-stuck row whose meta says finished", async () => {
    const sid = "finish-sweep";
    const tp = await startSession(sid);
    await spawn(sid, tp, {
      description: "Stuck foreground fetch",
      subagent_type: "web-fetch",
      tool_use_id: "toolu_stuck",
    });
    await spawn(sid, tp, {
      description: "Still running",
      subagent_type: "web-fetch",
      tool_use_id: "toolu_running",
    });
    // Both have meta files; only one has finished.
    writeMeta(sid, "aaaa1111", {
      description: "Stuck foreground fetch",
      toolUseId: "toolu_stuck",
      finished: true,
    });
    writeMeta(sid, "bbbb2222", { description: "Still running", toolUseId: "toolu_running" });

    assert.equal(byName(sid, "Stuck foreground fetch").status, "working", "precondition");
    await hooksRouter.watchdogCheck();

    assert.equal(byName(sid, "Stuck foreground fetch").status, "completed");
    assert.equal(byName(sid, "Still running").status, "working");
  });

  it("description fallback never completes a later re-run with the same description", async () => {
    const sid = "finish-rerun";
    const tp = await startSession(sid);
    // Spawn events without tool_use_id force the description fallback.
    await spawn(sid, tp, { description: "Retry me", subagent_type: "Explore" });
    const first = byName(sid, "Retry me");
    writeMeta(
      sid,
      "cccc3333",
      { description: "Retry me", finished: true },
      new Date(Date.now() + 5_000)
    );
    await hooksRouter.watchdogCheck();
    assert.equal(stmts.getAgent.get(first.id).status, "completed");

    // A second run reuses the description and starts after the first meta was
    // written. The first run's finished meta must not complete it.
    const past = new Date(Date.now() - 60_000);
    fs.utimesSync(path.join(PROJECT_DIR, sid, "subagents", "agent-cccc3333.meta.json"), past, past);
    await spawn(sid, tp, { description: "Retry me", subagent_type: "Explore" });
    const second = subagentsOf(sid).find((a) => a.name === "Retry me" && a.status === "working");
    assert.ok(second, "precondition: re-run is working");
    await hooksRouter.watchdogCheck();
    assert.equal(stmts.getAgent.get(second.id).status, "working");
  });

  it("description fallback never picks a row whose recorded spawn id differs", async () => {
    const sid = "finish-conflicting-spawn-id";
    const tp = await startSession(sid);
    // Parent and child share the description; only the parent's spawn hook
    // (with its tool_use_id) reached the dashboard.
    await spawn(sid, tp, {
      description: "Review",
      subagent_type: "general-purpose",
      tool_use_id: "toolu_review_parent",
    });
    const parent = byName(sid, "Review");
    writeMeta(
      sid,
      "c1d2c1d2",
      { description: "Review", toolUseId: "toolu_review_child", finished: true },
      new Date(Date.now() + 5_000)
    );

    await hooksRouter.watchdogCheck();
    assert.equal(stmts.getAgent.get(parent.id).status, "working");
  });

  it("description fallback never completes a run that started after the meta was written", async () => {
    const sid = "finish-strict-bound";
    const tp = await startSession(sid);
    // An earlier run (spawn hook lost) finished one second ago; a new run with
    // the same description and no spawn id starts now.
    writeMeta(
      sid,
      "e1e1e1e1",
      { description: "Late job", toolUseId: "toolu_lost", finished: true },
      new Date(Date.now() - 1_000)
    );
    await spawn(sid, tp, { description: "Late job", subagent_type: "Explore" });
    const row = byName(sid, "Late job");

    await hooksRouter.watchdogCheck();
    assert.equal(stmts.getAgent.get(row.id).status, "working");
  });

  it("never stores ended_at before started_at", async () => {
    const sid = "finish-ended-after-started";
    const tp = await startSession(sid);
    await spawn(sid, tp, {
      description: "Quick fetch",
      subagent_type: "web-fetch",
      tool_use_id: "toolu_quick",
    });
    const row = byName(sid, "Quick fetch");
    // Exact spawn-id match, but the file's mtime trails the row's start.
    writeMeta(
      sid,
      "f1f1f1f1",
      { description: "Quick fetch", toolUseId: "toolu_quick", finished: true },
      new Date(Date.parse(row.started_at) - 10_000)
    );

    await hooksRouter.watchdogCheck();
    const done = stmts.getAgent.get(row.id);
    assert.equal(done.status, "completed");
    assert.ok(Date.parse(done.ended_at) >= Date.parse(done.started_at), "ended_at >= started_at");
  });

  it("description fallback never reassigns a finished run's meta to an overlapping run", async () => {
    const sid = "finish-overlap";
    const tp = await startSession(sid);
    // Two overlapping runs share a description; neither spawn has a tool_use_id.
    await spawn(sid, tp, { description: "Review", subagent_type: "Explore" });
    await spawn(sid, tp, { description: "Review", subagent_type: "general-purpose" });
    const [a, b] = subagentsOf(sid);
    // A finishes: its SubagentStop matches by type, then its meta says finished.
    await hook("SubagentStop", { session_id: sid, transcript_path: tp, agent_type: "Explore" });
    await settle();
    assert.equal(stmts.getAgent.get(a.id).status, "completed", "precondition");
    writeMeta(sid, "abab0000", { description: "Review", finished: true });

    await hooksRouter.watchdogCheck();
    assert.equal(stmts.getAgent.get(b.id).status, "working");
  });

  it("an imported nested Agent call under a parent never identifies the child", async () => {
    const sid = "finish-imported";
    const tp = await startSession(sid);
    await spawn(sid, tp, {
      description: "Parent orchestrator",
      subagent_type: "general-purpose",
      tool_use_id: "toolu_parent",
    });
    const parent = byName(sid, "Parent orchestrator");
    // The JSONL importer records the parent's own Agent call (spawning a child
    // whose spawn hook never arrived) under the PARENT's agent id.
    db.prepare(
      "INSERT INTO events (session_id, agent_id, event_type, tool_name, summary, data) VALUES (?, ?, 'PreToolUse', 'Agent', 'imported', ?)"
    ).run(
      sid,
      parent.id,
      JSON.stringify({ imported: true, source: "subagent_jsonl", tool_use_id: "toolu_child" })
    );
    writeMeta(sid, "c0c0c0c0", {
      description: "Nested child",
      toolUseId: "toolu_child",
      finished: true,
    });

    await hooksRouter.watchdogCheck();
    assert.equal(stmts.getAgent.get(parent.id).status, "working");
  });

  it("a SubagentStop for an agent with no meta does not complete an unrelated subagent", async () => {
    const sid = "finish-stray-stop";
    const tp = await startSession(sid);
    await spawn(sid, tp, {
      description: "Long background job",
      subagent_type: "general-purpose",
      tool_use_id: "toolu_long",
    });
    writeMeta(sid, "dddd4444", { description: "Long background job", toolUseId: "toolu_long" });

    // Internal agent: no transcript, no meta, empty agent_type.
    await hook("SubagentStop", {
      session_id: sid,
      transcript_path: tp,
      agent_id: "abd8c3b2fdaabfb15",
      agent_type: "",
    });
    await settle();

    assert.equal(byName(sid, "Long background job").status, "working");
  });

  // Each heuristic on its own, so one that still ran could not hide behind another.
  for (const [heuristic, extra] of [
    ["type", { agent_type: "general-purpose" }],
    ["description", { agent_type: "", description: "Shared work" }],
    ["task", { agent_type: "", prompt: "Do: Shared work" }],
  ]) {
    it(`an unknown agent's SubagentStop never completes a running one by ${heuristic}`, async () => {
      const sid = `finish-unknown-${heuristic}`;
      const tp = await startSession(sid);
      await spawn(sid, tp, {
        description: "Shared work",
        subagent_type: "general-purpose",
        tool_use_id: "toolu_shared",
      });
      const stop = { session_id: sid, transcript_path: tp, agent_id: "9999ffff", ...extra };
      writeMeta(sid, "7777aaaa", { description: "Shared work", toolUseId: "toolu_shared" });

      await hook("SubagentStop", stop);
      await settle();
      assert.equal(byName(sid, "Shared work").status, "working");

      // The running agent's own meta still completes it.
      writeMeta(sid, "7777aaaa", {
        description: "Shared work",
        toolUseId: "toolu_shared",
        finished: true,
      });
      await hooksRouter.watchdogCheck();
      assert.equal(byName(sid, "Shared work").status, "completed");
    });

    it(`a session without metas still matches a SubagentStop by ${heuristic}`, async () => {
      const sid = `finish-legacy-${heuristic}`;
      const tp = await startSession(sid);
      // An older row, so the oldest-working fallback would pick the wrong one.
      await spawn(sid, tp, { description: "Older job", subagent_type: "Explore" });
      await spawn(sid, tp, { description: "Shared work", subagent_type: "general-purpose" });

      await hook("SubagentStop", {
        session_id: sid,
        transcript_path: tp,
        agent_id: "9999ffff",
        ...extra,
      });
      await settle();
      assert.equal(byName(sid, "Shared work").status, "completed");
      assert.equal(byName(sid, "Older job").status, "working");
    });
  }

  it("skips a meta that is a directory or oversized", async () => {
    const sid = "finish-bad-metas";
    const tp = await startSession(sid);
    const meta = { description: "Bad meta", toolUseId: "toolu_bad", finished: true };
    await spawn(sid, tp, { ...meta, subagent_type: "Explore", tool_use_id: "toolu_bad" });
    writeMeta(sid, "0b160000", { ...meta, padding: "x".repeat(64 * 1024) });
    fs.mkdirSync(path.join(PROJECT_DIR, sid, "subagents", "agent-0d120000.meta.json"));

    for (const agent_id of ["0b160000", "0d120000"]) {
      const res = await hook("SubagentStop", {
        session_id: sid,
        transcript_path: tp,
        agent_id,
        agent_type: "Explore",
      });
      assert.equal(res.status, 200);
    }
    await hooksRouter.watchdogCheck();
    assert.equal(byName(sid, "Bad meta").status, "working");

    // A readable meta next to them still works.
    writeMeta(sid, "600d0000", meta);
    await hooksRouter.watchdogCheck();
    assert.equal(byName(sid, "Bad meta").status, "completed");
  });

  it(
    "a named-pipe meta cannot stall the hook, the watchdog or the dashboard",
    { skip: process.platform === "win32" && "mkfifo is not available on Windows" },
    async () => {
      // A blocking open would freeze this process's event loop, so the server
      // runs in a child that can be killed when the timeout expires.
      const sid = "finish-fifo";
      const tp = transcriptFor(sid);
      const dir = path.join(PROJECT_DIR, sid, "subagents");
      fs.mkdirSync(dir, { recursive: true });
      execFileSync("mkfifo", [path.join(dir, "agent-f1f0f1f0.meta.json")]);
      const script = `
        const root = ${JSON.stringify(path.join(__dirname, ".."))};
        const { createApp, startServer } = require(root + "/index");
        const hooksRouter = require(root + "/routes/hooks");
        (async () => {
          const server = await startServer(createApp(), 0);
          const base = "http://127.0.0.1:" + server.address().port;
          const ids = ${JSON.stringify({ session_id: sid, transcript_path: tp })};
          const hook = (hook_type, data) =>
            fetch(base + "/api/hooks/event", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ hook_type, data: { ...ids, ...data } }),
            });
          await hook("SessionStart", {});
          await hook("UserPromptSubmit", { prompt: "go" });
          await hook("PreToolUse", {
            tool_name: "Agent",
            tool_use_id: "toolu_fifo",
            tool_input: { description: "Piped", subagent_type: "Explore", prompt: "p" },
          });
          const stop = await hook("SubagentStop", { agent_id: "f1f0f1f0", agent_type: "Explore" });
          await hooksRouter.watchdogCheck();
          const health = await fetch(base + "/api/health");
          const row = require(root + "/db")
            .db.prepare("SELECT status FROM agents WHERE type = 'subagent'")
            .get();
          console.log("RESULT " + JSON.stringify([stop.status, health.status, row.status]));
          process.exit(0);
        })();
      `;
      const { stdout } = await promisify(execFile)(process.execPath, ["-e", script], {
        encoding: "utf8",
        timeout: 20000,
        killSignal: "SIGKILL",
        env: { ...process.env, DASHBOARD_DB_PATH: path.join(PROJECT_DIR, "fifo.db") },
      });
      assert.match(stdout, /RESULT \[200,200,"working"\]/);
    }
  );

  it("a SubagentStop whose meta rejects every row completes nothing", async () => {
    const sid = "finish-stop-meta-rejects";
    const tp = await startSession(sid);
    // The running parent was recorded with its own spawn id. The child shares
    // its description and type, but its spawn hook never arrived.
    await spawn(sid, tp, {
      description: "Review",
      subagent_type: "general-purpose",
      tool_use_id: "toolu_parent_review",
    });
    const parent = byName(sid, "Review");
    writeMeta(
      sid,
      "baba1234",
      { description: "Review", toolUseId: "toolu_child_review", finished: true },
      new Date(Date.now() + 5_000)
    );

    // The child's SubagentStop: its meta contradicts the parent's spawn id, so
    // neither the description, type, nor oldest-working heuristic may run.
    await hook("SubagentStop", {
      session_id: sid,
      transcript_path: tp,
      agent_id: "baba1234",
      agent_type: "general-purpose",
      description: "Review",
    });
    await settle();

    assert.equal(stmts.getAgent.get(parent.id).status, "working");
  });

  it("completes a row once when both subagent dir layouts hold its meta", async () => {
    const sid = "finish-both-layouts";
    const tp = await startSession(sid);
    await spawn(sid, tp, {
      description: "Twice listed",
      subagent_type: "Explore",
      tool_use_id: "toolu_twice",
    });
    const row = byName(sid, "Twice listed");
    const started = Date.parse(row.started_at);
    const first = new Date(started + 5_000);
    // <dir>/<sid>/subagents is read before <dir>/subagents/<sid>.
    writeMeta(
      sid,
      "dada0001",
      { description: "Twice listed", toolUseId: "toolu_twice", finished: true },
      first
    );
    const altDir = path.join(PROJECT_DIR, "subagents", sid);
    fs.mkdirSync(altDir, { recursive: true });
    const altFile = path.join(altDir, "agent-dada0002.meta.json");
    fs.writeFileSync(
      altFile,
      JSON.stringify({ description: "Twice listed", toolUseId: "toolu_twice", finished: true })
    );
    const later = new Date(started + 50_000);
    fs.utimesSync(altFile, later, later);

    const done = subagentFinish.completeFinishedSubagents(require("../db"), sid, tp);
    assert.equal(done.length, 1, "reported once");
    const stored = stmts.getAgent.get(row.id);
    assert.equal(stored.status, "completed");
    assert.equal(stored.ended_at, first.toISOString(), "first completion's ended_at kept");
  });

  it("a SubagentStop with agent_id completes its own row, not a heuristic pick", async () => {
    const sid = "finish-own-stop";
    const tp = await startSession(sid);
    await spawn(sid, tp, { description: "Older", subagent_type: "x", tool_use_id: "toolu_old" });
    await spawn(sid, tp, { description: "Newer", subagent_type: "x", tool_use_id: "toolu_new" });
    writeMeta(sid, "eeee5555", { description: "Older", toolUseId: "toolu_old" });
    writeMeta(sid, "ffff6666", { description: "Newer", toolUseId: "toolu_new" });

    await hook("SubagentStop", { session_id: sid, transcript_path: tp, agent_id: "eeee5555" });
    await settle();

    assert.equal(byName(sid, "Older").status, "completed");
    assert.equal(byName(sid, "Newer").status, "working");
  });
});
