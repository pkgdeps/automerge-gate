import { describe, expect, it } from 'vitest'
import {
  forkPullRequestTargetMessage,
  isForkPullRequestTarget,
  isSupportedEvent,
  unsupportedEventMessage
} from '../src/events.js'

describe('isSupportedEvent', () => {
  it('accepts pull_request, pull_request_target, and pull_request_review', () => {
    expect(isSupportedEvent('pull_request')).toBe(true)
    expect(isSupportedEvent('pull_request_target')).toBe(true)
    expect(isSupportedEvent('pull_request_review')).toBe(true)
  })

  it('rejects other events', () => {
    expect(isSupportedEvent('push')).toBe(false)
    expect(isSupportedEvent('merge_group')).toBe(false)
    expect(isSupportedEvent('')).toBe(false)
  })
})

describe('unsupportedEventMessage', () => {
  it('names the event that started the workflow', () => {
    expect(unsupportedEventMessage('push')).toContain('got "push"')
  })
})

describe('isForkPullRequestTarget', () => {
  it('is true for pull_request_target from another repository', () => {
    expect(
      isForkPullRequestTarget(
        'pull_request_target',
        'someone/repo',
        'owner/repo'
      )
    ).toBe(true)
  })

  it('is true for pull_request_target whose head repository was deleted', () => {
    expect(
      isForkPullRequestTarget('pull_request_target', undefined, 'owner/repo')
    ).toBe(true)
  })

  it('is false for pull_request_target from the same repository', () => {
    expect(
      isForkPullRequestTarget('pull_request_target', 'owner/repo', 'owner/repo')
    ).toBe(false)
  })

  it('is false for pull_request from another repository', () => {
    expect(
      isForkPullRequestTarget('pull_request', 'someone/repo', 'owner/repo')
    ).toBe(false)
  })
})

describe('forkPullRequestTargetMessage', () => {
  it('names the head repository', () => {
    expect(forkPullRequestTargetMessage('someone/repo')).toContain(
      'someone/repo'
    )
  })
})
