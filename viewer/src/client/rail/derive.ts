/**
 * Rail derivation: one phase of a {@link Project} in, what the unified
 * interface's phase page draws out (design-system.md "Unified interface",
 * "Calmer layout").
 * Pure (no DOM, no React), so unit tests run it in Node against fixtures.
 *
 * It builds on the core's waves, sprint runs and escalations
 * (`core/derive/run.ts`), the sprint status (`data/status.ts`) and the
 * attempt notes (`live/derive.ts`), and adds only what the rail
 * needs on top.
 *
 * **Rail rows.** The phase's sprints in plan order, grouped:
 *
 * | Row | Holds |
 * |-----|-------|
 * | "No run log" (first) | Sprints with no events that have work done (a task done, running or blocked): they ran before the log existed |
 * | One per logged wave, in log order | The sprints whose latest wave it is. Parallel when the logged wave holds more than one sprint |
 * | "Not run yet" (last) | Sprints with no events and no work done (added after the run); every sprint of a phase with no run log |
 *
 * Empty rows are left out. A sprint re-run in a later run of the phase sits
 * in its latest wave only. Sprints the log names but the phase file doesn't
 * have are left out.
 *
 * **Wave durations.** A wave ends at its last passing `doc_sync`. It starts
 * at its first `implement` `start` marker when one is logged, otherwise at
 * the previous wave's end in the same run (phase-verify writes the other
 * `implement` lines as verifying begins, so they can't mark the start). The
 * first wave of a run with no start marker reads "start not logged". A wave
 * whose sprints aren't all done is running and reads "N min so far".
 *
 * **Retries** per wave are the extra implementation runs across its sprints
 * (see {@link waveRetries}): a retry counts from its start marker.
 *
 * **Meta line.** The phase page's header line (see {@link phaseMeta}): the
 * state word and icon, done of eligible tasks, the wave count with the total
 * of the wave durations (none when a start isn't logged), retries, and when
 * the run finished or started.
 *
 * **Sprint card state**, first match wins:
 *
 * | State | When |
 * |-------|------|
 * | Needs you (`needs-you`, pink) | A task is blocked, or the sprint's latest wave ended in an escalation |
 * | Needs you (`manual`, violet) | The sprint has started (a task done or running, or run events for it) and its manual tasks are all that's left: every other task is done and no gate is running for it. Blocked wins when both apply |
 * | Waiting | The sprint passed verify or the wave test, but a sibling in its wave hasn't, so the wave's next gate can't run yet (typically the sibling is retrying) |
 * | Suite failed (red), Re-implementing, Suite retesting | The latest run's full test suite failed on the sprint, and where its retry has got to (see {@link suiteCardState}). At the suite's retry limit: Needs you (pink) |
 * | Verify failed, Wave test failed (red) | The sprint's latest step in the phase's latest run is a failed verify or wave test with retries left (not escalated), and the retry hasn't started |
 * | Implementing, Verifying, Wave testing, Doc syncing | The sprint's derived next gate in the phase's latest run |
 * | Re-implementing, Re-verifying, Wave retesting | The same, when that gate already ran for the sprint in this wave: a retry after a failure (or a re-check after a sibling's) |
 * | Complete | Every eligible task done |
 * | Waiting | Some tasks done, the rest not |
 * | Not started | Anything else (a manual task in a sprint that hasn't started included) |
 *
 * So a sprint with a manual task reads Implementing, Verifying and so on
 * while it is built, and Needs you only once the agents' tasks are done.
 *
 * **Full test suite.** The phase-end suite of the latest run (see
 * {@link SuiteView}) is one line under the last wave. While it runs or has
 * failed with retries left, the run isn't over: the meta line reads its
 * state, there's no run-end banner, and the phase is in progress. At its
 * retry limit it needs you. A failure no sprint caused (`warn`) is a warning
 * on that line only, never on a sprint, and the run-end banner asks you to fix
 * or accept it. An accepted failure is quiet: the phase can be complete.
 *
 * **Run notes** per sprint, in log order across every wave it ran in: each
 * failed attempt (with how it was resolved, once a later run of the same
 * gate passed), each full test suite attempt that failed on the sprint, and
 * each `partial` or `warn` result as "passed with notes".
 * While a failure is being retried, the open card also shows it under the
 * tasks table (see {@link currentFailure}); so does a pass with notes when
 * the sprint is reopened to fix them.
 *
 * **Phase groups** for phase states and the phase list: `complete` (every eligible task done,
 * and no sprint card in a gate state or Needs you), `future` (no task done,
 * running or blocked, and no run events), otherwise `progress`. A manual task
 * is eligible, so a phase with one left is never `complete`; on its own it is
 * not work started, so a phase whose only non-todo tasks are manual stays
 * `future`.
 */
import type {
  Phase,
  PhaseRuns,
  Progress,
  Project,
  RunGate,
  RunResult,
  Sprint,
  SprintRun,
  SprintRunState,
  SuiteRun,
  WaveRun,
} from '../../core/model.js';
import { isStartMarker } from '../../core/derive/run.js';
import {
  currentSprintRun,
  currentSuite,
  isSuiteActive,
  isSuiteSettled,
  phaseRuns,
  sprintRan,
  sprintStatus,
  suiteActive,
  suiteState,
  type SuiteState,
} from '../data/status.js';
import { formatTime, GATE_NAMES, plural } from '../format.js';
import { attemptNotes, attemptTitle, resolutionText, type AttemptResolution } from '../live/derive.js';
import { phaseBadge } from '../sprint/status.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** A sprint card's state (its badge). See the module comment. */
export type SprintState =
  | 'implementing'
  | 'verifying'
  | 'wave-testing'
  | 'doc-syncing'
  | 're-implementing'
  | 're-verifying'
  | 're-wave-testing'
  | 'verify-failed'
  | 'wave-test-failed'
  | 'suite-failed'
  | 'suite-retesting'
  | 'complete'
  | 'waiting'
  | 'not-started'
  | 'needs-you'
  | 'manual';

