/**
 * @file paletteCommands.ts
 * @description The command-palette catalog: every destination and every action
 * the launcher can reach, built as plain data from one context object.
 *
 * ## Why the catalog lives outside the component
 * The palette's job is to be exhaustive — every page, every Settings section,
 * every Agent Config tab, every list filter, every preference toggle. Keeping
 * that inventory in the component would bury ~150 lines of rendering under ~250
 * lines of data, and would make it impossible to assert the inventory in a test
 * without mounting React. Here it is a pure function: give it a context, get the
 * full command list, and `paletteCommands.test.ts` can check coverage directly
 * against the app's route table.
 *
 * ## Labels come from the pages' own namespaces
 * A Settings section is titled by `settings:*` and an Agent Config tab by
 * `ccConfig:tabs.*`. The catalog reuses those keys rather than restating them
 * under `nav:palette.*`, so a page renaming a section renames it in the palette
 * too, in all five locales, with no second edit.
 *
 * ## What is deliberately absent
 * Destructive operations. Purging the database or deleting a session is one
 * keystroke away from a typo in a launcher, and those flows exist behind
 * confirmation modals on purpose — the palette navigates to them instead of
 * performing them.
 *
 * @author Son Nguyen <hoangson091104@gmail.com>
 */
/*
 * GENERATED_MAINTAINER_REFERENCE:BEGIN
 *
 * AUTO-GENERATED MAINTAINER REFERENCE — DO NOT EDIT THIS BLOCK BY HAND.
 * It is derived from the current TypeScript AST and repository-area contracts.
 * Regenerate after structural edits so imports, exports, landmarks, and checks stay current.
 *
 * **Module:** client/src/lib/paletteCommands.ts
 * **Area:** client library
 * **Responsibility:**
 * The command-palette catalog: every destination and every action the launcher can reach, built as
 * plain data from one context object. ## Why the catalog lives outside the component The palette's
 * job is to be exhaustive — every page, every Settings section, every Agent Config tab, every list
 * filter, every preference toggle. Keeping that inventory in the component would bury ~150 lines of
 * rendering under ~250 lines of data, and would make it impossible to assert the inventory in a
 * test without mounting React. Here it is a pure function: give it a context, get the full command
 * list, and `paletteCommands.test.ts` can check coverage directly against the app's route table. ##
 * Labels come from the pages' own namespaces A Settings section is titled by `settings:*` and an
 * Agent Config tab by `ccConfig:tabs.*` . The catalog reuses those keys rather than restating them
 * under `nav:palette.*` , so a page renaming a section renames it in the palette too, in all five
 * locales, with no second edit. ## What is deliberately absent Destructive operations. Purging the
 * database or deleting a session is one keystroke away from a typo in a launcher, and those flows
 * exist behind confirmation modals on purpose — the palette navigates to them instead of performing
 * them.
 *
 * ## Architectural boundary
 * - Provides shared typed behavior or wire contracts consumed by multiple client screens and
 *   components.
 * - Keep functions deterministic and side effects explicit; central helpers amplify both correct
 *   behavior and regressions.
 * - Types mirroring server payloads must stay aligned with serializers, OpenAPI descriptions, and
 *   WebSocket messages.
 *
 * ## Local dependency edges
 * - `./dataScope` — repository-local contract consumed by this module; review its exports before
 *   changing assumptions here.
 *
 * ## Package dependency edges
 * - `lucide-react` — external package boundary; keep usage within the installed version and the
 *   repository's existing adapter patterns.
 *
 * ## Public surface
 * - `buildPaletteCommands` (function) — exported contract; search downstream imports and tests
 *   before changing its name, shape, or timing.
 * - `CC_CONFIG_TAB_COMMANDS` (variable) — exported contract; search downstream imports and tests
 *   before changing its name, shape, or timing.
 * - `COMMAND_GROUP_ORDER` (variable) — exported contract; search downstream imports and tests
 *   before changing its name, shape, or timing.
 * - `CommandGroup` (type) — exported contract; search downstream imports and tests before changing
 *   its name, shape, or timing.
 * - `PAGE_ACTION_COMMANDS` (variable) — exported contract; search downstream imports and tests
 *   before changing its name, shape, or timing.
 * - `PAGE_COMMANDS` (variable) — exported contract; search downstream imports and tests before
 *   changing its name, shape, or timing.
 * - `PaletteCommand` (interface) — exported contract; search downstream imports and tests before
 *   changing its name, shape, or timing.
 * - `PaletteContext` (interface) — exported contract; search downstream imports and tests before
 *   changing its name, shape, or timing.
 * - `SETTINGS_SECTION_COMMANDS` (variable) — exported contract; search downstream imports and tests
 *   before changing its name, shape, or timing.
 *
 * ## Top-level implementation landmarks
 * - `buildPaletteCommands` (function) — top-level declaration that helps orient code review and
 *   focused test selection.
 * - `CC_CONFIG_TAB_COMMANDS` (variable) — top-level declaration that helps orient code review and
 *   focused test selection.
 * - `COMMAND_GROUP_ORDER` (variable) — top-level declaration that helps orient code review and
 *   focused test selection.
 * - `CommandGroup` (type) — top-level declaration that helps orient code review and focused test
 *   selection.
 * - `LANGUAGES` (variable) — top-level declaration that helps orient code review and focused test
 *   selection.
 * - `PAGE_ACTION_COMMANDS` (variable) — top-level declaration that helps orient code review and
 *   focused test selection.
 * - `PAGE_COMMANDS` (variable) — top-level declaration that helps orient code review and focused
 *   test selection.
 * - `PaletteCommand` (interface) — top-level declaration that helps orient code review and focused
 *   test selection.
 * - `PaletteContext` (interface) — top-level declaration that helps orient code review and focused
 *   test selection.
 * - `PROVIDER_SCOPES` (variable) — top-level declaration that helps orient code review and focused
 *   test selection.
 * - `SESSION_FILTER_COMMANDS` (variable) — top-level declaration that helps orient code review and
 *   focused test selection.
 * - `SETTINGS_SECTION_COMMANDS` (variable) — top-level declaration that helps orient code review
 *   and focused test selection.
 * - `VIEW_COMMANDS` (variable) — top-level declaration that helps orient code review and focused
 *   test selection.
 *
 * ## Literal API paths
 * - `/api/docs` — route literal present in this source; keep request/response expectations aligned
 *   with the server and API docs.
 *
 * ## Area invariants
 * - Preserve null, undefined, zero, and empty distinctions when they carry different server or
 *   presentation meaning.
 * - Do not mutate caller-owned collections in formatters, mergers, grouping helpers, or selectors.
 * - Keep stable sorting and tie-breakers explicit so live updates do not reorder equal records
 *   unpredictably.
 * - Use exhaustive checks for discriminated unions when new providers, messages, or statuses can be
 *   added.
 * - Keep URL construction encoded and route through shared auth/source-scope behavior.
 * - Return errors with enough context for the UI to explain the failed action without leaking
 *   secrets.
 * - Avoid browser globals at module evaluation time unless the module is deliberately browser-only
 *   and tested as such.
 * - Keep formatting locale-aware where the chosen UI language, not the browser default, owns the
 *   output.
 * - Document non-obvious thresholds, unit conversions, and compatibility fallbacks beside their
 *   definitions.
 * - Add table-driven tests for boundary values because library helpers often serve many visually
 *   unrelated screens.
 *
 * ## Change-review checklist
 * - Read the file header and this generated index before changing code; both describe the intended
 *   ownership boundary.
 * - Trace every local import listed here to distinguish data contracts from presentation helpers
 *   and avoid circular dependencies.
 * - Search every exported symbol before changing its signature; callers may live in tests, route
 *   components, desktop code, or MCP wiring.
 * - Keep observable behavior stable unless the task explicitly requests a behavior change and
 *   includes regression coverage.
 * - Prefer the repository's existing helpers and types over parallel abstractions that encode the
 *   same contract twice.
 * - Keep failure behavior explicit: recoverable local failures should degrade visibly without
 *   hiding actionable diagnostics.
 * - Preserve deterministic ordering for lists, maps, serialized values, snapshots, and generated
 *   output where this module participates.
 * - Treat identifiers, API paths, event names, translation keys, and persisted field names as
 *   compatibility surfaces.
 * - Update the truthful file overview when the module's responsibility changes; never let the
 *   header become historical fiction.
 * - Run the narrowest relevant test first, then the area gate, then the full repository
 *   verification before merging.
 *
 * ## Focused validation
 * - Run `npm run typecheck:client` and resolve failures before widening the verification scope.
 * - Run `npm run test:client` and resolve failures before widening the verification scope.
 * - Run `npm run verify` and resolve failures before widening the verification scope.
 *
 * ## Reference maintenance
 * - Regenerate all tracked references with `node scripts/maintain-typescript-docs.ts --write` .
 * - Check this module without writing via
 *   `node scripts/maintain-typescript-docs.ts --check client/src/lib/paletteCommands.ts` .
 * - Prove existing-file edits are comments/trivia only with
 *   `node scripts/verify-typescript-comment-only.ts origin/master` .
 * - Review the regenerated diff: generated structure is evidence, not a substitute for
 *   understanding runtime behavior.
 *
 * GENERATED_MAINTAINER_REFERENCE:END
 */

