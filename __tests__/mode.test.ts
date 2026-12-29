import { describe, it, expect } from 'vitest'
import {
  determineMode,
  isHeadShaAction,
  isLabelAction,
  type DetermineModeInput
} from '../src/mode.js'

const input = (
  override: Partial<DetermineModeInput> = {}
): DetermineModeInput => ({
  eventName: 'pull_request',
  action: 'opened',
  reviewState: null,
  isHeadShaEvent: false,
  isLabelEvent: false,
  isAutoMergeAlreadyEnabled: false,
  isApproved: false,
  isStackPolling: false,
  ...override
})

describe('isHeadShaAction', () => {
  it.each(['opened', 'synchronize', 'reopened'])(
    'recognises "%s" as a HEAD-SHA-changing action',
    (action) => {
      expect(isHeadShaAction(action)).toBe(true)
    }
  )

  it.each(['closed', 'auto_merge_enabled', 'submitted', ''])(
    'rejects "%s"',
    (action) => {
      expect(isHeadShaAction(action)).toBe(false)
    }
  )
})

describe('isLabelAction', () => {
  it.each(['labeled', 'unlabeled'])('recognises "%s"', (action) => {
    expect(isLabelAction(action)).toBe(true)
  })

  it.each(['opened', 'auto_merge_enabled', 'stacked', ''])(
    'rejects "%s"',
    (action) => {
      expect(isLabelAction(action)).toBe(false)
    }
  )
})

describe('determineMode', () => {
  describe('pull_request event', () => {
    it('auto_merge_enabled → polling with the right reason', () => {
      const result = determineMode(
        input({ action: 'auto_merge_enabled', isAutoMergeAlreadyEnabled: true })
      )
      expect(result.mode).toBe('polling')
      expect(result.reason).toMatch(/Enable auto-merge/)
    })

    it('synchronize with auto-merge already enabled → polling', () => {
      const result = determineMode(
        input({
          action: 'synchronize',
          isHeadShaEvent: true,
          isAutoMergeAlreadyEnabled: true
        })
      )
      expect(result.mode).toBe('polling')
      expect(result.reason).toMatch(/auto-merge is already enabled/)
    })

    it('synchronize on an already-Approved PR → polling (sticky Approve)', () => {
      const result = determineMode(
        input({
          action: 'synchronize',
          isHeadShaEvent: true,
          isApproved: true
        })
      )
      expect(result.mode).toBe('polling')
      expect(result.reason).toMatch(/active Approve review/)
    })

    it('synchronize without auto-merge or approval → skip', () => {
      const result = determineMode(
        input({ action: 'synchronize', isHeadShaEvent: true })
      )
      expect(result.mode).toBe('skip')
      expect(result.reason).toMatch(/no merge intent/)
    })

    it('opened without auto-merge or approval → skip', () => {
      const result = determineMode(
        input({ action: 'opened', isHeadShaEvent: true })
      )
      expect(result.mode).toBe('skip')
    })

    it('unsupported activity → skip', () => {
      const result = determineMode(input({ action: 'closed' }))
      expect(result.mode).toBe('skip')
      expect(result.reason).toMatch(/unsupported activity/)
    })
  })

  describe.each(['labeled', 'unlabeled'])('%s', (action) => {
    it('auto-merge already enabled → polling', () => {
      const result = determineMode(
        input({ action, isLabelEvent: true, isAutoMergeAlreadyEnabled: true })
      )
      expect(result.mode).toBe('polling')
      expect(result.reason).toMatch(/label changed.*auto-merge is already/)
    })

    it('active Approve → polling', () => {
      const result = determineMode(
        input({ action, isLabelEvent: true, isApproved: true })
      )
      expect(result.mode).toBe('polling')
      expect(result.reason).toMatch(/label changed.*active Approve review/)
    })

    it('no merge intent → skip', () => {
      const result = determineMode(input({ action, isLabelEvent: true }))
      expect(result.mode).toBe('skip')
      expect(result.reason).toMatch(/label changed.*no merge intent/)
    })

    it('PR in a stack with the option on → polling', () => {
      const result = determineMode(
        input({ action, isLabelEvent: true, isStackPolling: true })
      )
      expect(result.mode).toBe('polling')
      expect(result.reason).toMatch(/PR is in a stack/)
    })
  })

  describe('stacked pull request (poll-on-stacked-pull-requests on)', () => {
    it.each(['opened', 'synchronize', 'reopened'])(
      '%s without auto-merge or approval → polling',
      (action) => {
        const result = determineMode(
          input({ action, isHeadShaEvent: true, isStackPolling: true })
        )
        expect(result.mode).toBe('polling')
        expect(result.reason).toMatch(/PR is in a stack/)
      }
    )

    it('stacked (PR joined a stack) → polling', () => {
      const result = determineMode(
        input({ action: 'stacked', isStackPolling: true })
      )
      expect(result.mode).toBe('polling')
      expect(result.reason).toMatch(/PR is in a stack/)
    })

    it('stacked while the option is off → skip', () => {
      const result = determineMode(input({ action: 'stacked' }))
      expect(result.mode).toBe('skip')
      expect(result.reason).toMatch(/unsupported activity/)
    })

    it('an activity that is not a HEAD SHA, label, or stacked event → skip', () => {
      const result = determineMode(
        input({ action: 'edited', isStackPolling: true })
      )
      expect(result.mode).toBe('skip')
    })

    it('a non-approve review still skips', () => {
      const result = determineMode(
        input({
          eventName: 'pull_request_review',
          action: 'submitted',
          reviewState: 'commented',
          isStackPolling: true
        })
      )
      expect(result.mode).toBe('skip')
    })
  })

  describe('pull_request_review event', () => {
    it('submitted + approved + isApproved=true → polling', () => {
      const result = determineMode(
        input({
          eventName: 'pull_request_review',
          action: 'submitted',
          reviewState: 'approved',
          isApproved: true
        })
      )
      expect(result.mode).toBe('polling')
      expect(result.reason).toMatch(/reviewer Approved with write access/)
    })

    it('submitted + approved + isApproved=false → skip (drive-by Approve)', () => {
      // Anyone can submit an Approve on a public PR; if hasActiveApproval
      // says no write-permission reviewer's Approve is active, treat the
      // event as a drive-by and don't fire polling.
      const result = determineMode(
        input({
          eventName: 'pull_request_review',
          action: 'submitted',
          reviewState: 'approved',
          isApproved: false
        })
      )
      expect(result.mode).toBe('skip')
      expect(result.reason).toMatch(/drive-by review/)
    })

    it('submitted + changes_requested → skip', () => {
      const result = determineMode(
        input({
          eventName: 'pull_request_review',
          action: 'submitted',
          reviewState: 'changes_requested',
          isApproved: false
        })
      )
      expect(result.mode).toBe('skip')
    })

    it('submitted + commented → skip', () => {
      const result = determineMode(
        input({
          eventName: 'pull_request_review',
          action: 'submitted',
          reviewState: 'commented',
          isApproved: false
        })
      )
      expect(result.mode).toBe('skip')
    })

    it('non-submitted action (e.g. dismissed) → skip', () => {
      const result = determineMode(
        input({
          eventName: 'pull_request_review',
          action: 'dismissed',
          reviewState: 'approved',
          isApproved: true
        })
      )
      expect(result.mode).toBe('skip')
    })
  })

  it('unsupported eventName → skip', () => {
    const result = determineMode(
      input({ eventName: 'issue_comment', action: 'created' })
    )
    expect(result.mode).toBe('skip')
  })
})