/** Badge words, typed in sentence case (CSS uppercases them). */
export const SPRINT_STATE_TEXT: Record<SprintState, string> = {
  implementing: 'Implementing',
  verifying: 'Verifying',
  'wave-testing': 'Wave testing',
  'doc-syncing': 'Doc syncing',
  're-implementing': 'Re-implementing',
  're-verifying': 'Re-verifying',
  're-wave-testing': 'Wave retesting',
  'verify-failed': 'Verify failed',
  'wave-test-failed': 'Wave test failed',
  'suite-failed': 'Suite failed',
  'suite-retesting': 'Suite retesting',
  complete: 'Complete',
  waiting: 'Waiting',
  'not-started': 'Not started',
  'needs-you': 'Needs you',
  manual: 'Needs you',
};

/** Card states where a gate is running (or about to, for a retry): the running (blue) look. */
const GATE_STATES: ReadonlySet<SprintState> = new Set<SprintState>([
  'implementing',
  'verifying',
  'wave-testing',
  'doc-syncing',
  're-implementing',
  're-verifying',
  're-wave-testing',
  'suite-retesting',
]);

/** Card states after a failed verify, wave test or full test suite with retries left: the failed (red) look. */
const FAILED_STATES: ReadonlySet<SprintState> = new Set<SprintState>(['verify-failed', 'wave-test-failed', 'suite-failed']);

/** Whether a card state is one of the gate (running) states. */
export function isGateState(state: SprintState): boolean {
  return GATE_STATES.has(state);
}

/** Whether a card state is a failed gate the run will retry. */
export function isFailedState(state: SprintState): boolean {
  return FAILED_STATES.has(state);
}

/** A gate is running, or failed and about to be retried: the sprint's run is still going. */
export function isActiveState(state: SprintState): boolean {
  return GATE_STATES.has(state) || FAILED_STATES.has(state);
}

/** One entry of a sprint's Run notes. */
export interface RunNote {
  /** `failed`: a failed attempt. `notes`: a `partial` or `warn` result ("passed with notes"). */
  kind: 'failed' | 'notes';
  gate: RunGate;
  result: RunResult;
  /** Logged attempt number. */
  attempt: number;
  /** Run index and wave number the step belongs to. */
  run: number;
  wave: number;
  /** `ts` as logged. */
  ts: string;
  /** 12-hour local time of `ts` ("9:25 PM"). */
  time: string;
  /** "Verify attempt 1 failed" / "Verify attempt 1 passed with notes". */
  title: string;
  /** The gate's summary, exactly as logged (may be empty). */
  summary: string;
  /** Failed attempts only: set once a later run of the same gate in the wave passed. */
  resolution: AttemptResolution | null;
  /** "Fixed in implement attempt 3; verify passed at 2:11 AM.", or `null` while unresolved and for `notes`. */
  resolutionText: string | null;
  /** 1-based line in the run log (a stable key). */
  line: number;
}

/** One sprint card on the rail. */
export interface RailSprint {
  id: string;
  title: string;
  goal: string | null;
  /** The sprint as parsed from the phase file. */
  sprint: Sprint;
  state: SprintState;
  /** {@link SPRINT_STATE_TEXT} of `state`. */
  stateText: string;
  /** The core's task counts for the sprint. */
  progress: Progress;
  /** The sprint's run in the phase's latest run, or `null` (none, or only in older runs). */
  run: SprintRun | null;
  /** See {@link RunNote}. Its length is the collapsed Run notes row's count. */
  runNotes: RunNote[];
  /** The failure being retried, shown under the open card's tasks. See {@link currentFailure}. */
  failure: CurrentFailure | null;
}

/** The failed attempt (or pass with notes) a sprint is retrying, with where the retry has got to. */
export interface CurrentFailure {
  /** A `failed` note, or a `notes` one when the sprint was reopened after a pass with notes. */
  note: RunNote;
  /** "Retry next · 2 attempts left", "Retrying with the failure attached", "Verifying the retry", "Fixing these notes". */
  statusText: string;
}

/** Which kind of rail row. See the module comment. */
export type RailRowKind = 'no-run-log' | 'wave' | 'not-run';

/** One rail row: a group of sprint cards with its wave column entry. */
export interface RailRow {
  kind: RailRowKind;
  /** Stable key: `no-run-log`, `not-run`, or `wave-{run}-{wave}`. */
  key: string;
  /** "Wave 2", "No run log", "Not run yet". */
  label: string;
  /** Wave number; `null` for the dashed groups. */
  wave: number | null;
  /** Run index; `null` for the dashed groups. */
  run: number | null;
  /** More than one sprint in the logged wave. Always `false` for the dashed groups. */
  parallel: boolean;
  /** `done` once every sprint's latest event is a passing doc sync, else `running`; `null` for the dashed groups. */
  state: 'done' | 'running' | null;
  /** Derived wave start `ts`, or `null` when not logged (and for the dashed groups). */
  startedAt: string | null;
  /** `ts` of the wave's last passing `doc_sync` once `done`, else `null`. */
  endedAt: string | null;
  /** Extra implement attempts across the wave's sprints. `0` for the dashed groups. */
  retries: number;
  /** "15 min", "4 min so far", "start not logged"; `null` for the dashed groups. */
  durationText: string | null;
  /** "27 min · 2 retries": the duration plus the retries when there are any; `null` for the dashed groups. */
  metaText: string | null;
  /** Sprint cards in plan order. Never empty. */
  sprints: RailSprint[];
}

/** Everything the rail shows for one phase. */
export interface RailView {
  phase: number;
  /** `false` when the phase has no run log: the rail is one "Not run yet" row. */
  hasRunLog: boolean;
  /** Rows in order: "No run log", waves, "Not run yet". */
  rows: RailRow[];
  /** Wave rows on the rail. */
  waves: number;
  /** Retries summed over the wave rows. */
  retries: number;
  /** "4 waves · 2 retries", or `null` with no run log. */
  summaryText: string | null;
  /** The phase page's meta line. See {@link PhaseMeta}. */
  meta: PhaseMeta;
  /** The latest run's phase-end full test suite, or `null` when the run hasn't reached it. */
  suite: SuiteView | null;
}