/* =============================================================================
 * MODULE_GUIDE — extended in-file reference (comments only; safe to read, never executed)
 * =============================================================================
 * **Path:** `client/src/lib/paletteCommands.ts`
 * **Purpose:** Dashboard module consumed by the React client, MCP tools, or desktop shell depending on deployment mode.
 *
 * ## Design constraints
 * - Local-first: no telemetry leaves the machine unless the user configures webhooks.
 * - Fail-safe hooks path on the server must never block Claude Code; UI mirrors that
 *   philosophy by degrading gracefully (empty states, stale badges, reconnect loops).
 * - Destructive flows stay behind explicit confirmation modals and server-side gates.
 * - Internationalization: user-visible strings belong in i18n JSON, not literals here.
 *
 * ## Remote data & SSH
 * Remote Data Sources let operators aggregate multiple machines. SSH entries describe
 * how to reach a peer dashboard; the global data scope (`dataScope.ts`) narrows every
 * scoped GET via `?sources=`. Health checks and import history surface in Settings.
 *
 * ## Observability
 * Prometheus scrapes `GET /api/metrics` (see `monitoring/`). Grafana ships four
 * provisioned boards (overview, sessions, tools, alerts). Native npm scripts and
 * Docker Compose profiles are documented in `monitoring/README.md`.
 *
 * ## Internal dependencies
 * - `./dataScope`
 *
 * ## Public surface
 * - `CommandGroup` — exported API; see TSDoc on the symbol for behavior.
 * - `COMMAND_GROUP_ORDER` — exported API; see TSDoc on the symbol for behavior.
 * - `PaletteCommand` — exported API; see TSDoc on the symbol for behavior.
 * - `PaletteContext` — exported API; see TSDoc on the symbol for behavior.
 * - `PAGE_ACTION_COMMANDS` — exported API; see TSDoc on the symbol for behavior.
 * - `PAGE_COMMANDS` — exported API; see TSDoc on the symbol for behavior.
 * - `SETTINGS_SECTION_COMMANDS` — exported API; see TSDoc on the symbol for behavior.
 * - `CC_CONFIG_TAB_COMMANDS` — exported API; see TSDoc on the symbol for behavior.
 * - `buildPaletteCommands` — exported API; see TSDoc on the symbol for behavior.
 *
 * ## Testing pointers
 * - Prefer colocated `__tests__` with Vitest + Testing Library for UI.
 * - Server contract changes require `npm run test:server` and OpenAPI sync.
 * - MCP edits: `npm run mcp:typecheck` and `npm run mcp:build`.
 *
 * ## Related docs
 * - `ARCHITECTURE.md` — hooks → API → SQLite → WebSocket → UI pipeline.
 * - `docs/API.md` — REST reference.
 * - `.claude/skills/file-headers/` — mandatory `@author` header policy.
 * ============================================================================= */
