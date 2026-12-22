/**
 * @file Verifies that a Stop whose turn ended by asking the user something is
 * recorded as awaiting_reason "question" (closing question card in the
 * transcript, or a final message line ending in "?"), that an ordinary Stop
 * stays "stop", and that a background subagent's tool events do not clear a
 * pending question.
 * @author Son Nguyen <hoangson091104@gmail.com>
 */

const { describe, it, before, after, mock } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const os = require("os");
const http = require("http");
const { execFile, execFileSync } = require("child_process");
const { promisify } = require("util");

const TEST_DB = path.join(os.tmpdir(), `stop-question-${Date.now()}-${process.pid}.db`);
process.env.DASHBOARD_DB_PATH = TEST_DB;
process.env.DASHBOARD_LIVENESS_PROBE = "0";

const { endsWithQuestion, turnEndedWithAsk } = require("../lib/stop-question");
const { createApp, startServer } = require("../index");

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "stop-question-"));

/** Write a JSONL transcript from entry objects; returns its path. */
function transcript(name, entries) {
  const file = path.join(TMP, `${name}.jsonl`);
  fs.writeFileSync(file, entries.map((e) => JSON.stringify(e)).join("\n") + "\n");
  return file;
}

const prompt = (text) => ({ type: "user", message: { role: "user", content: text } });
const toolResult = () => ({
  type: "user",
  message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] },
});
const text = (t) => ({
  type: "assistant",
  message: { role: "assistant", content: [{ type: "text", text: t }] },
});
const wrapUp = (input) => ({
  type: "assistant",
  message: {
    role: "assistant",
    content: [{ type: "tool_use", id: "t1", name: "mcp__ccd_turn__wrap_up", input }],
  },
});

let server;
let BASE;

function request(urlPath, options = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(urlPath, BASE);
    const req = http.request(
      {
        hostname: url.hostname,
        port: url.port,
        path: url.pathname + url.search,
        method: options.method || "GET",
        headers: { "Content-Type": "application/json" },
      },
      (res) => {
        let body = "";
        res.on("data", (c) => (body += c));
        res.on("end", () => resolve(JSON.parse(body || "null")));
      }
    );
    req.on("error", reject);
    if (options.body) req.write(JSON.stringify(options.body));
    req.end();
  });
}

const hook = (hook_type, data) =>
  request("/api/hooks/event", { method: "POST", body: { hook_type, data } });
const sessionOf = async (id) => (await request(`/api/sessions/${id}`)).session;

before(async () => {
  server = await startServer(createApp(), 0);
  BASE = `http://127.0.0.1:${server.address().port}`;
});

after(() => {
  if (server) server.close();
  fs.rmSync(TMP, { recursive: true, force: true });
});

describe("endsWithQuestion", () => {
  it("is true when the last non-empty line ends with a question mark", () => {
    assert.equal(endsWithQuestion("Done.\n\nShould I push it?\n"), true);
    assert.equal(endsWithQuestion("Want me to open the PR?**"), true);
    assert.equal(endsWithQuestion("要我继续吗？"), true);
  });

  it("is false for statements, empty input, and a question earlier in the text", () => {
    assert.equal(endsWithQuestion("Is it fixed? Yes.\n\nAll tests pass."), false);
    assert.equal(endsWithQuestion(""), false);
    assert.equal(endsWithQuestion(null), false);
  });

  it("ignores a question mark inside a trailing code block", () => {
    assert.equal(endsWithQuestion("Run this:\n\n```\nfoo --help?\n```"), false);
  });

  it("keeps a question that comes before a trailing code block", () => {
    assert.equal(endsWithQuestion("Proceed?\n```\nx = 1\n```"), true);
  });

  it("closes a fence only on a matching, long-enough marker", () => {
    // A shorter ``` does not close a ```` block, so "example?" is still code.
    assert.equal(endsWithQuestion("````\n```\nexample?"), false);
    // A ~~~ fence is not closed by backticks.
    assert.equal(endsWithQuestion("Done.\n~~~\n```\nwhy?\n"), false);
    // A longer closer is fine; prose after it counts.
    assert.equal(endsWithQuestion("```\ncode\n`````\nShip it?"), true);
  });
});

