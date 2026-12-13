/**
 * @file Guards the Workflows tool-flow transitions. Each tool event pairs with the next tool event
 * of its own session, read through the covering idx_events_session_tool index rather than by
 * fetching table rows in tool_name order.
 * @author Son Nguyen <hoangson091104@gmail.com>
 */

const { after, before, describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), `ccam-tool-flow-${process.pid}-`));
process.env.DASHBOARD_DB_PATH = path.join(ROOT, "dashboard.db");

const { createApp, startServer } = require("../index");
const { db } = require("../db");
const { toolTransitionsQuery } = require("../lib/workflow-aggregate");

let server;
let baseUrl;

function requestJson(urlPath) {
  return new Promise((resolve, reject) => {
    const url = new URL(urlPath, baseUrl);
    const req = http.request(
      { hostname: url.hostname, port: url.port, path: url.pathname + url.search },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => (body += chunk));
        res.on("end", () => resolve({ status: res.statusCode, body: JSON.parse(body || "{}") }));
      }
    );
    req.on("error", reject);
    req.end();
  });
}

before(async () => {
  const session = db.prepare("INSERT INTO sessions (id, name, status) VALUES (?, ?, ?)");
  const event = db.prepare(
    "INSERT INTO events (session_id, event_type, tool_name) VALUES (?, 'PostToolUse', ?)"
  );
  const note = db.prepare("INSERT INTO events (session_id, event_type) VALUES (?, 'Notification')");
  session.run("done", "Completed session", "completed");
  session.run("live", "Active session", "active");
  // Rows interleave across sessions, and non-tool events sit between tool
  // events, so a pairing that crossed sessions or stopped at the next row of
  // any kind would produce different counts.
  event.run("done", "Read");
  event.run("live", "Bash");
  note.run("done");
  event.run("done", "Edit");
  event.run("live", "Bash");
  event.run("done", "Read");
  note.run("live");
  event.run("live", "Read");
  event.run("done", "Edit");
  server = await startServer(createApp(), 0);
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(() => {
  server?.close();
  db.close();
  fs.rmSync(ROOT, { recursive: true, force: true });
});

describe("workflow tool-flow transitions", () => {
  it("pairs each tool event with the next tool event of the same session", async () => {
    const result = await requestJson("/api/workflows");
    assert.equal(result.status, 200);
    assert.deepEqual(result.body.toolFlow.transitions, [
      { source: "Read", target: "Edit", value: 2 },
      { source: "Bash", target: "Bash", value: 1 },
      { source: "Bash", target: "Read", value: 1 },
      { source: "Edit", target: "Read", value: 1 },
    ]);
    assert.deepEqual(result.body.stats.topFlow, { source: "Read", target: "Edit", count: 2 });
  });

  it("limits transitions to the sessions in the status scope", async () => {
    const result = await requestJson("/api/workflows?status=active");
    assert.equal(result.status, 200);
    assert.deepEqual(result.body.toolFlow.transitions, [
      { source: "Bash", target: "Bash", value: 1 },
      { source: "Bash", target: "Read", value: 1 },
    ]);
    assert.deepEqual(result.body.stats.topFlow, { source: "Bash", target: "Bash", count: 1 });
  });

  it("reads transitions from the covering session/tool index in every scope", () => {
    for (const scope of [null, { status: "active" }, { providers: ["claude"] }]) {
      const query = toolTransitionsQuery(scope);
      const plan = db
        .prepare(`EXPLAIN QUERY PLAN ${query.sql}`)
        .all(...query.params)
        .map((step) => step.detail)
        .join(" | ");
      assert.ok(
        plan.includes("COVERING INDEX idx_events_session_tool"),
        `transitions for ${JSON.stringify(scope)} must scan idx_events_session_tool, got: ${plan}`
      );
    }
  });
});