/* -----------------------------------------------------------------------------
 * EXPORT CATALOG — quick index of symbols defined below (documentation only).
 * -----------------------------------------------------------------------------
 * **CommandGroup**
 *   Part of this module's public contract. Downstream imports should treat
 *   the signature and return type as stable unless release notes say otherwise.
 *   When behavior changes, update the `@file` overview and relevant tests.
 *
 * **COMMAND_GROUP_ORDER**
 *   Part of this module's public contract. Downstream imports should treat
 *   the signature and return type as stable unless release notes say otherwise.
 *   When behavior changes, update the `@file` overview and relevant tests.
 *
 * **PaletteCommand**
 *   Part of this module's public contract. Downstream imports should treat
 *   the signature and return type as stable unless release notes say otherwise.
 *   When behavior changes, update the `@file` overview and relevant tests.
 *
 * **PaletteContext**
 *   Part of this module's public contract. Downstream imports should treat
 *   the signature and return type as stable unless release notes say otherwise.
 *   When behavior changes, update the `@file` overview and relevant tests.
 *
 * **PAGE_ACTION_COMMANDS**
 *   Part of this module's public contract. Downstream imports should treat
 *   the signature and return type as stable unless release notes say otherwise.
 *   When behavior changes, update the `@file` overview and relevant tests.
 *
 * **PAGE_COMMANDS**
 *   Part of this module's public contract. Downstream imports should treat
 *   the signature and return type as stable unless release notes say otherwise.
 *   When behavior changes, update the `@file` overview and relevant tests.
 *
 * **SETTINGS_SECTION_COMMANDS**
 *   Part of this module's public contract. Downstream imports should treat
 *   the signature and return type as stable unless release notes say otherwise.
 *   When behavior changes, update the `@file` overview and relevant tests.
 *
 * **CC_CONFIG_TAB_COMMANDS**
 *   Part of this module's public contract. Downstream imports should treat
 *   the signature and return type as stable unless release notes say otherwise.
 *   When behavior changes, update the `@file` overview and relevant tests.
 *
 * **buildPaletteCommands**
 *   Part of this module's public contract. Downstream imports should treat
 *   the signature and return type as stable unless release notes say otherwise.
 *   When behavior changes, update the `@file` overview and relevant tests.
 *
 * ----------------------------------------------------------------------------- */

