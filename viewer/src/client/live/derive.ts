/**
 * Wave timeline derivation: one phase of a {@link Project} in, its waves,
 * pipelines and attempt notes out. Pure (no DOM, no React), so unit tests run
 * it in Node against fixtures.
 *
 * It was the Live run screen's view model; that screen is retired (Sprint
 * 7.4) and the rail (`rail/derive.ts`) draws waves itself. What the unified
 * interface still uses from here: `liveView`'s wave count for the phase
 * badge's "Running · wave 1 of 2" (`sprint/status.ts`), `attemptNotes`,
 * `attemptTitle` and `resolutionText` for the rail's Run notes, and
 * `escalationTitle` / `ESCALATION_TEXT` for the escalation banner.
 *
 * It builds on the core's derived waves, sprint states and escalations
 * (`core/derive/run.ts`).
 *
 * **Which waves.** The phase's latest run (a drop in wave number starts a new
 * run; earlier runs are history). Its logged waves
 * come first, in order. Sprints of the phase that the run hasn't reached yet
 * (and that aren't already complete) follow as **waiting** waves, grouped by
 * their Dependencies: a sprint whose same-phase dependencies are all placed
 * goes in the next wave, one that depends on a waiting sprint goes a wave
 * after it. The log doesn't say which sprints a wave will hold until it
 * starts, so this is a forecast, and the log replaces it wave by wave.
 *
 * A waiting sprint whose same-phase dependencies all sit in waves *before*
 * the running wave is shown in the running wave, as a waiting card (title and
 * goal, no pipeline): gate agents write the `implement` line only when verify
 * runs, so a sprint being implemented has no event yet. It never shows
 * "implementing" without an event.
 *
 * **Wave state.** `running`: the run's last logged wave, not yet ended.
 * `done`: every sprint's latest event is a passing doc sync (the core's
 * `endedAt`). `incomplete`: an earlier logged wave that never ended (the
 * viewer doesn't guess why). `waiting`: forecast, nothing logged yet.
 *
 * **Mode and "depends on".** The log records neither, so a wave with more
 * than one sprint is Parallel, and its note comes from its sprints'
 * Dependencies: another phase ("Phase 1"), an earlier wave on this screen
 * ("wave 1"), or a sprint shown in no wave ("sprint 3.2"). No note when
 * nothing is known.
 *
 * **Pipeline.** One fixed row per sprint: Implement → Verify → Wave test → Sync.
 * Wave test is there when the sprint has a browser test (a `ui:` route and no
 * `skip-ui: true`), or when the log has a failed wave test for it, so a
 * failure is never hidden. Each stage shows its latest state; the derived
 * next gate (from the core's sprint state) shows as running, in the running
 * wave only. The count is how many times the gate ran in the wave (the true
 * sequence, not the logged `attempt` label), counting a running gate's
 * current run; the screen shows it only above 1. Retries never add stages.
 */
import type {
  Escalation,
  GateStep,
  Phase,
  PhaseRuns,
  Project,
  RunGate,
  Sprint,
  SprintRun,
  SprintRunState,
  WaveRun,
} from '../../core/model.js';
import { lastEventAt, phaseOfSprintId, phaseRuns } from '../data/status.js';
import { formatTime, GATE_CHIPS, GATE_NAMES } from '../format.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** A gate that has a stage in the pipeline. */
export type StageGate = 'implement' | 'verify' | 'wave_test' | 'doc_sync';

/** A stage chip's state (design-system.md "Stage pipeline"). */
export type StageState = 'not-started' | 'done' | 'passed' | 'failed' | 'running';

/** One chip of a sprint's pipeline. */
export interface StageView {
  gate: StageGate;
  /** Chip label as typed in the DOM ("Implement", "Wave test"); CSS uppercases it. */
  label: string;
  state: StageState;
  /** Runs of this gate in the wave, including a running one. Shown as "×N" only when above 1. */
  count: number;
}

