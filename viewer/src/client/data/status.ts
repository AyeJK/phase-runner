/**
 * Derived answers the views ask of a {@link Project}: a sprint's status (the
 * base the rail's card states build on), which phase to select by default,
 * and phase labels.
 *
 * Pure functions, no DOM, so unit tests run them in Node against fixtures.
 *
 * Sprint status:
 *
 * | Status     | When |
 * |------------|------|
 * | `needs`    | A task is `blocked`, or the sprint's latest wave ended in an escalation |
 * | `manual`   | Not `needs`, the sprint has started, and its `manual` tasks are all that's left: every other eligible task is done, and its run in the phase's latest run (if any) is `done` |
 * | `complete` | Every eligible task is done (cut and deferred left out) |
 * | `running`  | The sprint is in the phase's latest run and its latest wave isn't `done` yet, or a task is `active` (`~`) |
 * | `waiting`  | Anything else |
 *
 * `needs` and `manual` both read "Needs you"; `needs` is pink, `manual`
 * violet. Blocked wins: a sprint with a blocked task and a manual one is
 * `needs`.
 *
 * A sprint has started once a task is done or active (`~`), or the run log
 * has events for it. A `manual` task in a sprint that hasn't started doesn't
 * make it `manual`, so planned sprints with a manual step stay quiet. Nor
 * does one in a sprint still being built: while a gate is running or a task
 * is left for the agents, the sprint reads as running (or waiting), and only
 * turns `manual` once the manual tasks are the last thing left.
 *
 * The viewer doesn't guess whether a run was stopped: a sprint whose latest
 * gate failed stays `running` until something newer is logged, as the model's
 * `failed` state does (see `SprintRunState`).
 */
import type { Phase, PhaseRuns, Progress, Project, Sprint, SprintRun, SuiteRun } from '../../core/model.js';

/** A sprint's status. See the module comment. */
export type SprintStatus = 'running' | 'complete' | 'needs' | 'manual' | 'waiting';

/** The run-log data for a phase, or `null` when it has no run log. */
export function phaseRuns(project: Project, phase: number): PhaseRuns | null {
  return project.runs.find((r) => r.phase === phase) ?? null;
}

/**
 * Where the phase-end full test suite stands in the phase's latest run:
 * `running` (its start lines are logged, no result yet), `failed` (retries
 * left, or the run stopped: the viewer doesn't guess which), `retrying` (it
 * failed and a sprint is being re-implemented), `escalated` (it failed at its
 * retry limit), `warned` (it fails and no sprint is to blame: waiting on you),
 * `accepted` (you accepted the failure), `passed`.
 */
export type SuiteState = 'running' | 'failed' | 'retrying' | 'escalated' | 'warned' | 'accepted' | 'passed';

/**
 * The phase-end full test suite of the phase's latest run, or `null` when
 * that run hasn't reached it (or the log predates the suite gate).
 */
export function currentSuite(runs: PhaseRuns | null): SuiteRun | null {
  if (!runs) return null;
  const latestRun = runs.waves.reduce((max, w) => Math.max(max, w.run), 0);
  const suites = runs.suites ?? [];
  const suite = suites[suites.length - 1];
  return suite && suite.run >= latestRun ? suite : null;
}

/** See {@link SuiteState}. */
export function suiteState(suite: SuiteRun): SuiteState {
  if (suite.latest.result === 'running') return 'running';
  if (suite.latest.result === 'pass') return 'passed';
  if (suite.accepted) return 'accepted';
  if (suite.escalated) return 'escalated';
  if (suite.retrying.length > 0) return 'retrying';
  return suite.latest.result === 'warn' ? 'warned' : 'failed';
}

/** Nothing about the suite is left to do: it passed, or you accepted its failure. */
export function isSuiteSettled(state: SuiteState): boolean {
  return state === 'passed' || state === 'accepted';
}

/** Whether a suite state means the run isn't over: running, failed with retries left, or retrying. */
export function isSuiteActive(state: SuiteState): boolean {
  return state === 'running' || state === 'failed' || state === 'retrying';
}

/** The latest run's suite is running, failed with retries left, or retrying: the run isn't over. */
export function suiteActive(runs: PhaseRuns | null): boolean {
  const suite = currentSuite(runs);
  return suite !== null && isSuiteActive(suiteState(suite));
}

/**
 * The sprint's latest {@link SprintRun} when it belongs to the phase's latest
 * run (a newer run that hasn't reached the sprint yet makes older waves
 * history, not status); otherwise `null`.
 */
export function currentSprintRun(runs: PhaseRuns | null, sprintId: string): SprintRun | null {
  if (!runs) return null;
  const history = runs.sprintHistory[sprintId] ?? [];
  const latest = history[history.length - 1];
  if (!latest) return null;
  const latestRun = runs.waves.reduce((max, w) => Math.max(max, w.run), 0);
  return latest.run === latestRun ? latest : null;
}