import {
  Activity,
  ArrowLeft,
  ArrowRight,
  ArrowUpDown,
  BarChart3,
  Bell,
  BellRing,
  BookOpen,
  Boxes,
  Cat,
  ClipboardCopy,
  Clock,
  Cloud,
  Columns2,
  Columns3,
  Database,
  DollarSign,
  Eraser,
  FilterX,
  FolderOpen,
  FolderTree,
  Github,
  Globe,
  Heart,
  History,
  Keyboard,
  Layers,
  LayoutDashboard,
  Link2,
  MonitorPlay,
  MoveDown,
  MoveUp,
  Pause,
  Palette,
  PanelLeftClose,
  Play,
  PlugZap,
  RefreshCw,
  Server,
  Settings as SettingsIcon,
  Slash,
  Sparkles,
  Timer,
  Store,
  UserRound,
  Volume2,
  Volume1,
  VolumeX,
  Webhook,
  Workflow,
  type LucideIcon,
} from "lucide-react";
import type { DataScope, ProviderScope } from "./dataScope";
import { withDashboardBase } from "./baseUrl";

/** Result buckets, rendered in this order. */
export type CommandGroup =
  | "recent"
  | "pages"
  | "sessions"
  | "views"
  | "thisPage"
  | "projects"
  | "settings"
  | "config"
  | "actions";

/** Order the palette renders groups in. */
export const COMMAND_GROUP_ORDER: readonly CommandGroup[] = [
  "recent",
  "pages",
  "sessions",
  // Actions the current page registered rank above the generic catalog: when a
  // command exists for what is on screen, it is almost always the one meant.
  "thisPage",
  "views",
  "projects",
  "settings",
  "config",
  "actions",
];

/** One runnable command in the command palette. */
export interface PaletteCommand {
  /** Stable across renders and locales — it is what the MRU list persists. */
  id: string;
  /** Text shown in the list and matched by the fuzzy search, already translated. */
  label: string;
  /** Secondary line: the route, the owning page, or a state summary. */
  detail?: string;
  /** Extra text matched against but never shown (route paths, synonyms). */
  keywords?: string[];
  /** Group the command is listed under. */
  group: CommandGroup;
  /** Icon shown before the label. */
  icon: LucideIcon;
  /** Live on/off state, rendered as a pill for toggle commands. */
  state?: string;
  /**
   * Performs the command when it is chosen. Every command except session rows is also remembered in
   * the recently used list.
   */
  run: () => void;
}

/** Everything the catalog needs from the app to build a runnable command list. */
export interface PaletteContext {
  /** Translate with an explicit `ns:key` (the palette uses several namespaces). */
  t: (key: string, options?: Record<string, unknown>) => string;
  /** Navigate to an in-app route. */
  navigate: (to: string) => void;
  /** Current pathname, so page-scoped commands can be filtered in. */
  pathname: string;
  /** Copy a link to the current view to the clipboard. */
  copyLink: () => void;
  /** Current UI language code. */
  language: string;
  /** Switch the UI language. */
  setLanguage: (language: string) => void;
  /** Whether sound cues are on. */
  soundEnabled: boolean;
  /** Turn sound cues on or off. */
  setSoundEnabled: (enabled: boolean) => void;
  /** Whether Tabby is shown. */
  tabbyEnabled: boolean;
  /** Show or hide Tabby. */
  setTabbyEnabled: (enabled: boolean) => void;
  /** Current product scope (Claude-compatible, Codex, or both). */
  providerScope: ProviderScope;
  /** Change the product scope for the whole app. */
  setProviderScope: (scope: ProviderScope) => void;
  /** Run the update check, owned by the sidebar. */
  checkForUpdates: () => void;
  /** Clear the palette's recently used commands. */
  clearRecents: () => void;
  /**
   * Ids the current page has registered with the shortcut registry. Page
   * commands are offered **only** when their handler exists, so the palette can
   * never list an action that would do nothing — the failure mode that made the
   * original three quick actions feel broken.
   */
  boundIds: ReadonlySet<string>;
  /** Fire a registered page action. */
  runAction: (id: string) => void;
  /** Confirm an action that changed something without moving the user. */
  announce: (message: string) => void;
  /** Distinct project directories seen across sessions, for direct jumps. */
  projects: string[];
  /** Known data sources (machines), for scoping without visiting Settings. */
  sources: { id: string; label: string }[];
  /** Current data scope (which machines and products are shown). */
  scope: DataScope;
  /** Change the data scope. */
  setScope: (scope: DataScope) => void;
  /** Whether browser notifications are on. */
  notificationsEnabled: boolean;
  /** Turn browser notifications on or off. */
  setNotificationsEnabled: (enabled: boolean) => void;
  /** Sound volume, from 0 to 1. */
  soundVolume: number;
  /** Set the sound volume. */
  setSoundVolume: (volume: number) => void;
  /** Whether Tabby is muted. */
  tabbyMuted: boolean;
  /** Mute or unmute Tabby. */
  setTabbyMuted: (muted: boolean) => void;
  /** Go back in browser history. */
  goBack: () => void;
  /** Go forward in browser history. */
  goForward: () => void;
}