/** How a failed attempt was resolved, once a later run of the same gate passed. */
export interface AttemptResolution {
  /** Attempt of the last `implement` between the failure and the pass, or `null` when none was logged. */
  implementAttempt: number | null;
  /** The gate that passed (the failed one). */
  gate: RunGate;
  /** Logged attempt of the passing run. */
  attempt: number;
  /** `ts` of the passing run (of the acceptance, when `outcome` is `accepted`). */
  ts: string;
  /**
   * Set when no run passed: `accepted` (you accepted the full test suite's
   * failure), `cleared` (a later suite attempt still failed, but not on this
   * sprint). Absent for a pass.
   */
  outcome?: 'accepted' | 'cleared';
}

/** One failed attempt, as an attempt note under the pipeline. */
export interface AttemptNote {
  gate: RunGate;
  /** Logged attempt number. */
  attempt: number;
  /** `ts` of the failure. */
  ts: string;
  /** The gate's summary, exactly as logged (may be empty). */
  summary: string;
  /** 1-based line of the failure in the run log (a stable key). */
  line: number;
  /** `null` until a later run of the same gate passes. */
  resolution: AttemptResolution | null;
}

/** One sprint card. */
export interface SprintCardView {
  id: string;
  /** Title from the phase file; empty when the log names a sprint the file doesn't have. */
  title: string;
  /** Goal from the phase file, or `null`. */
  goal: string | null;
  /** `true` for a sprint with nothing logged in this wave: title and goal only, no pipeline. */
  waiting: boolean;
  /** The core's state for the sprint in this wave; `null` when waiting. */
  state: SprintRunState | null;
  /** Empty when waiting. */
  stages: StageView[];
  /** Failed attempts in line order. Empty when waiting. */
  notes: AttemptNote[];
  /** The escalation that ended this sprint's wave, or `null`. */
  escalation: Escalation | null;
}

/** A wave card's state. See the module comment. */
export type WaveState = 'running' | 'done' | 'incomplete' | 'waiting';

/** One wave card. */
export interface WaveView {
  /** Wave number (logged, or forecast for a waiting wave). */
  wave: number;
  /** Run index for a logged wave; `null` for a waiting one. */
  run: number | null;
  state: WaveState;
  /** More than one sprint: "∥ Parallel"; otherwise "Sequential". */
  parallel: boolean;
  /** "depends on Phase 1" / "depends on wave 1", or `null` when nothing is known. */
  dependsOn: string | null;
  /** `ts` of the wave's first event; `null` when waiting. */
  startedAt: string | null;
  /** `ts` the wave ended; `null` unless `done`. */
  endedAt: string | null;
  cards: SprintCardView[];
}

/** Everything the Live run screen shows for one phase. */
export interface LiveView {
  phase: number;
  /** `false` when the phase has no run log: the screen shows the progress-only banner instead of waves. */
  hasRunLog: boolean;
  /** Wave cards in order: logged waves of the latest run, then waiting ones. */
  waves: WaveView[];
  /** "Wave X": the running wave, else the last logged wave; `null` when nothing is logged. */
  current: number | null;
  /** "of Y": the highest wave number on screen (0 when there are no waves). */
  total: number;
  /** Failed attempts in the latest run that had retries left. */
  retries: number;
  /** Newest event time in the phase's log (ms since the epoch), or `null`. */
  lastEventAt: number | null;
  /** Current escalations for the phase, in log order. */
  escalations: Escalation[];
  /** Identifies the running wave (`phase:run:wave`), or `null` when none is running. Changes when a new wave starts. */
  runningKey: string | null;
}

// ---------------------------------------------------------------------------
// Live view
// ---------------------------------------------------------------------------

const NEXT_GATE: Record<SprintRunState, StageGate | null> = {
  implementing: 'implement',
  verifying: 'verify',
  testing: 'wave_test',
  syncing: 'doc_sync',
  done: null,
  failed: null,
};

