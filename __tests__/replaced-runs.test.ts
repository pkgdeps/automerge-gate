import { describe, expect, it } from 'vitest'
import type { AggregatedCheckRun } from '../src/filter.js'
import {
  dropReplacedRuns,
  findReplacedSuites,
  pendingRunsWithoutUnfinishedJobs,
  type WorkflowRunSummary
} from '../src/replaced-runs.js'

const wr = (
  id: number,
  suite: number,
  path = '.github/workflows/ci.yml',
  event = 'pull_request',
  status = 'completed'
): WorkflowRunSummary => ({
  id,
  name: 'ci',
  path,
  event,
  status,
  check_suite_id: suite,
  html_url: `https://github.com/o/r/actions/runs/${id}`
})

const cr = (
  id: number,
  suite: number,
  name: string,
  conclusion: string | null,
  status = 'completed'
): AggregatedCheckRun => ({
  id,
  name,
  status,
  conclusion,
  details_url: '',
  app: { slug: 'github-actions' },
  suite_id: suite
})

describe('findReplacedSuites', () => {
  it('marks older runs of the same workflow and event', () => {
    const s = findReplacedSuites([wr(1, 10), wr(2, 20), wr(3, 30)])
    expect([...s].sort()).toEqual([
      [10, 30],
      [20, 30]
    ])
  })

  it('keeps runs of different workflows apart', () => {
    const s = findReplacedSuites([
      wr(1, 10, '.github/workflows/a.yml'),
      wr(2, 20, '.github/workflows/b.yml')
    ])
    expect(s.size).toBe(0)
  })

  it('keeps push and pull_request runs of one workflow apart', () => {
    const s = findReplacedSuites([
      wr(1, 10, '.github/workflows/ci.yml', 'pull_request'),
      wr(2, 20, '.github/workflows/ci.yml', 'push')
    ])
    expect(s.size).toBe(0)
  })

  it('uses the run id, not the input order, to pick the newest', () => {
    const s = findReplacedSuites([wr(2, 20), wr(1, 10)])
    expect([...s]).toEqual([[10, 20]])
  })
})

describe('dropReplacedRuns', () => {
  // Observed on pkgdeps/automerge-gate-example#44: the replaced run left
  // a running job and a never-started `needs:` job, both `cancelled`.
  it('drops every cancelled job of a replaced run', () => {
    const runs = [
      cr(1, 10, 'slow', 'cancelled'),
      cr(2, 10, 'after', 'cancelled'),
      cr(3, 20, 'slow', 'success'),
      cr(4, 20, 'after', 'success')
    ]
    const r = dropReplacedRuns(runs, new Map([[10, 20]]))
    expect(r.kept.map((x) => x.id)).toEqual([3, 4])
    expect(r.dropped.map((x) => x.id)).toEqual([1, 2])
  })

  it('keeps a failure from a replaced run', () => {
    const runs = [cr(1, 10, 'lint', 'failure'), cr(2, 20, 'lint', 'skipped')]
    const r = dropReplacedRuns(runs, new Map([[10, 20]]))
    expect(r.kept.map((x) => x.id)).toEqual([1, 2])
  })

  // Reported after v5.0.3: a job that reads a PR label from the event
  // payload failed in the `opened` run and passed in the `labeled` run on
  // the same SHA. Re-running the old run replays the old payload, so the
  // newer run's result has to be the verdict.
  it('drops a failure when the newer run ran the same job', () => {
    const runs = [
      cr(1, 10, 'breaking', 'failure'),
      cr(2, 20, 'breaking', 'success')
    ]
    const r = dropReplacedRuns(runs, new Map([[10, 20]]))
    expect(r.kept.map((x) => x.id)).toEqual([2])
    expect(r.dropped.map((x) => x.id)).toEqual([1])
  })

  it('keeps the newer failure when the newer run also failed', () => {
    const runs = [cr(1, 10, 'lint', 'failure'), cr(2, 20, 'lint', 'failure')]
    const r = dropReplacedRuns(runs, new Map([[10, 20]]))
    expect(r.kept.map((x) => x.id)).toEqual([2])
  })

  it('keeps a failure while the newer run has not finished that job', () => {
    const runs = [
      cr(1, 10, 'lint', 'failure'),
      cr(2, 20, 'lint', null, 'in_progress')
    ]
    const r = dropReplacedRuns(runs, new Map([[10, 20]]))
    expect(r.kept.map((x) => x.id)).toEqual([1, 2])
  })

  it('keeps a failure when only a middle run ran the same job', () => {
    const runs = [
      cr(1, 10, 'lint', 'failure'),
      cr(2, 20, 'lint', 'success'),
      cr(3, 30, 'lint', 'skipped')
    ]
    const r = dropReplacedRuns(
      runs,
      new Map([
        [10, 30],
        [20, 30]
      ])
    )
    expect(r.kept.map((x) => x.id)).toEqual([1, 2, 3])
  })

  it('keeps a cancelled run that no newer run replaced', () => {
    const runs = [cr(1, 10, 'lint', 'cancelled')]
    const r = dropReplacedRuns(runs, new Map())
    expect(r.kept.map((x) => x.id)).toEqual([1])
  })
})