/**
 * Commands a page registers for itself. Each is listed only while its handler is
 * mounted, which is what keeps the palette honest: an entry that appears is an
 * entry that works, on the page you are looking at.
 *
 * These ids are intentionally absent from `lib/shortcuts.ts` — they are palette
 * commands, not chords, so they neither consume a key nor appear in the `?`
 * sheet.
 */
export const PAGE_ACTION_COMMANDS: {
  id: string;
  labelKey: string;
  icon: LucideIcon;
  /** Extra searchable text. */
  keywords?: string[];
}[] = [
  {
    id: "activity.togglePause",
    labelKey: "nav:palette.actionToggleStream",
    icon: Pause,
    keywords: ["pause", "resume", "live", "stream"],
  },
  {
    id: "activity.clearFilters",
    labelKey: "common:eventFilters.clearAll",
    icon: FilterX,
    keywords: ["reset", "filters"],
  },
  {
    id: "sessions.sortTime",
    labelKey: "sessions:sortTimeNewest",
    icon: Clock,
    keywords: ["sort", "recent"],
  },
  {
    id: "sessions.sortDuration",
    labelKey: "sessions:sortDurationLongest",
    icon: Timer,
    keywords: ["sort", "longest"],
  },
  {
    id: "sessions.sortCost",
    labelKey: "sessions:sortPriceHighest",
    icon: DollarSign,
    keywords: ["sort", "expensive", "price"],
  },
  {
    id: "sessions.toggleSortDirection",
    labelKey: "nav:palette.actionToggleSortDirection",
    icon: ArrowUpDown,
    keywords: ["ascending", "descending", "reverse"],
  },
  {
    id: "sessions.clearFilters",
    labelKey: "nav:palette.actionClearSessionFilters",
    icon: FilterX,
    keywords: ["reset", "all", "filters"],
  },
  {
    id: "session.copyId",
    labelKey: "nav:palette.actionCopySessionId",
    icon: ClipboardCopy,
    keywords: ["uuid", "identifier"],
  },
  {
    id: "session.copyPath",
    labelKey: "nav:palette.actionCopySessionPath",
    icon: FolderOpen,
    keywords: ["cwd", "directory", "project"],
  },
  {
    id: "page.refresh",
    labelKey: "nav:palette.actionRefresh",
    icon: RefreshCw,
    keywords: ["reload", "refresh", "update"],
  },
  {
    id: "layout.toggleSidebar",
    labelKey: "nav:palette.actionCollapseSidebar",
    icon: PanelLeftClose,
    keywords: ["sidebar", "collapse", "expand"],
  },
  {
    id: "layout.scrollTop",
    labelKey: "nav:palette.actionScrollTop",
    icon: MoveUp,
    keywords: ["top", "up", "beginning"],
  },
  {
    id: "layout.scrollBottom",
    labelKey: "nav:palette.actionScrollBottom",
    icon: MoveDown,
    keywords: ["bottom", "down", "end"],
  },
  {
    id: "session.openInRun",
    labelKey: "nav:palette.actionResumeSession",
    icon: Play,
    keywords: ["resume", "continue", "run"],
  },
];

/** The nine sidebar destinations plus the Compare page. */
export const PAGE_COMMANDS: {
  to: string;
  icon: LucideIcon;
  navKey: string;
}[] = [
  { to: "/", icon: LayoutDashboard, navKey: "nav:dashboard" },
  { to: "/kanban", icon: Columns3, navKey: "nav:agentBoard" },
  { to: "/sessions", icon: FolderOpen, navKey: "nav:sessions" },
  { to: "/compare", icon: Columns2, navKey: "sessions:compare.title" },
  { to: "/activity", icon: Activity, navKey: "nav:activityFeed" },
  { to: "/analytics", icon: BarChart3, navKey: "nav:analytics" },
  { to: "/workflows", icon: Workflow, navKey: "nav:workflows" },
  { to: "/cc-config", icon: Boxes, navKey: "nav:ccConfig" },
  { to: "/run", icon: Play, navKey: "nav:run" },
  { to: "/settings", icon: SettingsIcon, navKey: "nav:settings" },
];

/**
 * Settings sections, keyed by the anchor id the page renders. Mirrors
 * `SETTINGS_SECTIONS` in `pages/Settings.tsx`; `paletteCommands.test.ts` asserts
 * the two stay in step, because a drifted id produces a link that scrolls
 * nowhere and nothing else would notice.
 */