/** Build the Live run screen's data for one phase. See the module comment. */
export function liveView(project: Project, phase: Phase): LiveView {
  const runs = phaseRuns(project, phase.number);
  if (!runs) {
    return {
      phase: phase.number,
      hasRunLog: false,
      waves: [],
      current: null,
      total: 0,
      retries: 0,
      lastEventAt: null,
      escalations: [],
      runningKey: null,
    };
  }

  const logged = latestRunWaves(runs);
  const last = logged[logged.length - 1];
  const running = last && last.endedAt === null ? last : null;
  const byId = new Map<string, Sprint>(phase.sprints.map((s) => [s.id, s] as const));

  // Where each logged sprint sits.
  const waveOf = new Map<string, number>();
  for (const w of logged) for (const sr of w.sprints) if (!waveOf.has(sr.sprint)) waveOf.set(sr.sprint, w.wave);

  // Sprints the run hasn't reached yet.
  const remaining = phase.sprints.filter((s) => !waveOf.has(s.id) && !isFinished(project, s));
  const remainingIds = new Set(remaining.map((s) => s.id));

  // Waiting sprints that can already be in the running wave.
  const joinRunning = new Set<string>();
  if (running) {
    for (const s of remaining) {
      const deps = samePhaseDeps(s, phase.number);
      const ready = deps.every((id) => !remainingIds.has(id) && (waveOf.get(id) ?? -Infinity) < running.wave);
      if (ready) joinRunning.add(s.id);
    }
  }
  for (const id of joinRunning) waveOf.set(id, running!.wave);

  // Forecast the rest by dependency level.
  const forecast = remaining.filter((s) => !joinRunning.has(s.id));
  const forecastIds = new Set(forecast.map((s) => s.id));
  const levels = dependencyLevels(forecast, forecastIds, phase.number);
  const base = (last?.wave ?? 0) + 1;
  const planned = new Map<number, Sprint[]>();
  for (const s of forecast) {
    const n = base + (levels.get(s.id) ?? 0);
    waveOf.set(s.id, n);
    const list = planned.get(n) ?? [];
    list.push(s);
    planned.set(n, list);
  }

  const waves: WaveView[] = [];
  for (const w of logged) {
    const isRunning = w === running;
    const cards = w.sprints.map((sr) => loggedCard(sr, byId.get(sr.sprint), isRunning));
    if (isRunning) {
      for (const s of remaining) if (joinRunning.has(s.id)) cards.push(waitingCard(s));
    }
    waves.push({
      wave: w.wave,
      run: w.run,
      state: w.endedAt !== null ? 'done' : isRunning ? 'running' : 'incomplete',
      parallel: cards.length > 1,
      dependsOn: null,
      startedAt: w.startedAt,
      endedAt: w.endedAt,
      cards,
    });
  }
  for (const n of [...planned.keys()].sort((a, b) => a - b)) {
    const cards = planned.get(n)!.map(waitingCard);
    waves.push({
      wave: n,
      run: null,
      state: 'waiting',
      parallel: cards.length > 1,
      dependsOn: null,
      startedAt: null,
      endedAt: null,
      cards,
    });
  }
  for (const w of waves) {
    w.dependsOn = dependsOnNote(
      w.cards.map((c) => byId.get(c.id)).filter((s): s is Sprint => s !== undefined),
      w.wave,
      waveOf,
      phase.number,
    );
  }

  return {
    phase: phase.number,
    hasRunLog: true,
    waves,
    current: running?.wave ?? last?.wave ?? null,
    total: waves.reduce((max, w) => Math.max(max, w.wave), 0),
    retries: countRetries(logged),
    lastEventAt: lastEventAt(runs),
    escalations: runs.escalations,
    runningKey: running ? `${phase.number}:${running.run}:${running.wave}` : null,
  };
}

/** The waves of the log's latest run, in order. */
export function latestRunWaves(runs: PhaseRuns): WaveRun[] {
  const latest = runs.waves.reduce((max, w) => Math.max(max, w.run), 0);
  return runs.waves.filter((w) => w.run === latest);
}

/** A sprint that won't run again: every eligible task done, or nothing eligible (all cut or deferred). */
function isFinished(project: Project, sprint: Sprint): boolean {
  const p = project.progress.bySprint[sprint.id];
  if (!p || p.total === 0) return false;
  return p.eligible === 0 || p.done === p.eligible;
}