/** Whether the run log has any events for the sprint, in any run. */
export function sprintRan(runs: PhaseRuns | null, sprintId: string): boolean {
  return (runs?.sprintHistory[sprintId]?.length ?? 0) > 0;
}

/** A task done or active, or run events for the sprint. See the module comment. */
export function sprintStarted(progress: Progress | undefined, ran: boolean): boolean {
  return ran || (progress?.done ?? 0) > 0 || (progress?.byStatus.active ?? 0) > 0;
}

/**
 * Whether the sprint's manual tasks are all that's left: it has one, every
 * other eligible task is done, and no gate is running for it (its run in the
 * phase's latest run, if any, is `done`). See the module comment.
 */
export function onlyManualLeft(progress: Progress | undefined, run: SprintRun | null): boolean {
  const manual = progress?.byStatus.manual ?? 0;
  if (!progress || manual === 0) return false;
  if (run && run.state !== 'done') return false;
  return progress.done + manual === progress.eligible;
}

/**
 * See the module comment.
 *
 * @param ran Whether the run log has events for the sprint (see {@link sprintRan});
 *   defaults to whether it has a run in the phase's latest run.
 */
export function sprintStatus(
  sprint: Sprint,
  progress: Progress | undefined,
  run: SprintRun | null,
  ran: boolean = run !== null,
): SprintStatus {
  if ((progress?.byStatus.blocked ?? 0) > 0 || run?.escalation) return 'needs';
  if (onlyManualLeft(progress, run) && sprintStarted(progress, ran)) return 'manual';
  if (progress && progress.eligible > 0 && progress.done === progress.eligible) return 'complete';
  if (run && run.state !== 'done') return 'running';
  if ((progress?.byStatus.active ?? 0) > 0) return 'running';
  return 'waiting';
}

/** To-do and manual tasks in sprints that haven't started. See {@link notStartedTasks}. */
export interface NotStarted {
  todo: number;
  manual: number;
}

/**
 * To-do and manual tasks in the phase's sprints that haven't started (see
 * {@link sprintStarted}). A phase bar keeps a planned manual task among them
 * quiet (grey "not started", not violet) until its sprint starts.
 */
export function notStartedTasks(project: Project, phase: Phase): NotStarted {
  const runs = phaseRuns(project, phase.number);
  const n: NotStarted = { todo: 0, manual: 0 };
  for (const sprint of phase.sprints) {
    const progress = project.progress.bySprint[sprint.id];
    if (sprintStarted(progress, sprintRan(runs, sprint.id))) continue;
    n.todo += progress?.byStatus.todo ?? 0;
    n.manual += progress?.byStatus.manual ?? 0;
  }
  return n;
}

/** {@link sprintStatus} looked up from the project. */
export function projectSprintStatus(project: Project, sprint: Sprint): SprintStatus {
  const runs = phaseRuns(project, sprint.phase);
  return sprintStatus(
    sprint,
    project.progress.bySprint[sprint.id],
    currentSprintRun(runs, sprint.id),
    sprintRan(runs, sprint.id),
  );
}

/** The newest event time in one run log (ms since the epoch), or `null` when it has none. */
export function lastEventAt(runs: PhaseRuns): number | null {
  let latest: number | null = null;
  for (const event of runs.events) {
    const t = Date.parse(event.ts);
    if (!Number.isNaN(t) && (latest === null || t > latest)) latest = t;
  }
  return latest;
}

/**
 * The phase the list view selects when none is named (after a running
 * phase, `list/derive.ts`): the phase with the most recent run activity,
 * else the first phase with work left, else the first phase. `null` when
 * there are no phases.
 */
export function defaultPhase(project: Project): number | null {
  const numbers = new Set(project.phases.map((p) => p.number));
  let best: { phase: number; at: number } | null = null;
  for (const runs of project.runs) {
    if (!numbers.has(runs.phase)) continue;
    const at = lastEventAt(runs);
    if (at !== null && (best === null || at > best.at)) best = { phase: runs.phase, at };
  }
  if (best) return best.phase;

  const open = project.phases.find((p) => {
    const progress = project.progress.byPhase[String(p.number)];
    return progress !== undefined && progress.done < progress.eligible;
  });
  return (open ?? project.phases[0])?.number ?? null;
}

/** "Phase 2: Trip Journal", as column names, headings and the page title write it. */
export function phaseLabel(phase: Pick<Phase, 'number' | 'title'>): string {
  return phase.title === '' ? `Phase ${phase.number}` : `Phase ${phase.number}: ${phase.title}`;
}

/** The phase number a sprint id belongs to ("2.4" → 2), or `null` when the id has no number before the dot. */
export function phaseOfSprintId(id: string): number | null {
  const match = /^(\d+)\./.exec(id);
  return match ? Number(match[1]) : null;
}
