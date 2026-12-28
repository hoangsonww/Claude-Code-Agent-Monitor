/**
 * @file Compare.test.tsx
 * @description Covers the Compare page (parallel columns, two-session deltas,
 * sessions that fail to load, URL state) and the Sessions table selection that
 * leads to it.
 * @author Son Nguyen <hoangson091104@gmail.com>
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { Link, MemoryRouter, Route, Routes, useLocation } from "react-router";
import { comparePath, parseCompareIds } from "../../lib/sessionCompare";
import { Compare } from "../Compare";
import { Sessions } from "../Sessions";

const { getSession, getStats, sessionCost, listSessions } = vi.hoisted(() => ({
  getSession: vi.fn(),
  getStats: vi.fn(),
  sessionCost: vi.fn(),
  listSessions: vi.fn(),
}));

vi.mock("../../lib/api", () => ({
  api: {
    sessions: {
      get: getSession,
      stats: getStats,
      facets: vi.fn().mockResolvedValue({ cwds: [], sources: ["local"], providers: [] }),
      list: listSessions,
    },
    pricing: { sessionCost },
    remoteSources: { list: vi.fn().mockResolvedValue({ sources: [] }) },
    run: { list: vi.fn().mockResolvedValue({ runs: [], items: [] }) },
  },
}));

vi.mock("../../lib/eventBus", () => ({
  eventBus: {
    connected: true,
    onConnection: () => () => undefined,
    subscribe: () => () => undefined,
  },
}));

/** A finished session lasting the given number of seconds. */
function session(id: string, seconds: number, provider = "claude") {
  return {
    id,
    name: `Session ${id}`,
    status: "completed",
    cwd: `/work/${id}`,
    model: null,
    provider,
    started_at: "2026-01-01T00:00:00.000Z",
    ended_at: new Date(Date.UTC(2026, 0, 1, 0, 0, seconds)).toISOString(),
    metadata: null,
  };
}

/** Stats payload with one tool and the given output tokens. */
function stats(outputTokens: number, bashCalls: number) {
  return {
    error_count: 0,
    tools_used: [{ tool_name: "Bash", count: bashCalls }],
    agents: { total: 1, main: 1, subagent: 0, compaction: 0, by_status: {} },
    tokens: {
      input_tokens: 100,
      output_tokens: outputTokens,
      cache_read_tokens: 0,
      cache_write_tokens: 0,
    },
  };
}

/** Exposes the current URL so tests can assert on it. */
function LocationProbe() {
  const { pathname, search } = useLocation();
  return <output data-testid="location">{decodeURIComponent(pathname + search)}</output>;
}

/** Render both pages behind a memory router, starting at the given URL. */
function renderAt(url: string) {
  return render(
    <MemoryRouter initialEntries={[url]}>
      <Routes>
        <Route path="/compare" element={<Compare />} />
        <Route path="/sessions" element={<Sessions />} />
      </Routes>
      <LocationProbe />
      <Link to="/compare?ids=a,c">Another comparison</Link>
    </MemoryRouter>
  );
}

/** Cells of the table row with the given header. */
async function rowCells(header: string) {
  const row = (await screen.findByRole("rowheader", { name: header })).closest("tr")!;
  return within(row)
    .getAllByRole("cell")
    .map((cell) => cell.textContent);
}

const SESSIONS: Record<string, ReturnType<typeof session>> = {
  a: session("a", 100),
  b: session("b", 60, "codex"),
  c: session("c", 60),
};