describe('pendingRunsWithoutUnfinishedJobs', () => {
  const ci = '.github/workflows/ci.yml'
  const gate = '.github/workflows/gate.yml'

  // Observed on pkgdeps/automerge-gate-example#45 with v5.0.2: the gate
  // polled while the newer run was queued with no jobs yet, and reported
  // success before that run's jobs appeared.
  it('returns a pending placeholder for an unfinished run with no jobs', () => {
    const p = pendingRunsWithoutUnfinishedJobs(
      [wr(2, 20, ci, 'pull_request', 'queued')],
      [],
      new Map(),
      gate
    )
    expect(p).toEqual([
      {
        id: -2,
        name: 'ci',
        status: 'queued',
        conclusion: null,
        details_url: 'https://github.com/o/r/actions/runs/2',
        app: { slug: 'github-actions' },
        suite_id: 20,
        workflow_path: ci
      }
    ])
  })

  it('returns a placeholder for an unfinished run whose listed jobs are all completed', () => {
    const p = pendingRunsWithoutUnfinishedJobs(
      [wr(2, 20, ci, 'pull_request', 'in_progress')],
      [cr(1, 20, 'test', 'success')],
      new Map(),
      gate
    )
    expect(p.map((r) => [r.id, r.name, r.status])).toEqual([
      [-2, 'ci', 'queued']
    ])
  })

  it('skips a run that has an unfinished job', () => {
    const p = pendingRunsWithoutUnfinishedJobs(
      [wr(2, 20, ci, 'pull_request', 'in_progress')],
      [cr(1, 20, 'test', 'success'), cr(2, 20, 'compare', null, 'in_progress')],
      new Map(),
      gate
    )
    expect(p).toEqual([])
  })

  it('skips a completed run', () => {
    const p = pendingRunsWithoutUnfinishedJobs([wr(2, 20)], [], new Map(), gate)
    expect(p).toEqual([])
  })

  it.each([
    ['no jobs', []],
    ['only completed jobs', [cr(1, 10, 'slow', 'cancelled')]]
  ])('skips a replaced run with %s', (_, checkRuns) => {
    const p = pendingRunsWithoutUnfinishedJobs(
      [wr(1, 10, ci, 'pull_request', 'queued')],
      checkRuns,
      new Map([[10, 20]]),
      gate
    )
    expect(p).toEqual([])
  })

  it.each([
    ['no jobs', []],
    ['only completed jobs', [cr(1, 30, 'setup', 'success')]]
  ])("skips the gate's own workflow with %s", (_, checkRuns) => {
    const p = pendingRunsWithoutUnfinishedJobs(
      [wr(3, 30, gate, 'pull_request', 'queued')],
      checkRuns,
      new Map(),
      gate
    )
    expect(p).toEqual([])
  })
})