/** The phase-end full test suite line under the last wave. */
export interface SuiteView {
  state: SuiteState;
  /** "Running", "Passed", "Failed", "Retrying", "Retry limit reached", "Failing, not traced to a sprint", "Failure accepted". */
  stateText: string;
  /** "Attempt 2 of 3" on a retry or a failure; `null` on a first attempt that runs or passes. */
  attemptText: string | null;
  /** "3 min", "1 min so far"; "start not logged" never happens here (an attempt starts at its first line). */
  durationText: string;
  /** The sprints the latest attempt failed on, each with its failure as logged, in first-seen order. Empty unless failed, retrying, escalated or accepted. */
  failures: Array<{ sprint: string; summary: string }>;
  /** The failure no sprint caused, as logged, while `warned` or once accepted; otherwise `null`. */
  warning: string | null;
  /** When you accepted the failure and your reason (may be empty), or `null`. */
  accepted: { time: string; reason: string } | null;
  /** The test count on a pass, the first failure on a fail, as logged. Empty while running. */
  summary: string;
}

const SUITE_TEXT: Record<SuiteState, string> = {
  running: 'Running',
  passed: 'Passed',
  failed: 'Failed',
  retrying: 'Retrying',
  escalated: 'Retry limit reached',
  warned: 'Failing, not traced to a sprint',
  accepted: 'Failure accepted',
};

/** The latest run's suite as its rail line, or `null`. */
export function suiteView(runs: PhaseRuns | null, now: number = Date.now()): SuiteView | null {
  const suite = currentSuite(runs);
  if (!suite) return null;
  const state = suiteState(suite);
  const { latest } = suite;
  const failedNow = state === 'failed' || state === 'retrying' || state === 'escalated' || state === 'accepted';
  const retry = latest.attempt > 1 || (failedNow && latest.result === 'fail');
  return {
    state,
    stateText: SUITE_TEXT[state],
    attemptText: retry ? (latest.max > 0 ? `Attempt ${latest.attempt} of ${latest.max}` : `Attempt ${latest.attempt}`) : null,
    durationText: waveDurationText(
      { state: state === 'running' ? 'running' : 'done', startedAt: latest.startedAt, endedAt: latest.updatedAt },
      now,
    ),
    failures: failedNow ? latest.failures : [],
    warning: (state === 'warned' || state === 'accepted') && latest.result === 'warn' ? latest.summary : null,
    accepted: state === 'accepted' ? { time: formatTime(suite.accepted!.ts), reason: suite.accepted!.reason } : null,
    summary: latest.summary,
  };
}

/**
 * The phase page's meta line (design-system.md "Calmer layout", Phase page):
 * "Complete · 55 of 55 tasks · 4 waves, 69 min · No retries · Finished Oct 3,
 * 5:14 PM". Each field is one item; the page joins them with dots.
 */
export interface PhaseMeta {
  /**
   * The phase's state word, from its badge (`phaseBadge`): "Complete",
   * "Running wave 2 of 3", "1 task blocked", "Needs you", or the plain
   * "Not started" / "Waiting" (and "Deferred" / "Cut").
   */
  stateText: string;
  /** The state's icon and colour; `null` for the plain grey words. */
  stateIcon: 'pass' | 'run' | 'needs' | 'manual' | 'warn' | null;
  /** The badge kind the state comes from (`tag` for the plain words). */
  stateKind: 'pass' | 'run' | 'needs' | 'manual' | 'fail' | 'warn' | 'tag';
  /** Every eligible task done and nothing running or waiting on you: no status bar. */
  complete: boolean;
  done: number;
  eligible: number;
  /** "55 of 55 tasks" (done of eligible). */
  tasksText: string;
  /** Wave rows on the page (the logged waves). */
  waves: number;
  /** Total of the wave durations in whole minutes, or `null` when any wave's start isn't logged (or there are none). */
  minutes: number | null;
  /** "4 waves, 69 min", "4 waves" when a duration isn't logged, or "No run log". */
  wavesText: string;
  /** "No retries", "1 retry", "2 retries"; `null` with no run log. */
  retriesText: string | null;
  /** "Finished Oct 3, 5:14 PM" once the run has ended, "Started 2:40 PM" while it runs (the date only when it isn't today); else `null`. */
  timeText: string | null;
}

/** A phase's group. See the module comment. */
export type PhaseGroup = 'progress' | 'complete' | 'future';

/** A choice in the phase list's filter menu: every phase, or one group. */
export type PhaseFilter = 'all' | PhaseGroup;

/**
 * The phase list's filter (`?show=`): the groups shown, in menu order with no
 * repeats. Empty is All.
 */
export type PhaseShow = readonly PhaseGroup[];

/**
 * The phase list's filters in menu order: the label, and the line shown when
 * no phase matches (`null` for All, which is empty only with no phases).
 */
export const PHASE_FILTERS: ReadonlyArray<{ key: PhaseFilter; label: string; empty: string | null }> = [
  { key: 'all', label: 'All', empty: null },
  { key: 'progress', label: 'In progress', empty: 'No phases in progress' },
  { key: 'complete', label: 'Complete', empty: 'No complete phases' },
  { key: 'future', label: 'Not started', empty: 'No phases not started' },
];

// ---------------------------------------------------------------------------
// Rail view
// ---------------------------------------------------------------------------

const ZERO: Progress = {
  total: 0,
  eligible: 0,
  done: 0,
  percent: 0,
  byStatus: { todo: 0, active: 0, done: 0, blocked: 0, manual: 0, cut: 0, deferred: 0, unknown: 0 },
};

/**
 * Build the rail for one phase. See the module comment.
 *
 * @param now Epoch ms used for a running wave's "N min so far". Defaults to now.
 */