describe("turnEndedWithAsk", () => {
  it("finds a closing question card in the current turn", () => {
    const file = transcript("ask", [
      prompt("check the cron jobs"),
      wrapUp({ recap: "No Cron Email is set.", ask: "Set Cron Email?", blocked: true }),
      toolResult(),
      text("The Chrome tab is still open."),
    ]);
    assert.equal(turnEndedWithAsk(file), true);
  });

  it("ignores a card from an earlier turn and a card without an ask", () => {
    const earlier = transcript("earlier", [
      prompt("first"),
      wrapUp({ ask: "Old question?" }),
      prompt("second"),
      text("All done."),
    ]);
    assert.equal(turnEndedWithAsk(earlier), false);
    const noAsk = transcript("noask", [prompt("go"), wrapUp({ recap: "Done." }), text("Done.")]);
    assert.equal(turnEndedWithAsk(noAsk), false);
  });

  it("treats a prompt queued mid-turn as the start of a new turn", () => {
    const file = transcript("queued", [
      prompt("first"),
      wrapUp({ ask: "Old question?" }),
      {
        type: "attachment",
        attachment: { type: "queued_command", prompt: "do both", origin: { kind: "human" } },
      },
      text("All done."),
    ]);
    assert.equal(turnEndedWithAsk(file), false);
  });

  it("does not treat injected user entries as a new turn", () => {
    const file = transcript("injected", [
      prompt("check"),
      wrapUp({ ask: "Do both?" }),
      toolResult(),
      { type: "user", isMeta: true, message: { role: "user", content: "caveat" } },
      prompt("<task-notification><task-id>b1</task-id></task-notification>"),
      prompt("[SYSTEM NOTIFICATION - NOT USER INPUT] task finished"),
      {
        type: "attachment",
        attachment: { type: "queued_command", prompt: "x", origin: { kind: "system" } },
      },
      text("The tab is still open."),
    ]);
    assert.equal(turnEndedWithAsk(file), true);
  });

  it("treats a legacy queued prompt without an origin as a human reply", () => {
    const file = transcript("queued-legacy", [
      prompt("first"),
      wrapUp({ ask: "Old question?" }),
      toolResult(),
      { type: "attachment", attachment: { type: "queued_command", prompt: "do both" } },
      text("Done."),
    ]);
    assert.equal(turnEndedWithAsk(file), false);
  });

  it("does not treat origin-less harness notifications or blank prompts as a reply", () => {
    for (const [name, queued] of [
      ["task", "<task-notification><task-id>b1</task-id></task-notification>"],
      ["banner", "  [SYSTEM NOTIFICATION - NOT USER INPUT] task finished"],
      ["blank", "   "],
    ]) {
      const file = transcript(`queued-${name}`, [
        prompt("check"),
        wrapUp({ ask: "Do both?" }),
        toolResult(),
        { type: "attachment", attachment: { type: "queued_command", prompt: queued } },
        text("Done."),
      ]);
      assert.equal(turnEndedWithAsk(file), true, name);
    }
  });

  it("reads at most the last 512 KiB, so it misses a card further back", () => {
    const limit = 512 * 1024;
    const withCardBefore = (name, bytes) =>
      transcript(name, [
        prompt("go"),
        wrapUp({ ask: "Merge it?" }),
        toolResult(),
        text("x".repeat(bytes)),
        text("Done."),
      ]);
    const inside = withCardBefore("tail-inside", limit - 4096);
    const outside = withCardBefore("tail-outside", limit);

    const reads = mock.method(fs, "readSync");
    try {
      assert.equal(turnEndedWithAsk(inside), true);
      assert.equal(turnEndedWithAsk(outside), false);
      const bytes = reads.mock.calls.map((call) => call.result);
      assert.ok(bytes.length > 0, "the transcript was read");
      assert.ok(
        bytes.reduce((sum, n) => sum + n, 0) <= 2 * limit,
        "neither transcript was read past the limit"
      );
    } finally {
      reads.mock.restore();
    }
  });

  it("is false for a directory", () => {
    assert.equal(turnEndedWithAsk(TMP), false);
  });

  it("is false for a missing or unreadable transcript", () => {
    assert.equal(turnEndedWithAsk(path.join(TMP, "missing.jsonl")), false);
    assert.equal(turnEndedWithAsk(undefined), false);
  });
});