export const SETTINGS_SECTION_COMMANDS: { id: string; labelKey: string; icon: LucideIcon }[] = [
  { id: "data-display", labelKey: "settings:display.title", icon: Layers },
  { id: "editors", labelKey: "settings:editors.title", icon: FolderOpen },
  { id: "claude-pricing", labelKey: "settings:pricing.navClaude", icon: DollarSign },
  { id: "cursor-pricing", labelKey: "settings:pricing.navCursor", icon: DollarSign },
  { id: "gpt-pricing", labelKey: "settings:pricing.navGpt", icon: DollarSign },
  { id: "hooks", labelKey: "settings:hooks.title", icon: PlugZap },
  { id: "session-homes", labelKey: "settings:homes.title", icon: FolderOpen },
  { id: "import", labelKey: "settings:import.title", icon: History },
  { id: "remote-sources", labelKey: "settings:remoteSources.title", icon: Cloud },
  { id: "tabby", labelKey: "settings:tabby.title", icon: Cat },
  { id: "sound", labelKey: "settings:sound.title", icon: Volume2 },
  { id: "notifications", labelKey: "settings:notifications.title", icon: Bell },
  { id: "alerts", labelKey: "settings:alertsHub.title", icon: BellRing },
  { id: "data", labelKey: "settings:data.title", icon: Database },
  { id: "about", labelKey: "settings:about.title", icon: Server },
];

/** Agent Config tabs. Mirrors `TABS` in `pages/CcConfig.tsx` (asserted in tests). */
export const CC_CONFIG_TAB_COMMANDS: { key: string; icon: LucideIcon }[] = [
  { key: "overview", icon: Boxes },
  { key: "skills", icon: Sparkles },
  { key: "agents", icon: UserRound },
  { key: "commands", icon: Slash },
  { key: "memory", icon: BookOpen },
  { key: "plugins", icon: PlugZap },
  { key: "marketplaces", icon: Store },
  { key: "mcp", icon: Server },
  { key: "hooks", icon: Webhook },
  { key: "keybindings", icon: Keyboard },
  { key: "settings", icon: SettingsIcon },
  { key: "outputStyles", icon: Palette },
];

/** Sub-views reachable by query string, grouped under "Views". */
const VIEW_COMMANDS: {
  id: string;
  to: string;
  labelKey: string;
  ownerKey: string;
  icon: LucideIcon;
}[] = [
  {
    id: "view:dashboard:monitor",
    to: "/?tab=monitor",
    labelKey: "dashboard:tabs.monitor",
    ownerKey: "nav:dashboard",
    icon: MonitorPlay,
  },
  {
    id: "view:dashboard:health",
    to: "/?tab=health",
    labelKey: "dashboard:tabs.health",
    ownerKey: "nav:dashboard",
    icon: Heart,
  },
  {
    id: "view:kanban:agents",
    to: "/kanban?view=agents",
    labelKey: "kanban:viewToggle.agents",
    ownerKey: "nav:agentBoard",
    icon: UserRound,
  },
  {
    id: "view:kanban:sessions",
    to: "/kanban?view=sessions",
    labelKey: "kanban:viewToggle.sessions",
    ownerKey: "nav:agentBoard",
    icon: FolderOpen,
  },
  {
    id: "view:analytics:cost",
    to: "/analytics?tab=cost",
    labelKey: "analytics:tabs.costAnalytics",
    ownerKey: "nav:analytics",
    icon: DollarSign,
  },
  {
    id: "view:analytics:tokens",
    to: "/analytics?tab=tokens",
    labelKey: "analytics:tabs.tokenAnalytics",
    ownerKey: "nav:analytics",
    icon: BarChart3,
  },
  {
    id: "view:analytics:productivity",
    to: "/analytics?tab=productivity",
    labelKey: "analytics:tabs.productivityAnalytics",
    ownerKey: "nav:analytics",
    icon: Clock,
  },
  {
    id: "view:analytics:workflow",
    to: "/analytics?tab=workflow",
    labelKey: "analytics:tabs.workflowIntelligence",
    ownerKey: "nav:analytics",
    icon: Workflow,
  },
];

/** Session list filters, reachable as `/sessions?status=…`. */
const SESSION_FILTER_COMMANDS: { status: string; labelKey: string }[] = [
  { status: "", labelKey: "sessions:filterAll" },
  { status: "active", labelKey: "sessions:filterActive" },
  { status: "waiting", labelKey: "sessions:filterWaiting" },
  { status: "completed", labelKey: "sessions:filterCompleted" },
  { status: "error", labelKey: "sessions:filterError" },
  { status: "abandoned", labelKey: "sessions:filterAbandoned" },
];

/**
 * UI languages the palette offers switch commands for. Must match `supportedLngs` in the i18n
 * setup.
 */
const LANGUAGES = ["en", "zh", "vi", "ko", "es"] as const;

/** Product scopes the palette offers, in display order. */
const PROVIDER_SCOPES: ProviderScope[] = ["both", "claude", "codex"];

/**
 * Build every non-session command. Session results are appended by the palette
 * itself because they are fetched, not enumerated.
 *
 * @param ctx - App state and actions the commands read and call.
 * @returns Every command, in catalog order.
 */
