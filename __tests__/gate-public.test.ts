import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { http, HttpResponse } from 'msw'
import * as core from '@actions/core'
import { server } from './_msw/server.js'
import { buildDeps, buildInputs } from './_msw/fixtures.js'
import { runPublic } from '../src/gate-public.js'

const BASE = 'https://api.github.com'

// `runPublic` calls `core.summary.write()` which appends to
// $GITHUB_STEP_SUMMARY. We don't care about the actual file output here;
// stubbing the chained API to no-op keeps the tests hermetic.
const stubCoreSummary = (): void => {
  vi.spyOn(core.summary, 'write').mockResolvedValue(core.summary)
}

describe('runPublic', () => {
  beforeEach(() => {
    stubCoreSummary()
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('any event → polling runs (check-runs endpoint hit), no POST/PATCH to check-runs', async () => {
    const checkRunsCalls: string[] = []
    const postBodies: Array<Record<string, unknown>> = []
    const patchIds: number[] = []
    server.use(
      http.get(
        `${BASE}/repos/:owner/:repo/commits/:sha/check-runs`,
        ({ params }) => {
          checkRunsCalls.push(params.sha as string)
          return HttpResponse.json({ total_count: 0, check_runs: [] })
        }
      ),
      http.post(
        `${BASE}/repos/:owner/:repo/check-runs`,
        async ({ request }) => {
          const body = (await request.json()) as Record<string, unknown>
          postBodies.push(body)
          return HttpResponse.json({
            ...body,
            id: 1,
            check_suite: { id: 1 },
            html_url: 'https://example.com'
          })
        }
      ),
      http.patch(`${BASE}/repos/:owner/:repo/check-runs/:id`, ({ params }) => {
        patchIds.push(Number(params.id))
        return HttpResponse.json({ id: Number(params.id) })
      })
    )

    const deps = buildDeps({
      eventName: 'pull_request',
      action: 'opened',
      pr: { number: 1, head: { sha: 'sha-head' }, auto_merge: null }
    })

    await runPublic(deps, buildInputs({ gateMode: 'public' }))

    // Polling reached the check-runs endpoint at least once.
    expect(checkRunsCalls.length).toBeGreaterThanOrEqual(1)
    expect(checkRunsCalls[0]).toBe('sha-head')
    // runPublic never writes its own check_run.
    expect(postBodies).toHaveLength(0)
    expect(patchIds).toHaveLength(0)
  })

  it('empty check list → polling exits success (no setFailed)', async () => {
    const setFailedSpy = vi
      .spyOn(core, 'setFailed')
      .mockImplementation(() => {})

    const deps = buildDeps()
    await runPublic(deps, buildInputs({ gateMode: 'public' }))

    expect(setFailedSpy).not.toHaveBeenCalled()
  })

  it('workflow rule in ignore-checks filters the matching workflow before aggregation', async () => {
    // Mirror of the gate-private wiring test: two check_runs share the
    // name "lint" from different workflow files; the failing one lives
    // in ci-go.yaml and a `workflow` rule filters it out, so the public
    // gate would normally call setFailed for the failing run but here
    // ends cleanly. Catches regressions in runPublic's pre-resolve →
    // applyFilters wiring that the unit tests cannot.
    const setFailedSpy = vi
      .spyOn(core, 'setFailed')
      .mockImplementation(() => {})
    const workflowLookups: number[] = []
    server.use(
      http.get(`${BASE}/repos/:owner/:repo/commits/:sha/check-runs`, () =>
        HttpResponse.json({
          total_count: 2,
          check_runs: [
            {
              id: 1,
              name: 'lint',
              app: { slug: 'github-actions' },
              check_suite: { id: 100 },
              status: 'completed',
              conclusion: 'failure',
              details_url: 'https://github.com/o/r/actions/runs/1001/job/2001'
            },
            {
              id: 2,
              name: 'lint',
              app: { slug: 'github-actions' },
              check_suite: { id: 100 },
              status: 'completed',
              conclusion: 'success',
              details_url: 'https://github.com/o/r/actions/runs/1002/job/2002'
            }
          ]
        })
      ),
      http.get(`${BASE}/repos/:owner/:repo/actions/runs/:id`, ({ params }) => {
        const id = Number.parseInt(params.id as string, 10)
        workflowLookups.push(id)
        const path =
          id === 1001
            ? '.github/workflows/ci-go.yaml'
            : '.github/workflows/ci-python.yaml'
        return HttpResponse.json({ path })
      })
    )

    const deps = buildDeps()
    await runPublic(
      deps,
      buildInputs({
        gateMode: 'public',
        ignoreChecks: [{ workflow: 'ci-go.yaml', name: 'lint' }]
      })
    )

    // Both check_runs were resolved through the actions API.
    expect(workflowLookups.sort()).toEqual([1001, 1002])
    // Failure was filtered out by the workflow rule → no setFailed.
    expect(setFailedSpy).not.toHaveBeenCalled()
  })

  it('failing aggregate → core.setFailed is called', async () => {
    const setFailedSpy = vi
      .spyOn(core, 'setFailed')
      .mockImplementation(() => {})
    server.use(
      http.get(`${BASE}/repos/:owner/:repo/commits/:sha/check-runs`, () =>
        HttpResponse.json({
          total_count: 1,
          check_runs: [
            {
              id: 71,
              name: 'lint',
              app: { slug: 'github-actions' },
              check_suite: { id: 7 },
              status: 'completed',
              conclusion: 'failure',
              details_url: ''
            }
          ]
        })
      )
    )

    core.summary.emptyBuffer()
    const deps = buildDeps()
    await runPublic(deps, buildInputs({ gateMode: 'public' }))

    expect(setFailedSpy).toHaveBeenCalledTimes(1)
    expect(String(setFailedSpy.mock.calls[0][0])).toContain('failure')
    // A blank line must separate the HTML table from the Markdown heading,
    // otherwise GitHub renders "### Check results" as literal text.
    expect(core.summary.stringify()).toContain('</table>\n\n### Check results')
  })
  it('waits for a later job that is not listed when the earlier one completes', async () => {
    const setFailedSpy = vi
      .spyOn(core, 'setFailed')
      .mockImplementation(() => {})
    const outputs: Record<string, string> = {}
    vi.spyOn(core, 'setOutput').mockImplementation((k, v) => {
      outputs[k] = String(v)
    })
    // `compare` has `needs: test`. Poll 1: `test` passed and `compare` is
    // not listed yet. Poll 2: `compare` has failed and the run is over.
    let polls = 0
    let runListRequests = 0
    server.use(
      http.get(`${BASE}/repos/:owner/:repo/commits/:sha/check-runs`, () => {
        polls++
        const run = (id: number, name: string, conclusion: string) => ({
          id,
          name,
          app: { slug: 'github-actions' },
          check_suite: { id: 10 },
          status: 'completed',
          conclusion,
          details_url: ''
        })
        const runs = [run(1, 'test', 'success')]
        if (polls > 1) runs.push(run(2, 'compare', 'failure'))
        return HttpResponse.json({ total_count: runs.length, check_runs: runs })
      }),
      http.get(`${BASE}/repos/:owner/:repo/actions/runs`, () => {
        runListRequests++
        return HttpResponse.json({
          total_count: 1,
          workflow_runs: [
            {
              id: 101,
              name: 'ci',
              path: '.github/workflows/ci.yml',
              event: 'pull_request',
              status: polls > 1 ? 'completed' : 'in_progress',
              check_suite_id: 10,
              html_url: 'https://github.com/o/r/actions/runs/101'
            }
          ]
        })
      })
    )

    await runPublic(buildDeps(), buildInputs({ gateMode: 'public' }))

    expect(polls).toBe(2)
    // One request before polling (permission check) and one per poll.
    expect(runListRequests).toBe(3)
    expect(setFailedSpy).toHaveBeenCalledTimes(1)
    expect(outputs['state']).toBe('failure')
    expect(outputs['evaluated-checks']).toBe('2')
  })

  describe('cancelled runs replaced by a newer run of the same workflow', () => {
    // Mirrors pkgdeps/automerge-gate-example#44: two pull_request events
    // on one SHA, cancel-in-progress cancelled the first run (suite 10).
    const useReplacedRun = (workflowRuns: () => Response) => {
      server.use(
        http.get(`${BASE}/repos/:owner/:repo/commits/:sha/check-runs`, () => {
          const run = (
            id: number,
            name: string,
            suiteId: number,
            conclusion: string
          ) => ({
            id,
            name,
            app: { slug: 'github-actions' },
            check_suite: { id: suiteId },
            status: 'completed',
            conclusion,
            details_url: ''
          })
          return HttpResponse.json({
            total_count: 4,
            check_runs: [
              run(1, 'slow', 10, 'cancelled'),
              run(2, 'after', 10, 'cancelled'),
              run(3, 'slow', 20, 'success'),
              run(4, 'after', 20, 'success')
            ]
          })
        }),
        http.get(`${BASE}/repos/:owner/:repo/actions/runs`, workflowRuns)
      )
    }

    it('ignores the cancelled jobs → success', async () => {
      const setFailedSpy = vi
        .spyOn(core, 'setFailed')
        .mockImplementation(() => {})
      const outputs: Record<string, string> = {}
      vi.spyOn(core, 'setOutput').mockImplementation((k, v) => {
        outputs[k] = String(v)
      })
      useReplacedRun(() =>
        HttpResponse.json({
          total_count: 2,
          workflow_runs: [
            {
              id: 101,
              path: '.github/workflows/probe.yml',
              event: 'pull_request',
              status: 'completed',
              check_suite_id: 10
            },
            {
              id: 102,
              path: '.github/workflows/probe.yml',
              event: 'pull_request',
              status: 'completed',
              check_suite_id: 20
            }
          ]
        })
      )

      await runPublic(buildDeps(), buildInputs({ gateMode: 'public' }))

      expect(setFailedSpy).not.toHaveBeenCalled()
      expect(outputs['state']).toBe('success')
      expect(outputs['evaluated-checks']).toBe('2')
    })

    it('waits for a newer run whose jobs have not appeared yet', async () => {
      const setFailedSpy = vi
        .spyOn(core, 'setFailed')
        .mockImplementation(() => {})
      const outputs: Record<string, string> = {}
      vi.spyOn(core, 'setOutput').mockImplementation((k, v) => {
        outputs[k] = String(v)
      })
      // Poll 1: the newer run (suite 20) is queued and has no jobs yet.
      // Poll 2: its jobs exist and one of them failed.
      let polls = 0
      server.use(
        http.get(`${BASE}/repos/:owner/:repo/commits/:sha/check-runs`, () => {
          polls++
          const run = (id: number, suiteId: number, conclusion: string) => ({
            id,
            name: 'slow',
            app: { slug: 'github-actions' },
            check_suite: { id: suiteId },
            status: 'completed',
            conclusion,
            details_url: ''
          })
          const runs = [run(1, 10, 'cancelled')]
          if (polls > 1) {
            runs.push(run(2, 20, 'failure'))
          }
          return HttpResponse.json({
            total_count: runs.length,
            check_runs: runs
          })
        }),
        http.get(`${BASE}/repos/:owner/:repo/actions/runs`, () =>
          HttpResponse.json({
            total_count: 2,
            workflow_runs: [
              {
                id: 101,
                name: 'probe',
                path: '.github/workflows/probe.yml',
                event: 'pull_request',
                status: 'completed',
                check_suite_id: 10,
                html_url: 'https://github.com/o/r/actions/runs/101'
              },
              {
                id: 102,
                name: 'probe',
                path: '.github/workflows/probe.yml',
                event: 'pull_request',
                status: polls > 1 ? 'completed' : 'queued',
                check_suite_id: 20,
                html_url: 'https://github.com/o/r/actions/runs/102'
              }
            ]
          })
        )
      )

      await runPublic(buildDeps(), buildInputs({ gateMode: 'public' }))

      expect(polls).toBeGreaterThan(1)
      expect(setFailedSpy).toHaveBeenCalledTimes(1)
      expect(outputs['state']).toBe('failure')
    })

    it('a workflow rule in ignore-checks drops a run that has no jobs yet', async () => {
      const setFailedSpy = vi
        .spyOn(core, 'setFailed')
        .mockImplementation(() => {})
      const outputs: Record<string, string> = {}
      vi.spyOn(core, 'setOutput').mockImplementation((k, v) => {
        outputs[k] = String(v)
      })
      // nightly.yml stays queued with no jobs (e.g. no runner is free).
      useReplacedRun(() =>
        HttpResponse.json({
          total_count: 3,
          workflow_runs: [
            {
              id: 101,
              name: 'probe',
              path: '.github/workflows/probe.yml',
              event: 'pull_request',
              status: 'completed',
              check_suite_id: 10,
              html_url: 'https://github.com/o/r/actions/runs/101'
            },
            {
              id: 102,
              name: 'probe',
              path: '.github/workflows/probe.yml',
              event: 'pull_request',
              status: 'completed',
              check_suite_id: 20,
              html_url: 'https://github.com/o/r/actions/runs/102'
            },
            {
              id: 103,
              name: 'nightly',
              path: '.github/workflows/nightly.yml',
              event: 'pull_request',
              status: 'queued',
              check_suite_id: 30,
              html_url: 'https://github.com/o/r/actions/runs/103'
            }
          ]
        })
      )

      await runPublic(
        buildDeps(),
        buildInputs({
          gateMode: 'public',
          ignoreChecks: [{ workflow: 'nightly.yml' }]
        })
      )

      expect(setFailedSpy).not.toHaveBeenCalled()
      expect(outputs['state']).toBe('success')
      expect(outputs['evaluated-checks']).toBe('2')
    })

    it('without actions: read → fails before polling', async () => {
      const setFailedSpy = vi
        .spyOn(core, 'setFailed')
        .mockImplementation(() => {})
      let checkRunsCalls = 0
      useReplacedRun(() =>
        HttpResponse.json(
          { message: 'Resource not accessible by integration' },
          { status: 403 }
        )
      )
      server.use(
        http.get(`${BASE}/repos/:owner/:repo/commits/:sha/check-runs`, () => {
          checkRunsCalls++
          return HttpResponse.json({ total_count: 0, check_runs: [] })
        })
      )

      await runPublic(buildDeps(), buildInputs({ gateMode: 'public' }))

      expect(setFailedSpy).toHaveBeenCalledTimes(1)
      expect(String(setFailedSpy.mock.calls[0][0])).toContain('actions: read')
      expect(checkRunsCalls).toBe(0)
    })

    it('rate limited → fails before polling with a rate limit message', async () => {
      const setFailedSpy = vi
        .spyOn(core, 'setFailed')
        .mockImplementation(() => {})
      let checkRunsCalls = 0
      useReplacedRun(() =>
        HttpResponse.json(
          { message: 'You have exceeded a secondary rate limit.' },
          { status: 403, headers: { 'retry-after': '60' } }
        )
      )
      server.use(
        http.get(`${BASE}/repos/:owner/:repo/commits/:sha/check-runs`, () => {
          checkRunsCalls++
          return HttpResponse.json({ total_count: 0, check_runs: [] })
        })
      )

      await runPublic(buildDeps(), buildInputs({ gateMode: 'public' }))

      expect(setFailedSpy).toHaveBeenCalledTimes(1)
      const message = String(setFailedSpy.mock.calls[0][0])
      expect(message).toContain('rate limit')
      expect(message).not.toContain('actions: read')
      expect(checkRunsCalls).toBe(0)
    })
  })
})