export function railView(project: Project, phase: Phase, now: number = Date.now()): RailView {
  const runs = phaseRuns(project, phase.number);
  const cards = new Map<string, RailSprint>(
    phase.sprints.map((s) => [s.id, railSprint(project, s, runs)] as const),
  );
  const planOrder = (ids: Iterable<string>): RailSprint[] =>
    phase.sprints.filter((s) => [...ids].includes(s.id)).map((s) => cards.get(s.id)!);

  if (!runs) {
    const rows = phase.sprints.length > 0 ? [dashedRow('not-run', [...cards.values()])] : [];
    return {
      phase: phase.number,
      hasRunLog: false,
      rows,
      waves: 0,
      retries: 0,
      summaryText: null,
      meta: phaseMeta(project, phase, null, rows, now),
      suite: null,
    };
  }

  // Each sprint sits in its latest wave.
  const placed = new Map<WaveRun, string[]>();
  const logged = new Set<string>();
  for (const s of phase.sprints) {
    const history = runs.sprintHistory[s.id];
    const latest = history?.[history.length - 1];
    if (!latest) continue;
    // Matched by value, not identity: in the browser the project arrives as
    // JSON, so `sprintHistory` and `waves` hold separate copies of each run.
    const wave = runs.waves.find(
      (w) =>
        w.run === latest.run &&
        w.wave === latest.wave &&
        w.sprints.some((sr) => sr.sprint === latest.sprint && sr.startedAt === latest.startedAt),
    );
    if (!wave) continue;
    logged.add(s.id);
    placed.set(wave, [...(placed.get(wave) ?? []), s.id]);
  }

  const rows: RailRow[] = [];
  const unlogged = phase.sprints.filter((s) => !logged.has(s.id));
  const ranUnlogged = unlogged.filter((s) => hasWork(project.progress.bySprint[s.id]));
  if (ranUnlogged.length > 0) rows.push(dashedRow('no-run-log', planOrder(ranUnlogged.map((s) => s.id))));

  runs.waves.forEach((wave, i) => {
    const ids = placed.get(wave);
    if (!ids) return;
    rows.push(waveRow(wave, previousInRun(runs.waves, i), planOrder(ids), now));
  });

  const notRun = unlogged.filter((s) => !ranUnlogged.includes(s));
  if (notRun.length > 0) rows.push(dashedRow('not-run', planOrder(notRun.map((s) => s.id))));

  const waveRows = rows.filter((r) => r.kind === 'wave');
  const retries = waveRows.reduce((n, r) => n + r.retries, 0) + (currentSuite(runs)?.retries ?? 0);
  return {
    phase: phase.number,
    hasRunLog: true,
    rows,
    waves: waveRows.length,
    retries,
    summaryText: `${plural(waveRows.length, 'wave')} · ${plural(retries, 'retry', 'retries')}`,
    meta: phaseMeta(project, phase, runs, rows, now),
    suite: suiteView(runs, now),
  };
}

// ---------------------------------------------------------------------------
// Phase meta line
// ---------------------------------------------------------------------------

/**
 * The phase page's meta line from the rail rows. See {@link PhaseMeta}.
 *
 * - The state is the phase badge's word with its icon; "Running · wave 2 of
 *   3" reads "Running wave 2 of 3" here.
 * - Minutes are the wave rows' durations added up (a running wave counts up
 *   to `now`), rounded once; any wave without a logged start leaves them out.
 * - The run has ended when every wave row is done and no sprint is in a gate
 *   or failed state (as {@link runEnd}): "Finished" and the latest wave end.
 *   Otherwise, with a run log, "Started" and the first event of the latest run.
 */
export function phaseMeta(
  project: Project,
  phase: Phase,
  runs: PhaseRuns | null,
  rows: readonly RailRow[],
  now: number = Date.now(),
): PhaseMeta {
  const badge = phaseBadge(project, phase);
  const progress = project.progress.byPhase[String(phase.number)];
  const done = progress?.done ?? 0;
  const eligible = progress?.eligible ?? 0;
  const stateIcon = badge.kind === 'tag' || badge.kind === 'fail' ? null : badge.kind;
  const stateText = badge.kind === 'run' ? badge.text.replace(' · ', ' ') : badge.text;
  const base = {
    stateText,
    stateIcon,
    stateKind: badge.kind,
    complete: badge.kind === 'pass',
    done,
    eligible,
    tasksText: `${done} of ${plural(eligible, 'task')}`,
  };
  if (!runs) {
    return { ...base, waves: 0, minutes: null, wavesText: 'No run log', retriesText: null, timeText: null };
  }

  const waveRows = rows.filter((r) => r.kind === 'wave');
  const minutes = totalMinutes(waveRows, now);
  const waves = plural(waveRows.length, 'wave');
  const retries = waveRows.reduce((n, r) => n + r.retries, 0) + (currentSuite(runs)?.retries ?? 0);
  const ended =
    waveRows.length > 0 &&
    waveRows.every((r) => r.state === 'done') &&
    !rows.some((r) => r.sprints.some((s) => isActiveState(s.state))) &&
    !suiteActive(runs);

  let timeText: string | null = null;
  if (ended) {
    const suite = currentSuite(runs);
    const end = latest([...waveRows.map((r) => r.endedAt), suite?.latest.updatedAt ?? null]);
    if (end !== null) timeText = `Finished ${formatWhen(end, now)}`;
  } else if (runs.waves.length > 0) {
    const run = Math.max(...runs.waves.map((w) => w.run));
    const start = earliest(runs.waves.filter((w) => w.run === run).map((w) => w.startedAt));
    if (start !== null) timeText = `Started ${formatWhen(start, now)}`;
  }

  return {
    ...base,
    waves: waveRows.length,
    minutes,
    wavesText: minutes === null ? waves : `${waves}, ${minutes === 0 ? 'under 1 min' : `${minutes} min`}`,
    retriesText: retries === 0 ? 'No retries' : plural(retries, 'retry', 'retries'),
    timeText,
  };
}