export function buildPaletteCommands(ctx: PaletteContext): PaletteCommand[] {
  const { t, navigate } = ctx;
  /** Command handler that navigates to a route. */
  const go = (to: string) => () => navigate(to);
  /** Localized on/off state pill for toggle commands. */
  const onOff = (enabled: boolean) => t(enabled ? "nav:palette.on" : "nav:palette.off");

  const pages: PaletteCommand[] = PAGE_COMMANDS.map((page) => ({
    id: `page:${page.to}`,
    label: t(page.navKey),
    detail: page.to,
    keywords: [page.to],
    group: "pages",
    icon: page.icon,
    run: go(page.to),
  }));

  const views: PaletteCommand[] = [
    ...VIEW_COMMANDS.map((view) => ({
      id: view.id,
      label: t(view.labelKey),
      detail: t(view.ownerKey),
      keywords: [view.to],
      group: "views" as const,
      icon: view.icon,
      run: go(view.to),
    })),
    ...SESSION_FILTER_COMMANDS.map((filter) => ({
      id: `view:sessions:${filter.status || "all"}`,
      label: t("nav:palette.sessionsFiltered", { filter: t(filter.labelKey) }),
      detail: t("nav:sessions"),
      keywords: ["/sessions", filter.status],
      group: "views" as const,
      icon: FolderOpen,
      run: go(filter.status ? `/sessions?status=${filter.status}` : "/sessions"),
    })),
  ];

  const settings: PaletteCommand[] = SETTINGS_SECTION_COMMANDS.map((section) => ({
    id: `settings:${section.id}`,
    label: t(section.labelKey),
    detail: t("nav:settings"),
    keywords: [`/settings#${section.id}`, section.id],
    group: "settings",
    icon: section.icon,
    run: go(`/settings#${section.id}`),
  }));

  const config: PaletteCommand[] = CC_CONFIG_TAB_COMMANDS.map((tab) => ({
    id: `cc-config:${tab.key}`,
    label: t(`ccConfig:tabs.${tab.key}`),
    detail: t("nav:ccConfig"),
    keywords: [`/cc-config?tab=${tab.key}`, tab.key],
    group: "config",
    icon: tab.icon,
    run: go(`/cc-config?tab=${tab.key}`),
  }));

  const actions: PaletteCommand[] = [
    {
      id: "action:run",
      label: t("nav:palette.actionNewRun"),
      detail: t("nav:run"),
      keywords: ["new", "start", "prompt"],
      group: "actions",
      icon: Play,
      run: go("/run"),
    },
    {
      id: "action:copy-link",
      label: t("nav:palette.actionCopyLink"),
      detail: ctx.pathname,
      keywords: ["url", "share", "clipboard"],
      group: "actions",
      icon: Link2,
      run: ctx.copyLink,
    },
    {
      id: "action:sound",
      label: t("nav:palette.actionToggleSound"),
      state: onOff(ctx.soundEnabled),
      keywords: ["audio", "mute", "cue"],
      group: "actions",
      icon: ctx.soundEnabled ? Volume2 : VolumeX,
      run: () => ctx.setSoundEnabled(!ctx.soundEnabled),
    },
    {
      id: "action:tabby",
      label: t("nav:palette.actionToggleTabby"),
      state: onOff(ctx.tabbyEnabled),
      keywords: ["assistant", "cat", "helper"],
      group: "actions",
      icon: Cat,
      run: () => ctx.setTabbyEnabled(!ctx.tabbyEnabled),
    },
    ...PROVIDER_SCOPES.map((scope) => ({
      id: `action:provider:${scope}`,
      label: t("nav:palette.actionProviderScope", { provider: t(`nav:palette.provider.${scope}`) }),
      state: ctx.providerScope === scope ? t("nav:palette.active") : undefined,
      keywords: ["scope", "filter", "claude", "codex", scope],
      group: "actions" as const,
      icon: Layers,
      run: () => ctx.setProviderScope(scope),
    })),
    ...LANGUAGES.map((language) => ({
      id: `action:language:${language}`,
      label: t("nav:switchLanguage", { language: t(`nav:languageNames.${language}`) }),
      state: ctx.language === language ? t("nav:palette.active") : undefined,
      keywords: ["language", "locale", "i18n", language],
      group: "actions" as const,
      icon: Globe,
      run: () => ctx.setLanguage(language),
    })),
    {
      id: "action:back",
      label: t("nav:palette.actionBack"),
      keywords: ["history", "previous", "return"],
      group: "actions",
      icon: ArrowLeft,
      run: ctx.goBack,
    },
    {
      id: "action:forward",
      label: t("nav:palette.actionForward"),
      keywords: ["history", "next"],
      group: "actions",
      icon: ArrowRight,
      run: ctx.goForward,
    },
    {
      id: "action:notifications",
      label: t("settings:notifications.enable"),
      state: onOff(ctx.notificationsEnabled),
      keywords: ["browser", "alert", "desktop", "notify"],
      group: "actions",
      icon: Bell,
      run: () => ctx.setNotificationsEnabled(!ctx.notificationsEnabled),
    },
    {
      id: "action:volume-up",
      label: t("nav:palette.actionVolumeUp"),
      // Rendered as a percentage so the row states where it is starting from —
      // a blind "louder" gives no way to know when to stop.
      state: `${Math.round(ctx.soundVolume * 100)}%`,
      keywords: ["sound", "louder", "audio"],
      group: "actions",
      icon: Volume2,
      run: () => ctx.setSoundVolume(Math.min(1, ctx.soundVolume + 0.1)),
    },
    {
      id: "action:volume-down",
      label: t("nav:palette.actionVolumeDown"),
      state: `${Math.round(ctx.soundVolume * 100)}%`,
      keywords: ["sound", "quieter", "audio"],
      group: "actions",
      icon: Volume1,
      run: () => ctx.setSoundVolume(Math.max(0, ctx.soundVolume - 0.1)),
    },
    {
      id: "action:tabby-mute",
      label: t("nav:palette.actionMuteTabby"),
      state: onOff(ctx.tabbyMuted),
      keywords: ["tabby", "quiet", "silence"],
      group: "actions",
      icon: VolumeX,
      run: () => ctx.setTabbyMuted(!ctx.tabbyMuted),
    },
    {
      id: "action:check-updates",
      label: t("nav:checkForUpdates"),
      keywords: ["version", "upgrade", "release"],
      group: "actions",
      icon: RefreshCw,
      run: ctx.checkForUpdates,
    },
    {
      id: "action:clear-recents",
      label: t("nav:palette.actionClearRecents"),
      keywords: ["history", "reset"],
      group: "actions",
      icon: Eraser,
      run: ctx.clearRecents,
    },
    {
      id: "action:github",
      label: t("nav:github"),
      detail: "github.com",
      group: "actions",
      icon: Github,
      run: () =>
        window.open(
          "https://github.com/hoangsonww/Claude-Code-Agent-Monitor",
          "_blank",
          "noopener,noreferrer"
        ),
    },
    {
      id: "action:website",
      label: t("nav:website"),
      detail: "sonnguyenhoang.com",
      group: "actions",
      icon: Globe,
      run: () => window.open("https://sonnguyenhoang.com", "_blank", "noopener,noreferrer"),
    },
    {
      id: "action:api-docs",
      label: t("nav:palette.actionApiDocs"),
      detail: "/api/docs",
      keywords: ["swagger", "openapi", "reference"],
      group: "actions",
      icon: BookOpen,
      run: () => window.open(withDashboardBase("/api/docs"), "_blank", "noopener,noreferrer"),
    },
    {
      id: "action:issues",
      label: t("nav:palette.actionReportIssue"),
      detail: "github.com",
      keywords: ["bug", "issue", "feedback", "support"],
      group: "actions",
      icon: Github,
      run: () =>
        window.open(
          "https://github.com/hoangsonww/Claude-Code-Agent-Monitor/issues/new",
          "_blank",
          "noopener,noreferrer"
        ),
    },
    {
      id: "action:releases",
      label: t("nav:palette.actionReleases"),
      detail: "github.com",
      keywords: ["changelog", "version", "notes"],
      group: "actions",
      icon: History,
      run: () =>
        window.open(
          "https://github.com/hoangsonww/Claude-Code-Agent-Monitor/releases",
          "_blank",
          "noopener,noreferrer"
        ),
    },
  ];

  // Only offer what the current page actually registered — an entry that
  // appears is an entry that works, here.
  const pageActions: PaletteCommand[] = PAGE_ACTION_COMMANDS.filter((action) =>
    ctx.boundIds.has(action.id)
  ).map((action) => ({
    id: `page-action:${action.id}`,
    label: t(action.labelKey),
    detail: t("nav:palette.currentPage"),
    keywords: action.keywords,
    group: "thisPage",
    icon: action.icon,
    run: () => ctx.runAction(action.id),
  }));

  // Project directories come from the same facets the Sessions filter uses, so
  // "everything I did in this repo" is one query rather than a page visit plus
  // a multi-select.
  const projects: PaletteCommand[] = ctx.projects.map((cwd) => ({
    id: `project:${cwd}`,
    label: cwd.split("/").filter(Boolean).pop() || cwd,
    detail: cwd,
    keywords: [cwd, "project", "directory", "cwd"],
    group: "projects",
    icon: FolderTree,
    run: go(`/sessions?cwd=${encodeURIComponent(cwd)}`),
  }));

  const sourceActions: PaletteCommand[] = ctx.sources.map((source) => ({
    id: `action:source:${source.id}`,
    label: t("nav:palette.actionScopeToSource", { source: source.label }),
    state:
      ctx.scope.mode === "selected" && ctx.scope.selected.includes(source.id)
        ? t("nav:palette.active")
        : undefined,
    keywords: ["scope", "machine", "source", source.id, source.label],
    group: "actions",
    icon: Cloud,
    run: () => {
      ctx.setScope({ ...ctx.scope, mode: "selected", selected: [source.id] });
      ctx.announce(t("nav:palette.actionScopeToSource", { source: source.label }));
    },
  }));

  return [
    ...pages,
    ...pageActions,
    ...views,
    ...projects,
    ...settings,
    ...config,
    ...actions,
    ...sourceActions,
  ];
}
