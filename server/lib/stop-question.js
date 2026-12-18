/**
 * @file Decides whether a finished Claude Code turn ended by asking the user
 * something, so a Stop can be recorded as awaiting_reason "question" (the user
 * owes an answer) instead of "stop" (idle, nothing pending). Two signals:
 * the turn's closing question card (the desktop app's `wrap_up` tool with an
 * `ask`), and a final message whose last line is a question. Fail-safe: any
 * read or parse problem returns false, which keeps the plain "stop" reason.
 * @author Son Nguyen <hoangson091104@gmail.com>
 */

const fs = require("node:fs");

/** Bytes read from the end of the transcript; the final turn lives there. */
const TAIL_BYTES = 512 * 1024;

/** Trailing characters that may follow a question mark at the end of a line
 *  (markdown emphasis, code ticks, closing quotes or brackets). */
const TRAILING_DECORATION = /[\s*_`'")\]}»”’]+$/u;

/**
 * True when the last non-empty line of the message ends with a question mark.
 * Fenced code blocks are skipped so a "?" inside code does not count.
 *
 * @param {unknown} message - The turn's final assistant text (`last_assistant_message`).
 * @returns {boolean}
 */
function endsWithQuestion(message) {
  if (typeof message !== "string" || !message.trim()) return false;
  const lines = message.split(/\r?\n/);
  let inFence = false;
  let last = "";
  for (const raw of lines) {
    const line = raw.trim();
    if (/^(```|~~~)/.test(line)) {
      inFence = !inFence;
      last = "";
      continue;
    }
    if (!inFence && line) last = line;
  }
  const stripped = last.replace(TRAILING_DECORATION, "");
  return stripped.endsWith("?") || stripped.endsWith("？");
}

/** True for a transcript `user` entry that is a real prompt, not a tool result. */
function isUserPrompt(entry) {
  if (!entry || entry.type !== "user") return false;
  const content = entry.message?.content;
  if (typeof content === "string") return true;
  if (!Array.isArray(content)) return false;
  return !content.some((part) => part && part.type === "tool_result");
}

/** The `ask` of a closing question card in this assistant entry, if any. */
function closingAsk(entry) {
  if (!entry || entry.type !== "assistant") return null;
  const content = entry.message?.content;
  if (!Array.isArray(content)) return null;
  for (const part of content) {
    if (
      part &&
      part.type === "tool_use" &&
      typeof part.name === "string" &&
      /(^|__)wrap_up$/.test(part.name) &&
      typeof part.input?.ask === "string" &&
      part.input.ask.trim()
    ) {
      return part.input.ask.trim();
    }
  }
  return null;
}

/**
 * True when the current turn (everything after the last real user prompt)
 * ended with a closing question card. Reads only the transcript's tail.
 *
 * @param {unknown} transcriptPath - Path to the session's JSONL transcript.
 * @returns {boolean}
 */
function turnEndedWithAsk(transcriptPath) {
  if (typeof transcriptPath !== "string" || !transcriptPath) return false;
  let fd;
  try {
    fd = fs.openSync(transcriptPath, "r");
    const { size } = fs.fstatSync(fd);
    const start = Math.max(0, size - TAIL_BYTES);
    const buf = Buffer.alloc(size - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    const lines = buf.toString("utf8").split("\n");
    if (start > 0) lines.shift(); // first line may be cut mid-record
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i].trim();
      if (!line) continue;
      let entry;
      try {
        entry = JSON.parse(line);
      } catch {
        continue;
      }
      if (isUserPrompt(entry)) return false;
      if (closingAsk(entry)) return true;
    }
    return false;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        /* ignore */
      }
    }
  }
}

/**
 * The awaiting_reason for a non-error Stop: "question" when the turn ended by
 * asking the user something, otherwise "stop".
 *
 * @param {object} data - Stop hook payload.
 * @returns {"question" | "stop"}
 */
function stopAwaitingReason(data) {
  if (!data || typeof data !== "object") return "stop";
  if (turnEndedWithAsk(data.transcript_path)) return "question";
  if (endsWithQuestion(data.last_assistant_message)) return "question";
  return "stop";
}

module.exports = { endsWithQuestion, turnEndedWithAsk, stopAwaitingReason };
