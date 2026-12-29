// pull_request activity types that may bring a new HEAD SHA to the PR.
// The gate re-evaluates the SHA on these. Polls when merge intent is
// already standing (auto-merge enabled or active Approve); otherwise
// skips so the required check stays "Expected" and blocks merge.
const HEAD_SHA_ACTIONS = ['opened', 'synchronize', 'reopened'] as const
type HeadShaAction = (typeof HEAD_SHA_ACTIONS)[number]
export const isHeadShaAction = (a: string): a is HeadShaAction =>
  (HEAD_SHA_ACTIONS as readonly string[]).includes(a)

// `pull_request` activity types for label changes. A check that reads the
// PR's labels can change its result without a new HEAD SHA, so the gate
// re-evaluates the SHA under the same merge-intent condition. The
// workflow's `types` is the opt-in: nothing arrives unless it lists them.
const LABEL_ACTIONS = ['labeled', 'unlabeled'] as const
type LabelAction = (typeof LABEL_ACTIONS)[number]
export const isLabelAction = (a: string): a is LabelAction =>
  (LABEL_ACTIONS as readonly string[]).includes(a)

// `pull_request` activity type sent when a PR joins a GitHub stack.
// `opened` never carries `pull_request.stack`, so this is the first
// event that tells the gate the PR is stacked.
export const STACKED_ACTION = 'stacked'

// Mutually exclusive modes the action can run in for a given event.
//   polling — poll the Checks API and write the aggregated verdict.
//   skip    — do nothing; required check stays "Expected" and blocks merge.
export type ActionMode = 'polling' | 'skip'

/**
 * Lowercase values GitHub uses for `pull_request_review.review.state`
 * in webhook payloads. Source:
 * https://docs.github.com/en/webhooks/webhook-events-and-payloads#pull_request_review
 *
 * `approved` is the only one this action treats as merge intent; the
 * rest fall through to skip. The union is closed against the documented
 * states; callers must coerce unknown strings to `null` (we don't
 * extend it with `string` because that defeats the type-narrowing
 * benefit of literal comparison).
 */
export type ReviewState =
  | 'approved'
  | 'changes_requested'
  | 'commented'
  | 'dismissed'
  | 'pending'

const KNOWN_REVIEW_STATES = [
  'approved',
  'changes_requested',
  'commented',
  'dismissed',
  'pending'
] as const

/**
 * Coerces a raw `payload.review.state` (typed as `string | undefined`
 * by the webhook payload type) to a `ReviewState | null`. Unknown
 * values fall back to `null` — they are treated as "no signal", same
 * as if no review was attached.
 */
export const parseReviewState = (
  raw: string | undefined | null
): ReviewState | null => {
  if (raw === undefined || raw === null) return null
  return (KNOWN_REVIEW_STATES as readonly string[]).includes(raw)
    ? (raw as ReviewState)
    : null
}

export type DetermineModeInput = {
  /**
   * GitHub Actions `eventName` (e.g. `pull_request`,
   * `pull_request_review`). Determines which trigger family the action
   * was invoked from; review-only logic only fires when this is
   * `pull_request_review`.
   */
  eventName: string
  /**
   * Activity type within the event (e.g. `opened`, `synchronize`,
   * `auto_merge_enabled`, `submitted`). Comes from `payload.action`.
   */
  action: string
  /**
   * Review state when `eventName === 'pull_request_review'`,
   * otherwise `null`. Sourced from `payload.review.state` after
   * coercing through `parseReviewState`.
   */
  reviewState: ReviewState | null
  /**
   * `true` when `action` is one of the activity types that brings a
   * new HEAD SHA (`opened` / `synchronize` / `reopened`). Use
   * `isHeadShaAction` to compute it from the action string.
   */
  isHeadShaEvent: boolean
  /**
   * `true` when `action` is `labeled` / `unlabeled`. Use `isLabelAction`
   * to compute it from the action string.
   */
  isLabelEvent: boolean
  /**
   * `true` when the PR's `auto_merge` field is non-null at the time
   * of the event (i.e. a maintainer has already pressed "Enable auto-
   * merge"). Used as a sticky merge-intent signal across pushes.
   */
  isAutoMergeAlreadyEnabled: boolean
  /**
   * `true` when the PR currently has at least one active Approve
   * review, determined by re-querying the PR's reviews on each HEAD
   * SHA or label event. Makes Approve a sticky merge-intent flag (the gate
   * stays polling on subsequent pushes), instead of only firing once
   * on the single `pull_request_review.submitted` event.
   */
  isApproved: boolean
  /**
   * `true` when the `poll-on-stacked-pull-requests` input is on and the
   * PR belongs to a GitHub stack (`pull_request.stack` is set).
   * GitHub does not deliver `pull_request.auto_merge_enabled` for a
   * stack, so the gate cannot wait for that signal and polls on every
   * HEAD SHA or label event and on `stacked` instead.
   */
  isStackPolling: boolean
}

