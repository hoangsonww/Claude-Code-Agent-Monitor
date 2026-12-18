/**
 * @file KanbanBoard.needsInput.test.tsx
 * @description Verifies the Kanban board splits rows that are genuinely blocked
 * on the human (awaiting_reason "notification": a permission prompt or input
 * request, or "question": the turn ended by asking the user something) into
 * the "Needs input" lane, while rows that merely finished a turn,
 * just started, or were interrupted stay in "Waiting".
 * @author Son Nguyen <hoangson091104@gmail.com>
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import type { Agent, Session } from "../../lib/types";
import { KanbanBoard } from "../KanbanBoard";

const { listSessions, listAgents } = vi.hoisted(() => ({
  listSessions: vi.fn(),
  listAgents: vi.fn(),
}));

vi.mock("../../lib/api", () => ({
  api: {
    sessions: { list: listSessions },
    agents: { list: listAgents },
  },
}));

vi.mock("../../lib/eventBus", () => ({
  eventBus: {
    connected: true,
    onConnection: () => () => undefined,
    subscribe: () => () => undefined,
  },
}));

const NOW = "2026-12-18T00:00:00.000Z";

/** Minimal active session row awaiting input for the given reason. */
function session(id: string, name: string, reason: string | null): Session {
  return {
    id,
    name,
    status: "active",
    cwd: "/tmp/project",
    model: "claude-opus-5-5",
    started_at: NOW,
    ended_at: null,
    metadata: null,
    created_at: NOW,
    updated_at: NOW,
    awaiting_input_since: reason ? NOW : null,
    awaiting_reason: reason,
  } as unknown as Session;
}

/** Minimal main agent row awaiting input for the given reason. */
function agent(id: string, name: string, reason: string | null): Agent {
  return {
    id,
    session_id: `s-${id}`,
    name,
    type: "main",
    status: "working",
    task: null,
    current_tool: null,
    started_at: NOW,
    ended_at: null,
    updated_at: NOW,
    parent_agent_id: null,
    metadata: null,
    awaiting_input_since: reason ? NOW : null,
    awaiting_reason: reason,
  } as unknown as Agent;
}

/** The column whose header shows `title`. */
function column(title: string): HTMLElement {
  const header = screen.getByText(title, { selector: "span.uppercase" });
  const col = header.closest("div.w-72");
  if (!col) throw new Error(`no column for ${title}`);
  return col as HTMLElement;
}

describe("KanbanBoard needs-input lane", () => {
  beforeEach(() => {
    localStorage.clear();
    listSessions.mockReset();
    listAgents.mockReset();
  });

  it("puts only sessions blocked on the user in Needs input", async () => {
    const rows = [
      session("s1", "Blocked on permission", "notification"),
      session("s2", "Turn finished", "stop"),
      session("s3", "Just started", "session_start"),
      session("s4", "Working away", null),
      session("s5", "Ended with a question", "question"),
    ];
    listSessions.mockImplementation(async ({ status }: { status: string }) => ({
      sessions: status === "active" ? rows : [],
      total: 0,
      limit: 10000,
      offset: 0,
    }));

    render(
      <MemoryRouter initialEntries={["/kanban?view=sessions"]}>
        <KanbanBoard />
      </MemoryRouter>
    );

    await waitFor(() => expect(screen.getAllByText("Blocked on permission").length).toBe(1));

    const needs = column("Needs input");
    const waiting = column("Waiting");
    const active = column("Active");
    expect(within(needs).getByText("Blocked on permission")).toBeInTheDocument();
    expect(within(needs).getByText("Ended with a question")).toBeInTheDocument();
    expect(within(needs).queryByText("Turn finished")).not.toBeInTheDocument();
    expect(within(waiting).getByText("Turn finished")).toBeInTheDocument();
    expect(within(waiting).getByText("Just started")).toBeInTheDocument();
    expect(within(waiting).queryByText("Blocked on permission")).not.toBeInTheDocument();
    expect(within(active).getByText("Working away")).toBeInTheDocument();
  });

  it("puts only notification-blocked agents in Needs input", async () => {
    listSessions.mockResolvedValue({ sessions: [], total: 0, limit: 10000, offset: 0 });
    listAgents.mockImplementation(async ({ status }: { status: string }) => ({
      agents:
        status === "working"
          ? [
              agent("a1", "Asking permission", "notification"),
              agent("a2", "Idle after turn", "stop"),
            ]
          : [],
    }));

    render(
      <MemoryRouter initialEntries={["/kanban?view=agents"]}>
        <KanbanBoard />
      </MemoryRouter>
    );

    await waitFor(() => expect(screen.getAllByText("Asking permission").length).toBe(1));

    expect(within(column("Needs input")).getByText("Asking permission")).toBeInTheDocument();
    expect(within(column("Waiting")).getByText("Idle after turn")).toBeInTheDocument();
    expect(within(column("Waiting")).queryByText("Asking permission")).not.toBeInTheDocument();
  });
});