/** Same-phase sprint ids a sprint depends on. */
function samePhaseDeps(sprint: Sprint, phase: number): string[] {
  const out: string[] = [];
  for (const d of sprint.dependencies) {
    for (const id of d.sprints) {
      if (id !== sprint.id && phaseOfSprintId(id) === phase && !out.includes(id)) out.push(id);
    }
  }
  return out;
}

/** 0 for a sprint with no dependency among `ids`, else one more than its deepest such dependency. Cycles count as 0. */
function dependencyLevels(sprints: readonly Sprint[], ids: ReadonlySet<string>, phase: number): Map<string, number> {
  const byId = new Map<string, Sprint>(sprints.map((s) => [s.id, s] as const));
  const levels = new Map<string, number>();
  const visiting = new Set<string>();
  const level = (id: string): number => {
    const known = levels.get(id);
    if (known !== undefined) return known;
    if (visiting.has(id)) return 0;
    visiting.add(id);
    const sprint = byId.get(id);
    let n = 0;
    if (sprint) {
      for (const dep of samePhaseDeps(sprint, phase)) if (ids.has(dep)) n = Math.max(n, level(dep) + 1);
    }
    visiting.delete(id);
    levels.set(id, n);
    return n;
  };
  for (const s of sprints) level(s.id);
  return levels;
}

/** "depends on Phase 1", "depends on wave 1", "depends on Phase 1 and waves 1 and 2", or `null`. */
export function dependsOnNote(
  sprints: readonly Sprint[],
  wave: number,
  waveOf: ReadonlyMap<string, number>,
  phase: number,
): string | null {
  const phases: number[] = [];
  const waves: number[] = [];
  const others: string[] = [];
  const inWave = new Set(sprints.map((s) => s.id));
  for (const sprint of sprints) {
    for (const d of sprint.dependencies) {
      if (d.none) continue;
      for (const p of d.phases) if (p !== phase && !phases.includes(p)) phases.push(p);
      for (const id of d.sprints) {
        if (inWave.has(id)) continue;
        const n = waveOf.get(id);
        if (n !== undefined) {
          if (n < wave && !waves.includes(n)) waves.push(n);
        } else if (!others.includes(id)) {
          others.push(id);
        }
      }
    }
  }
  const parts: string[] = [];
  if (phases.length > 0) parts.push(...phases.sort((a, b) => a - b).map((p) => `Phase ${p}`));
  if (waves.length > 0) {
    waves.sort((a, b) => a - b);
    parts.push(waves.length === 1 ? `wave ${waves[0]}` : `waves ${joinAnd(waves.map(String))}`);
  }
  for (const id of others) parts.push(`sprint ${id}`);
  return parts.length === 0 ? null : `depends on ${joinAnd(parts)}`;
}