describe("Compare", () => {
  beforeEach(() => {
    getSession.mockReset().mockImplementation(async (id: string) => {
      if (!SESSIONS[id]) throw new Error("Session not found");
      return { session: SESSIONS[id], agents: [], events: [], workflows: [] };
    });
    getStats
      .mockReset()
      .mockImplementation(async (id: string) => (id === "a" ? stats(200, 4) : stats(300, 8)));
    sessionCost.mockReset().mockImplementation(async (id: string) => ({
      total_cost: id === "a" ? 1 : 1.18,
      breakdown: [],
      daily_costs: [],
    }));
    listSessions.mockReset().mockResolvedValue({
      sessions: Object.values(SESSIONS),
      total: 3,
      limit: 10,
      offset: 0,
    });
  });

  it("shows two sessions with the change of the second from the first", async () => {
    renderAt("/compare?ids=a,b");

    expect(await rowCells("Cost")).toEqual(["$1.00", "$1.18+$0.18 (+18%)"]);
    expect(await rowCells("Duration")).toEqual(["1m 40s", "1m 0s-40s (-40%)"]);
    expect(await rowCells("Output tokens")).toEqual(["200", "300+100 (+50%)"]);
    expect(await rowCells("Input tokens")).toEqual(["100", "100"]);
    expect(await rowCells("Bash")).toEqual(["4", "8"]);
  });

  it("shows no deltas for more than two sessions", async () => {
    renderAt("/compare?ids=a,b,c");
    expect(await rowCells("Cost")).toEqual(["$1.00", "$1.18", "$1.18"]);
  });

  it("keeps the other column when one session cannot be loaded", async () => {
    renderAt("/compare?ids=a,missing");

    expect(await rowCells("Cost")).toEqual(["$1.00", "-"]);
    expect(screen.getByText("Not found in the current data scope")).toBeInTheDocument();
  });

  it("still compares usage when only the cost request fails", async () => {
    sessionCost.mockRejectedValue(new Error("pricing unavailable"));
    renderAt("/compare?ids=a,b");

    expect(await rowCells("Cost")).toEqual(["-", "-"]);
    expect(await rowCells("Output tokens")).toEqual(["200", "300+100 (+50%)"]);
  });

  it("marks a cost with unpriced usage as incomplete instead of showing a saving", async () => {
    sessionCost.mockImplementation(async (id: string) => ({
      total_cost: id === "a" ? 1 : 0,
      breakdown: [],
      daily_costs: [],
      unpriced_models:
        id === "a"
          ? []
          : [
              {
                model: "new-model",
                input_tokens: 100,
                output_tokens: 300,
                cache_read_tokens: 0,
                cache_write_tokens: 0,
              },
            ],
    }));
    renderAt("/compare?ids=a,b");

    expect(await rowCells("Cost")).toEqual(["$1.00", "$0.00Some usage has no price"]);
  });

  it("shows no change against a baseline with unpriced usage", async () => {
    sessionCost.mockImplementation(async (id: string) => ({
      total_cost: id === "a" ? 0 : 1.18,
      breakdown: [],
      daily_costs: [],
      unpriced_models:
        id === "a"
          ? [
              {
                model: "new-model",
                input_tokens: 100,
                output_tokens: 200,
                cache_read_tokens: 0,
                cache_write_tokens: 0,
              },
            ]
          : [],
    }));
    renderAt("/compare?ids=a,b");

    expect(await rowCells("Cost")).toEqual(["$0.00Some usage has no price", "$1.18"]);
  });

  it("hides a removed session before the remaining ones have reloaded", async () => {
    renderAt("/compare?ids=a,b,c");
    const remove = await screen.findByRole("button", { name: "Remove Session b from comparison" });
    getSession.mockReturnValue(new Promise(() => undefined));
    fireEvent.click(remove);

    expect(screen.queryByText("Session b")).not.toBeInTheDocument();
    expect(screen.getByText("Session a")).toBeInTheDocument();
    expect(screen.getByText("Session c")).toBeInTheDocument();
  });

  it("never shows columns of the previous URL while the next comparison loads", async () => {
    renderAt("/compare?ids=a,b");
    await screen.findByText("Session b");
    getSession.mockReturnValue(new Promise(() => undefined));
    fireEvent.click(screen.getByRole("link", { name: "Another comparison" }));

    expect(screen.getByTestId("location")).toHaveTextContent("/compare?ids=a,c");
    expect(screen.queryByText("Session b")).not.toBeInTheDocument();
    expect(screen.queryByRole("table")).not.toBeInTheDocument();
  });

  it("removes a session from the URL", async () => {
    renderAt("/compare?ids=a,b,c");
    fireEvent.click(
      await screen.findByRole("button", { name: "Remove Session b from comparison" })
    );
    expect(screen.getByTestId("location")).toHaveTextContent("/compare?ids=a,c");
  });

  it("explains what to do when fewer than two sessions are given", () => {
    renderAt("/compare?ids=a");
    expect(screen.getByText("Nothing to compare yet")).toBeInTheDocument();
  });

  it("opens the sessions selected in the Sessions table without leaving on row selection", async () => {
    renderAt("/sessions");
    fireEvent.click(
      await screen.findByRole("checkbox", { name: "Select Session b for comparison" })
    );
    expect(screen.getByTestId("location")).toHaveTextContent("/sessions");
    expect(screen.getByRole("button", { name: "Compare" })).toBeDisabled();

    fireEvent.click(screen.getByRole("checkbox", { name: "Select Session a for comparison" }));
    fireEvent.click(screen.getByRole("button", { name: "Compare" }));
    expect(screen.getByTestId("location")).toHaveTextContent("/compare?ids=b,a");
  });
});

describe("parseCompareIds", () => {
  it("drops blanks and duplicates and caps the set at four", () => {
    expect(parseCompareIds(null)).toEqual([]);
    expect(parseCompareIds("a,,b, a ,c,d,e")).toEqual(["a", "b", "c", "d"]);
  });

  it("reads back the ids of a link, including ids that contain separators", () => {
    const ids = ["a,b", "c&d/e", "100%", " f "];
    const query = comparePath(ids).split("?")[1];
    expect(parseCompareIds(new URLSearchParams(query).get("ids"))).toEqual(ids);
  });

  it("keeps an id that is not valid percent-encoding", () => {
    expect(parseCompareIds("100%,b")).toEqual(["100%", "b"]);
  });
});