/** The wave rows' durations added up, in whole minutes; `null` when any start isn't logged or there are no waves. */
function totalMinutes(waveRows: readonly RailRow[], now: number): number | null {
  if (waveRows.length === 0) return null;
  let ms = 0;
  for (const r of waveRows) {
    const start = r.startedAt === null ? NaN : Date.parse(r.startedAt);
    const end = r.state === 'done' && r.endedAt !== null ? Date.parse(r.endedAt) : now;
    if (Number.isNaN(start) || Number.isNaN(end)) return null;
    ms += Math.max(0, end - start);
  }
  return Math.round(ms / 60_000);
}

function latest(values: ReadonlyArray<string | null>): string | null {
  let best: string | null = null;
  for (const v of values) if (v !== null && !Number.isNaN(Date.parse(v)) && (best === null || Date.parse(v) > Date.parse(best))) best = v;
  return best;
}

function earliest(values: ReadonlyArray<string | null>): string | null {
  let best: string | null = null;
  for (const v of values) if (v !== null && !Number.isNaN(Date.parse(v)) && (best === null || Date.parse(v) < Date.parse(best))) best = v;
  return best;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/**
 * A 12-hour local time, with the date in front when it isn't today: "2:40 PM",
 * "Oct 3, 5:14 PM", and the year too when it isn't this year ("Oct 3, 2025, 5:14 PM").
 */
export function formatWhen(ts: string, now: number = Date.now()): string {
  const date = new Date(ts);
  if (Number.isNaN(date.getTime())) return '';
  const today = new Date(now);
  const time = formatTime(date);
  if (
    date.getFullYear() === today.getFullYear() &&
    date.getMonth() === today.getMonth() &&
    date.getDate() === today.getDate()
  ) {
    return time;
  }
  const day = `${MONTHS[date.getMonth()]} ${date.getDate()}`;
  return date.getFullYear() === today.getFullYear() ? `${day}, ${time}` : `${day}, ${date.getFullYear()}, ${time}`;
}

/** A task done, running or blocked: the sprint has been worked on. A manual task alone is not work. */
function hasWork(progress: Progress | undefined): boolean {
  if (!progress) return false;
  return progress.done > 0 || progress.byStatus.active > 0 || progress.byStatus.blocked > 0;
}

/** The wave before `waves[i]` in the same run, or `null` when it is the run's first. */
function previousInRun(waves: readonly WaveRun[], i: number): WaveRun | null {
  const prev = waves[i - 1];
  const wave = waves[i]!;
  return prev && prev.run === wave.run ? prev : null;
}

function dashedRow(kind: 'no-run-log' | 'not-run', sprints: RailSprint[]): RailRow {
  return {
    kind,
    key: kind,
    label: kind === 'no-run-log' ? 'No run log' : 'Not run yet',
    wave: null,
    run: null,
    parallel: false,
    state: null,
    startedAt: null,
    endedAt: null,
    retries: 0,
    durationText: null,
    metaText: null,
    sprints,
  };
}

function waveRow(wave: WaveRun, previous: WaveRun | null, sprints: RailSprint[], now: number): RailRow {
  const state = wave.endedAt !== null ? 'done' : 'running';
  const startedAt = waveStart(wave, previous);
  const endedAt = state === 'done' ? lastDocSyncPass(wave) : null;
  const retries = waveRetries(wave);
  const durationText = waveDurationText({ state, startedAt, endedAt }, now);
  return {
    kind: 'wave',
    key: `wave-${wave.run}-${wave.wave}`,
    label: `Wave ${wave.wave}`,
    wave: wave.wave,
    run: wave.run,
    parallel: wave.sprints.length > 1,
    state,
    startedAt,
    endedAt,
    retries,
    durationText,
    metaText: retries > 0 ? `${durationText} · ${plural(retries, 'retry', 'retries')}` : durationText,
    sprints,
  };
}

/** The first `implement` `start` marker, else the previous wave's end, else `null`. */
export function waveStart(wave: WaveRun, previous: WaveRun | null): string | null {
  const start = wave.events.find(isStartMarker);
  if (start) return start.ts;
  return previous ? lastDocSyncPass(previous) : null;
}

/** `ts` of the wave's last passing (not failed) `doc_sync`, or `null`. */
export function lastDocSyncPass(wave: WaveRun): string | null {
  for (let i = wave.events.length - 1; i >= 0; i--) {
    const e = wave.events[i]!;
    if (e.gate === 'doc_sync' && e.result !== 'fail') return e.ts;
  }
  return null;
}

/**
 * Extra implementation runs across the wave's sprints. Each `start` marker
 * begins a run, and so does an `implement` result with no start before it (a
 * log from before start markers); a result after a start closes that run. So
 * a retry counts as soon as it starts, and never twice.
 */
export function waveRetries(wave: WaveRun): number {
  let n = 0;
  for (const sr of wave.sprints) {
    let runsOfImplement = 0;
    let open = false;
    for (const e of sr.events) {
      if (e.gate !== 'implement') continue;
      if (isStartMarker(e)) {
        runsOfImplement++;
        open = true;
      } else {
        if (!open) runsOfImplement++;
        open = false;
      }
    }
    if (runsOfImplement > 1) n += runsOfImplement - 1;
  }
  return n;
}

/**
 * "15 min" (done), "4 min so far" (running), or "start not logged". Minutes
 * are rounded; under half a minute reads "under 1 min".
 */
export function waveDurationText(
  wave: { state: 'done' | 'running'; startedAt: string | null; endedAt: string | null },
  now: number,
): string {
  const start = wave.startedAt === null ? NaN : Date.parse(wave.startedAt);
  if (Number.isNaN(start)) return 'start not logged';
  const end = wave.state === 'done' && wave.endedAt !== null ? Date.parse(wave.endedAt) : now;
  if (Number.isNaN(end)) return 'start not logged';
  const minutes = Math.round(Math.max(0, end - start) / 60_000);
  const text = minutes === 0 ? 'under 1 min' : `${minutes} min`;
  return wave.state === 'running' ? `${text} so far` : text;
}

// ---------------------------------------------------------------------------
// Sprint cards
// ---------------------------------------------------------------------------

function railSprint(project: Project, sprint: Sprint, runs: PhaseRuns | null): RailSprint {
  const progress = project.progress.bySprint[sprint.id] ?? ZERO;
  const run = currentSprintRun(runs, sprint.id);
  const state = cardState(sprint, progress, run, sprintRan(runs, sprint.id), runs);
  const notes = runNotes(runs, sprint.id);
  const fromSuite = state !== 'needs-you' && suiteCardState(runs, sprint.id) === state;
  return {
    id: sprint.id,
    title: sprint.title,
    goal: sprint.goal,
    sprint,
    state,
    stateText: SPRINT_STATE_TEXT[state],
    progress,
    run,
    runNotes: notes,
    failure: fromSuite ? suiteFailure(state, currentSuite(runs), notes) : currentFailure(state, run, notes),
  };
}

/**
 * The full test suite failure a sprint is retrying, for a card whose state
 * comes from the suite ({@link suiteCardState}): its latest unresolved suite
 * note in the suite's run, with where the retry has got to.
 */
export function suiteFailure(state: SprintState, suite: SuiteRun | null, notes: readonly RunNote[]): CurrentFailure | null {
  if (!suite) return null;
  const note = [...notes].reverse().find((n) => n.kind === 'failed' && n.gate === 'suite' && n.run === suite.run && n.resolution === null);
  if (!note) return null;
  if (state === 'suite-failed') {
    const left = suite.latest.max - note.attempt;
    return { note, statusText: suite.latest.max > 0 && left > 0 ? `Retry next · ${plural(left, 'attempt')} left` : 'Retry next' };
  }
  return { note, statusText: state === 're-implementing' ? RETRY_STATUS['re-implementing']! : 'Running the full test suite again' };
}

/** Where a retry has got to, under the failure it's fixing. */
const RETRY_STATUS: Partial<Record<SprintState, string>> = {
  're-implementing': 'Retrying with the failure attached',
  're-verifying': 'Verifying the retry',
  're-wave-testing': 'Wave testing the retry',
};

/** Where a rework after a pass with notes has got to, under the notes it's fixing. */
const NOTES_STATUS: Partial<Record<SprintState, string>> = {
  're-implementing': 'Fixing these notes',
  're-verifying': 'Verifying the fixes',
  're-wave-testing': 'Wave testing the fixes',
};

/**
 * What a sprint is retrying, while the card is in a gate or failed state:
 *
 * - the latest failed verify or wave test in its current wave that no later
 *   run of the same gate has passed;
 * - else, while it reads Re-implementing, Re-verifying or Wave retesting, the
 *   latest pass with notes (`partial` or `warn`) in its current wave that an
 *   `implement` `start` came after: the sprint was reopened to fix them.
 *
 * `null` otherwise (never failed, fixed, or escalated, which the escalation
 * banner shows instead).
 */
export function currentFailure(state: SprintState, run: SprintRun | null, notes: readonly RunNote[]): CurrentFailure | null {
  if (!run || !isActiveState(state)) return null;
  const failure = currentFailedNote(state, run, notes);
  if (failure) return failure;
  const status = NOTES_STATUS[state];
  if (status === undefined) return null;
  const lastStart = run.events.reduce((line, e) => (isStartMarker(e) ? Math.max(line, e.line) : line), 0);
  const note = [...notes]
    .reverse()
    .find((n) => n.kind === 'notes' && n.run === run.run && n.wave === run.wave && n.line < lastStart);
  return note ? { note, statusText: status } : null;
}

function currentFailedNote(state: SprintState, run: SprintRun, notes: readonly RunNote[]): CurrentFailure | null {
  const note = [...notes]
    .reverse()
    .find(
      (n) =>
        n.kind === 'failed' &&
        (n.gate === 'verify' || n.gate === 'wave_test') &&
        n.run === run.run &&
        n.wave === run.wave &&
        n.resolution === null,
    );
  if (!note) return null;
  if (isFailedState(state)) {
    const max = run.steps.find((s) => s.line === note.line)?.max ?? 0;
    const left = max - note.attempt;
    return { note, statusText: max > 0 && left > 0 ? `Retry next · ${plural(left, 'attempt')} left` : 'Retry next' };
  }
  return { note, statusText: RETRY_STATUS[state] ?? '' };
}

const RUNNING: Record<SprintRunState, SprintState | null> = {
  implementing: 'implementing',
  verifying: 'verifying',
  testing: 'wave-testing',
  syncing: 'doc-syncing',
  done: null,
  failed: null,
};

/** The retry word of a gate state whose gate already ran in the sprint's wave. Doc sync runs once. */
const RETRYING: Partial<Record<SprintState, { state: SprintState; gate: RunGate }>> = {
  implementing: { state: 're-implementing', gate: 'implement' },
  verifying: { state: 're-verifying', gate: 'verify' },
  'wave-testing': { state: 're-wave-testing', gate: 'wave_test' },
};

/**
 * A sprint card's state from its task counts and its run in the phase's latest
 * run. See the module comment.
 *
 * @param ran Whether the run log has events for the sprint in any run;
 *   defaults to whether `run` is set.
 * @param runs The phase's run log, to tell when a sibling in the sprint's
 *   wave holds it (see {@link heldByWave}). Without it, a sprint is never held.
 */
export function cardState(
  sprint: Sprint,
  progress: Progress | undefined,
  run: SprintRun | null,
  ran: boolean = run !== null,
  runs: PhaseRuns | null = null,
): SprintState {
  const status = sprintStatus(sprint, progress, run, ran);
  if (status === 'needs') return 'needs-you';
  if (status === 'manual') return 'manual';
  const suite = suiteCardState(runs, sprint.id);
  if (suite !== null) return suite;
  if (heldByWave(runs, run)) return 'waiting';
  const gate = runningGate(run);
  if (gate !== null) return gate;
  if (status === 'complete') return 'complete';
  return (progress?.done ?? 0) > 0 ? 'waiting' : 'not-started';
}

/**
 * The card state the latest run's full test suite gives a sprint, or `null`
 * when it says nothing about it (no suite, passed, accepted, no sprint to
 * blame, or the sprint isn't one it failed on or re-checks):
 *
 * | State | When |
 * |-------|------|
 * | Needs you | The suite failed on the sprint at its retry limit |
 * | Re-implementing | The sprint's retry started (`implement` `start`) after the suite failed |
 * | Suite retesting | Its retry finished, or the attempt now running re-checks it |
 * | Suite failed | The suite's latest attempt failed on it, and the retry hasn't started |
 */
export function suiteCardState(runs: PhaseRuns | null, sprintId: string): SprintState | null {
  const suite = currentSuite(runs);
  if (!suite) return null;
  const { latest } = suite;
  if (latest.result === 'running') return latest.retried.includes(sprintId) ? 'suite-retesting' : null;
  if (latest.result !== 'fail' || suite.accepted) return null;
  const retry = suite.retrying.find((r) => r.sprint === sprintId);
  if (retry) return retry.state === 'implementing' ? 're-implementing' : 'suite-retesting';
  if (!latest.failures.some((f) => f.sprint === sprintId)) return null;
  return suite.escalated ? 'needs-you' : 'suite-failed';
}

/** {@link cardState} looked up from the project. */
export function sprintCardState(project: Project, sprint: Sprint): SprintState {
  const runs = phaseRuns(project, sprint.phase);
  return cardState(
    sprint,
    project.progress.bySprint[sprint.id],
    currentSprintRun(runs, sprint.id),
    sprintRan(runs, sprint.id),
    runs,
  );
}

// ---------------------------------------------------------------------------
// Run end
// ---------------------------------------------------------------------------

/** The line under the last wave once the phase's run has ended. See {@link runEnd}. */
export interface RunEnd {
  /**
   * `pass` (green): nothing needs you. `needs` (pink): a blocked task or an
   * escalation. `warn` (amber): the full test suite fails with no sprint to
   * blame. `manual` (violet): only manual tasks.
   */
  kind: 'pass' | 'needs' | 'warn' | 'manual';
  /** "Phase run complete", or "Run paused" when sprints are left but something needs you. */
  title: string;
  /** "1 task needs your attention", or `null` when nothing does. */
  attentionText: string | null;
  /** One line per thing that needs you: "Sprint 2.5 · task 3 blocked". */
  items: string[];
}

/**
 * How the phase's run ended, once it has: the phase has a run log, every
 * logged wave is done and no sprint is in a gate state. "Phase run complete"
 * when every sprint is Complete or Needs you; "Run paused" when sprints are
 * left and something needs you; otherwise (a run stopped with nothing to do
 * for you) `null`. What needs you: blocked tasks, open escalations, and
 * manual tasks left in sprints that have started.
 */
export function runEnd(view: RailView): RunEnd | null {
  if (!view.hasRunLog) return null;
  const waves = view.rows.filter((r) => r.kind === 'wave');
  if (waves.length === 0 || waves.some((r) => r.state !== 'done')) return null;
  const sprints = view.rows.flatMap((r) => r.sprints);
  if (sprints.some((s) => isActiveState(s.state))) return null;
  if (view.suite && isSuiteActive(view.suite.state)) return null;

  const items: string[] = [];
  let tasks = 0;
  let escalations = 0;
  let needs = false;
  let warnings = 0;
  if (view.suite?.state === 'warned') {
    items.push(`${GATE_NAMES.suite} failing, not traced to a sprint: fix and re-run it, or accept it`);
    warnings++;
  }
  if (view.suite?.state === 'escalated') {
    const ids = view.suite.failures.map((f) => f.sprint);
    const on = ids.length > 0 ? ` on sprint ${ids.join(', ')}` : '';
    items.push(`${GATE_NAMES.suite} retry limit reached${on}`);
    escalations++;
    needs = true;
  }
  for (const s of sprints) {
    if (s.run?.escalation) {
      items.push(`Sprint ${s.id} · ${GATE_NAMES[s.run.escalation.gate]} retry limit reached`);
      escalations++;
      needs = true;
    }
    for (const t of s.sprint.tasks) {
      const n = t.number === null ? '' : ` ${t.number}`;
      if (t.status === 'blocked') {
        items.push(`Sprint ${s.id} · task${n} blocked`);
        tasks++;
        needs = true;
      } else if (t.status === 'manual' && (s.state === 'manual' || s.state === 'needs-you')) {
        items.push(`Sprint ${s.id} · task${n} is yours to do`);
        tasks++;
      }
    }
  }

  const finished = sprints.every((s) => s.state === 'complete' || s.state === 'needs-you' || s.state === 'manual');
  if (!finished && items.length === 0) return null;
  const n = tasks + escalations + warnings;
  const noun = warnings > 0 ? 'item' : escalations === 0 ? 'task' : tasks === 0 ? 'escalation' : 'item';
  return {
    kind: needs ? 'needs' : warnings > 0 ? 'warn' : items.length > 0 ? 'manual' : 'pass',
    title: finished ? 'Phase run complete' : 'Run paused',
    attentionText: n === 0 ? null : `${plural(n, noun)} ${n === 1 ? 'needs' : 'need'} your attention`,
    items,
  };
}

/** How far through a wave's gates each run state is. Implement comes before verify, then wave test, then doc sync. */
const GATE_ORDER: Record<SprintRunState, number> = {
  implementing: 0,
  failed: 0,
  verifying: 1,
  testing: 2,
  syncing: 3,
  done: 4,
};

/**
 * Whether the sprint is held by its wave: it passed verify (or the wave
 * test), but the next gate runs once for the whole wave, and a sibling in the
 * same wave hasn't reached it yet, typically one retrying after a failed
 * verify. The card then reads Waiting, not the gate it's waiting for.
 */
export function heldByWave(runs: PhaseRuns | null, run: SprintRun | null): boolean {
  if (!runs || !run || run.escalation || (run.state !== 'testing' && run.state !== 'syncing')) return false;
  const wave = runs.waves.find((w) => w.run === run.run && w.wave === run.wave);
  return wave?.sprints.some((s) => s.sprint !== run.sprint && GATE_ORDER[s.state] < GATE_ORDER[run.state]) ?? false;
}

/**
 * The state word of the sprint's derived next gate, or `null` when no gate is
 * next. A failed verify or wave test with retries left reads Verify failed or
 * Wave test failed until the retry's start line; a gate that already ran in
 * the wave reads as its retry (Re-implementing, Re-verifying, Wave retesting).
 */
function runningGate(run: SprintRun | null): SprintState | null {
  if (!run || run.escalation) return null;
  if (run.state === 'failed') {
    const last = run.steps[run.steps.length - 1];
    if (last?.gate === 'verify') return 'verify-failed';
    if (last?.gate === 'wave_test') return 'wave-test-failed';
    return null;
  }
  const gate = RUNNING[run.state];
  if (gate === null) return null;
  // Steps leave out start markers, so an implement step here is an earlier, finished run.
  const retry = RETRYING[gate];
  return retry && run.steps.some((s) => s.gate === retry.gate) ? retry.state : gate;
}

// ---------------------------------------------------------------------------
// Run notes
// ---------------------------------------------------------------------------

/** Every failed attempt and every `partial` / `warn` result for a sprint, in log order. See the module comment. */
export function runNotes(runs: PhaseRuns | null, sprintId: string): RunNote[] {
  const notes: RunNote[] = [];
  for (const sr of runs?.sprintHistory[sprintId] ?? []) {
    const failed = new Map(attemptNotes(sr.steps).map((n) => [n.line, n] as const));
    for (const step of sr.steps) {
      const base = {
        gate: step.gate,
        result: step.result,
        attempt: step.attempt,
        run: sr.run,
        wave: sr.wave,
        ts: step.ts,
        time: formatTime(step.ts),
        summary: step.summary,
        line: step.line,
      };
      if (step.result === 'fail') {
        const resolution = failed.get(step.line)?.resolution ?? null;
        notes.push({
          ...base,
          kind: 'failed',
          title: attemptTitle(step),
          resolution,
          resolutionText: resolution ? resolutionText(resolution) : null,
        });
      } else if (step.result === 'partial' || step.result === 'warn') {
        notes.push({
          ...base,
          kind: 'notes',
          title: `${GATE_NAMES[step.gate]} attempt ${step.attempt} passed with notes`,
          resolution: null,
          resolutionText: null,
        });
      }
    }
  }
  for (const suite of runs?.suites ?? []) {
    suite.history.forEach((a, i) => {
      const failure = a.failures.find((f) => f.sprint === sprintId);
      if (a.result !== 'fail' || !failure) return;
      const later = suite.history.slice(i + 1);
      const passed = later.find((l) => l.result === 'pass');
      // A later `warn` attempt: the suite still fails, but no longer because of this sprint.
      const cleared = passed ?? later.find((l) => l.result === 'warn');
      let resolution: AttemptResolution | null = null;
      if (cleared) {
        resolution = { implementAttempt: null, gate: 'suite', attempt: cleared.attempt, ts: cleared.updatedAt };
        if (!passed) resolution.outcome = 'cleared';
      } else if (suite.accepted?.sprints.includes(sprintId)) {
        resolution = { implementAttempt: null, gate: 'suite', attempt: a.attempt, ts: suite.accepted.ts, outcome: 'accepted' };
      }
      notes.push({
        kind: 'failed',
        gate: 'suite',
        result: 'fail',
        attempt: a.attempt,
        run: suite.run,
        // The suite runs after the last wave and belongs to none.
        wave: 0,
        ts: a.updatedAt,
        time: formatTime(a.updatedAt),
        title: `${GATE_NAMES.suite} attempt ${a.attempt} failed`,
        summary: failure.summary,
        resolution,
        resolutionText: resolution ? resolutionText(resolution) : null,
        line: a.lastLine,
      });
    });
  }
  return notes.sort((a, b) => a.line - b.line);
}

// ---------------------------------------------------------------------------
// Phase groups
// ---------------------------------------------------------------------------

/** Card states that keep a phase in progress however many tasks are done: the active ones and Needs you. */
function isBusy(state: SprintState): boolean {
  return isActiveState(state) || state === 'needs-you' || state === 'manual';
}

/** Which group a phase falls under. See the module comment. */
export function phaseGroup(project: Project, phase: Phase): PhaseGroup {
  const progress = project.progress.byPhase[String(phase.number)];
  const runs = phaseRuns(project, phase.number);
  // Card states, not `sprintStatus`: a complete sprint whose gate is running again is busy.
  const suite = currentSuite(runs);
  const busy =
    phase.sprints.some((s) => isBusy(sprintCardState(project, s))) ||
    (suite !== null && !isSuiteSettled(suiteState(suite)));
  const complete = progress !== undefined && progress.eligible > 0 && progress.done === progress.eligible;
  if (complete && !busy) return 'complete';
  const started = hasWork(progress) || (runs !== null && runs.events.length > 0);
  return started || busy ? 'progress' : 'future';
}

/** Phase counts per group, and of all phases (the phase list's filter menu). */
export function phaseGroupCounts(project: Project): Record<PhaseFilter, number> {
  return countGroups(project.phases.map((phase) => phaseGroup(project, phase)));
}

/** How many of `groups` fall in each group, and in all. */
export function countGroups(groups: readonly PhaseGroup[]): Record<PhaseFilter, number> {
  const counts: Record<PhaseFilter, number> = { all: groups.length, progress: 0, complete: 0, future: 0 };
  for (const group of groups) counts[group]++;
  return counts;
}