/** "a", "a and b", "a, b and c". */
function joinAnd(items: readonly string[]): string {
  if (items.length <= 1) return items.join('');
  return `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;
}

/** Failed attempts that had retries left (the escalating final failure isn't a retry). */
function countRetries(waves: readonly WaveRun[]): number {
  let n = 0;
  for (const w of waves) {
    for (const e of w.events) {
      if (e.result === 'fail' && (e.max <= 0 || e.attempt < e.max)) n++;
    }
  }
  return n;
}

// ---------------------------------------------------------------------------
// Sprint cards
// ---------------------------------------------------------------------------

/** A card for a sprint with nothing logged in its wave. */
function waitingCard(sprint: Sprint): SprintCardView {
  return {
    id: sprint.id,
    title: sprint.title,
    goal: sprint.goal,
    waiting: true,
    state: null,
    stages: [],
    notes: [],
    escalation: null,
  };
}

/** A card for a sprint with events in its wave. `live` when the wave is the running one. */
export function loggedCard(sr: SprintRun, sprint: Sprint | undefined, live: boolean): SprintCardView {
  return {
    id: sr.sprint,
    title: sprint?.title ?? '',
    goal: sprint?.goal ?? null,
    waiting: false,
    state: sr.state,
    stages: pipeline(sr, sprint, live),
    notes: attemptNotes(sr.steps),
    escalation: sr.escalation,
  };
}

/** Whether a sprint runs a browser wave test: a `ui:` route and no `skip-ui: true`. */
export function hasBrowserTest(sprint: Sprint): boolean {
  return sprint.verification.ui.length > 0 && sprint.verification.skipUi !== true;
}

/** The fixed pipeline for one sprint in one wave. See the module comment. */
export function pipeline(sr: SprintRun, sprint: Sprint | undefined, live: boolean): StageView[] {
  const waveTest = sprint
    ? hasBrowserTest(sprint) || sr.steps.some((s) => s.gate === 'wave_test' && s.result === 'fail')
    : sr.steps.some((s) => s.gate === 'wave_test');
  const gates: StageGate[] = waveTest
    ? ['implement', 'verify', 'wave_test', 'doc_sync']
    : ['implement', 'verify', 'doc_sync'];

  const candidate = live && sr.escalation === null ? NEXT_GATE[sr.state] : null;
  const next = candidate !== null && gates.includes(candidate) ? candidate : null;

  return gates.map((gate): StageView => {
    const steps = sr.steps.filter((s) => s.gate === gate);
    const label = GATE_CHIPS[gate];
    if (gate === next) return { gate, label, state: 'running', count: steps.length + 1 };
    const latest = steps[steps.length - 1];
    if (!latest) return { gate, label, state: 'not-started', count: 0 };
    const state: StageState = latest.result === 'fail' ? 'failed' : gate === 'implement' ? 'done' : 'passed';
    return { gate, label, state, count: steps.length };
  });
}

/** One note per failed step, in line order, each with its resolution once a later run of that gate passed. */
export function attemptNotes(steps: readonly GateStep[]): AttemptNote[] {
  const notes: AttemptNote[] = [];
  steps.forEach((step, i) => {
    if (step.result !== 'fail') return;
    let resolution: AttemptResolution | null = null;
    let implement: GateStep | null = null;
    for (let j = i + 1; j < steps.length; j++) {
      const later = steps[j]!;
      if (later.gate === 'implement' && step.gate !== 'implement') implement = later;
      if (later.gate === step.gate && later.result !== 'fail') {
        resolution = {
          implementAttempt: implement?.attempt ?? null,
          gate: later.gate,
          attempt: later.attempt,
          ts: later.ts,
        };
        break;
      }
    }
    notes.push({
      gate: step.gate,
      attempt: step.attempt,
      ts: step.ts,
      summary: step.summary,
      line: step.line,
      resolution,
    });
  });
  return notes;
}

// ---------------------------------------------------------------------------
// Copy (design-system.md "Viewer UI copy")
// ---------------------------------------------------------------------------

/** "Verify attempt 1 failed". */
export function attemptTitle(note: Pick<AttemptNote, 'gate' | 'attempt'>): string {
  return `${GATE_NAMES[note.gate]} attempt ${note.attempt} failed`;
}

/** "Fixed in implement attempt 2; verify passed at 2:44 PM." or "Wave test attempt 2 passed at 3:01 PM." */
export function resolutionText(resolution: AttemptResolution): string {
  const at = formatTime(resolution.ts);
  if (resolution.outcome === 'accepted') return `Accepted by you at ${at}; not fixed.`;
  if (resolution.outcome === 'cleared') {
    return `${GATE_NAMES[resolution.gate]} attempt ${resolution.attempt} no longer failed on this sprint (${at}).`;
  }
  if (resolution.implementAttempt !== null) {
    return `Fixed in implement attempt ${resolution.implementAttempt}; ${GATE_NAMES[resolution.gate].toLowerCase()} passed at ${at}.`;
  }
  return `${GATE_NAMES[resolution.gate]} attempt ${resolution.attempt} passed at ${at}.`;
}

/** "Verify retry limit reached (3/3) on sprint 2.4". */
export function escalationTitle(escalation: Pick<Escalation, 'gate' | 'attempt' | 'max' | 'sprint'>): string {
  return `${GATE_NAMES[escalation.gate]} retry limit reached (${escalation.attempt}/${escalation.max}) on sprint ${escalation.sprint}`;
}

/** The escalation banner's second line. */
export const ESCALATION_TEXT = "Waiting on you in the Claude Code session. The viewer can't act on this.";