describe("Stop hook: awaiting_reason", () => {
  it("records 'question' when the turn ended with a question card", async () => {
    const sid = "stopq-card";
    const file = transcript(sid, [
      prompt("check"),
      wrapUp({ ask: "Do both?", blocked: true }),
      toolResult(),
      text("The tab is still open."),
    ]);
    await hook("SessionStart", { session_id: sid });
    await hook("UserPromptSubmit", { session_id: sid, prompt: "check" });
    await hook("Stop", {
      session_id: sid,
      transcript_path: file,
      last_assistant_message: "The tab is still open.",
    });
    const sess = await sessionOf(sid);
    assert.ok(sess.awaiting_input_since);
    assert.equal(sess.awaiting_reason, "question");
  });

  it("records 'question' when the final line is a question", async () => {
    const sid = "stopq-text";
    await hook("SessionStart", { session_id: sid });
    await hook("UserPromptSubmit", { session_id: sid, prompt: "go" });
    await hook("Stop", { session_id: sid, last_assistant_message: "Fixed.\n\nShall I commit?" });
    assert.equal((await sessionOf(sid)).awaiting_reason, "question");
  });

  it("falls back to the final line when the card is beyond the scanned tail", async () => {
    const file = transcript("hook-tail-outside", [
      prompt("go"),
      wrapUp({ ask: "Merge it?" }),
      toolResult(),
      text("x".repeat(512 * 1024)),
    ]);
    for (const [session_id, last_assistant_message, reason] of [
      ["stopq-tail-statement", "Done.", "stop"],
      ["stopq-tail-question", "Should I merge it?", "question"],
    ]) {
      await hook("SessionStart", { session_id });
      await hook("UserPromptSubmit", { session_id, prompt: "go" });
      await hook("Stop", { session_id, transcript_path: file, last_assistant_message });
      assert.equal((await sessionOf(session_id)).awaiting_reason, reason);
    }
  });

  it("keeps 'stop' when the turn ended without a question", async () => {
    const sid = "stopq-plain";
    await hook("SessionStart", { session_id: sid });
    await hook("UserPromptSubmit", { session_id: sid, prompt: "go" });
    await hook("Stop", { session_id: sid, last_assistant_message: "All tests pass." });
    assert.equal((await sessionOf(sid)).awaiting_reason, "stop");
  });

  it("keeps a 'question' wait when a background subagent fires a tool event", async () => {
    const sid = "stopq-subagent";
    await hook("SessionStart", { session_id: sid });
    await hook("UserPromptSubmit", { session_id: sid, prompt: "go" });
    await hook("PreToolUse", {
      session_id: sid,
      tool_name: "Agent",
      tool_input: { subagent_type: "reviewer", prompt: "review" },
    });
    await hook("Stop", { session_id: sid, last_assistant_message: "Merge it?" });
    assert.equal((await sessionOf(sid)).awaiting_reason, "question", "precondition");

    await hook("PreToolUse", { session_id: sid, tool_name: "Bash" });

    const sess = await sessionOf(sid);
    assert.ok(sess.awaiting_input_since, "question wait must survive subagent activity");
    assert.equal(sess.awaiting_reason, "question");
  });

  it(
    "does not stall the hook or the dashboard on a named-pipe transcript path",
    { skip: process.platform === "win32" && "mkfifo is not available on Windows" },
    async () => {
      // A blocking open would freeze this process's event loop, so the server
      // runs in a child that can be killed when the timeout expires. The result
      // is read from the session list, which is what the board loads.
      const fifo = path.join(TMP, "pipe.jsonl");
      execFileSync("mkfifo", [fifo]);
      const script = `
        const { createApp, startServer } = require(${JSON.stringify(path.join(__dirname, "..", "index"))});
        (async () => {
          const server = await startServer(createApp(), 0);
          const base = "http://127.0.0.1:" + server.address().port;
          const hook = (hook_type, data) =>
            fetch(base + "/api/hooks/event", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ hook_type, data }),
            });
          const session_id = "stopq-fifo";
          await hook("SessionStart", { session_id });
          await hook("UserPromptSubmit", { session_id, prompt: "go" });
          const stop = await hook("Stop", {
            session_id,
            transcript_path: ${JSON.stringify(fifo)},
            last_assistant_message: "Shall I commit?",
          });
          const health = await fetch(base + "/api/health");
          const { sessions } = await (await fetch(base + "/api/sessions")).json();
          const session = sessions.find((s) => s.id === session_id);
          console.log("RESULT " + JSON.stringify([stop.status, health.status, session.awaiting_reason]));
          process.exit(0);
        })();
      `;
      const { stdout } = await promisify(execFile)(process.execPath, ["-e", script], {
        encoding: "utf8",
        timeout: 20000,
        killSignal: "SIGKILL",
        env: { ...process.env, DASHBOARD_DB_PATH: path.join(TMP, "fifo.db") },
      });
      // Falls back to the final message line, which is a question.
      assert.match(stdout, /RESULT \[200,200,"question"\]/);
    }
  );

  it("clears the question when the user replies", async () => {
    const sid = "stopq-reply";
    await hook("SessionStart", { session_id: sid });
    await hook("UserPromptSubmit", { session_id: sid, prompt: "go" });
    await hook("Stop", { session_id: sid, last_assistant_message: "Merge it?" });
    await hook("UserPromptSubmit", { session_id: sid, prompt: "yes" });
    const sess = await sessionOf(sid);
    assert.equal(sess.awaiting_input_since, null);
    assert.equal(sess.awaiting_reason, null);
  });
});