export type DetermineModeResult = {
  mode: ActionMode
  /**
   * Human-readable explanation of why this mode was picked. Logged at
   * INFO so the workflow run page makes the decision auditable without
   * having to re-derive it from the trigger payload.
   */
  reason: string
}

// Polling fires whenever the maintainer signals merge intent. There are
// three signals today:
//
//   1. `pull_request.auto_merge_enabled` — explicit "merge when ready".
//   2. A new HEAD landed (opened / synchronize / reopened) on a PR
//      whose merge intent is still standing — i.e., Auto Merge is
//      enabled, OR the PR already has an active Approve review. The
//      Approve case is what makes the gate stay green across pushes
//      instead of dropping back to pending after each commit.
//      A label change on such a PR re-evaluates the same HEAD.
//   3. `pull_request_review` with `state: approved` — a reviewer
//      Approved, which the action interprets as merge intent. (Teams
//      whose Approve culture is "LGTM, but not necessarily merge now"
//      can drop `pull_request_review` from the workflow's `on:` to
//      opt out — the action input list intentionally has no toggle for
//      this; the workflow YAML is the toggle.)
//
// All three lead to the same `polling` mode; the trigger differs but
// the work is identical.
//
// A PR in a GitHub stack is the exception when the
// `poll-on-stacked-pull-requests` input is on: enabling auto-merge on a
// stack delivers no `auto_merge_enabled` event, so there is no signal
// to wait for. Such a PR polls on every HEAD SHA or label event and on
// `stacked` (the PR joined a stack), like `gate-mode: public` does.
export const determineMode = (
  input: DetermineModeInput
): DetermineModeResult => {
  const {
    eventName,
    action,
    reviewState,
    isHeadShaEvent,
    isLabelEvent,
    isAutoMergeAlreadyEnabled,
    isApproved,
    isStackPolling
  } = input
  if (eventName === 'pull_request_review') {
    if (action !== 'submitted' || reviewState !== 'approved') {
      return {
        mode: 'skip',
        reason: `pull_request_review ignored (action=${action}, state=${reviewState ?? 'null'})`
      }
    }
    // Anyone can submit an Approve on a public PR. Confirm via the API
    // that at least one active Approve comes from a reviewer with write
    // access — otherwise a drive-by Approve from a read-only
    // collaborator (or an external contributor) would flip the gate
    // green and let auto-merge fire.
    if (!isApproved) {
      return {
        mode: 'skip',
        reason:
          'pull_request_review.submitted with state=approved, but no reviewer with write access has an active Approve — treating as drive-by review'
      }
    }
    return {
      mode: 'polling',
      reason:
        'reviewer Approved with write access (interpreted as merge intent — pull_request_review.submitted with state=approved)'
    }
  }
  if (action === 'auto_merge_enabled') {
    return {
      mode: 'polling',
      reason: 'Enable auto-merge clicked (pull_request.auto_merge_enabled)'
    }
  }
  if (
    isStackPolling &&
    (isHeadShaEvent || isLabelEvent || action === STACKED_ACTION)
  ) {
    return {
      mode: 'polling',
      reason: `PR is in a stack and poll-on-stacked-pull-requests is on (action=${action}) — auto-merge on a stack sends no auto_merge_enabled event, so polling without waiting for merge intent`
    }
  }
  if (isHeadShaEvent || isLabelEvent) {
    const what = isLabelEvent ? 'label changed' : 'new HEAD landed'
    if (isAutoMergeAlreadyEnabled) {
      return {
        mode: 'polling',
        reason: `${what} (action=${action}) while auto-merge is already enabled — re-evaluating`
      }
    }
    if (isApproved) {
      return {
        mode: 'polling',
        reason: `${what} (action=${action}) on a PR that already has an active Approve review — re-evaluating`
      }
    }
    return {
      mode: 'skip',
      reason: `${what} (action=${action}); no merge intent (auto-merge off, no active Approve)`
    }
  }
  return {
    mode: 'skip',
    reason: `unsupported activity (eventName=${eventName}, action=${action})`
  }
}
