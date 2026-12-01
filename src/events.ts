// Events the gate handles. All of them carry a `pull_request` object in
// the payload with the head SHA the gate evaluates. `pull_request_target`
// runs the workflow definition from the base branch, so a pull request
// cannot change the gate step or the token it is given.
const SUPPORTED_EVENTS = [
  'pull_request',
  'pull_request_target',
  'pull_request_review'
] as const

export const isSupportedEvent = (eventName: string): boolean =>
  (SUPPORTED_EVENTS as readonly string[]).includes(eventName)

export const unsupportedEventMessage = (eventName: string): string =>
  `automerge-gate only handles pull_request / pull_request_target / pull_request_review events; got "${eventName}". Remove this event from the workflow's \`on:\` triggers.`

// `pull_request_target` gives a pull request from a fork a token that can
// write, while the fork's own `pull_request` workflows may wait for
// approval and report no check_runs. The gate would then pass a pull
// request whose CI never ran, so it refuses fork pull requests there.
// A deleted head repository (`head.repo: null`) is treated as a fork.
export const isForkPullRequestTarget = (
  eventName: string,
  headRepository: string | undefined,
  repository: string
): boolean =>
  eventName === 'pull_request_target' && headRepository !== repository

export const forkPullRequestTargetMessage = (
  headRepository: string | undefined
): string =>
  `automerge-gate does not evaluate a pull request from another repository (${headRepository ?? 'deleted repository'}) under pull_request_target, because its CI may not have run. Use pull_request for repositories that accept fork pull requests.`
