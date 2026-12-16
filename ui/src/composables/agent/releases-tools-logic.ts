export interface StagingPullRequest {
  number: number
  title: string
  url: string
  sha?: string
  reason?: string
}

// a commit of the default branch since its latest release tag, with its pull request when squash-merged
export interface StagingCommit {
  sha: string
  title: string
  number?: number
  url?: string
}

export interface ServiceInfo {
  name: string
  // a service the page lists without a deployment setting: hidden when its info route is missing
  optional?: boolean
  loaded?: boolean
  error?: string
  commit?: string
  date?: string
  version?: string
  // a staging build (the default branch plus the pull requests labeled "staging") also carries these
  baseCommit?: string
  pullRequests?: StagingPullRequest[]
  excludedPullRequests?: StagingPullRequest[]
  // what the default branch merged since its latest release tag: staging's lead over a production on that release
  releaseTag?: string
  mergedSinceRelease?: StagingCommit[]
}

/**
 * An optional service whose info route answers 404 is not deployed: the page leaves it out.
 * Any other failure is shown.
 */
export function isAbsentService (service: Pick<ServiceInfo, 'name' | 'optional'>, err: unknown): boolean {
  const status = (err as { statusCode?: number, status?: number } | undefined)?.statusCode ?? (err as { status?: number } | undefined)?.status
  return !!service.optional && status === 404
}

/**
 * Validate a GitHub REST API path for the explore_github tool.
 * Only unauthenticated GET access to "/repos/..." is allowed.
 */
export function validateGithubPath (path: string): { ok: true } | { ok: false, message: string } {
  if (typeof path !== 'string' || !path.startsWith('/repos/')) {
    return { ok: false, message: 'path must start with "/repos/" — only the GitHub /repos/... API is allowed' }
  }
  if (path.startsWith('//') || path.includes('://') || path.includes('..')) {
    return { ok: false, message: 'invalid path' }
  }
  return { ok: true }
}

/**
 * Truncate a (possibly large) response body to a character budget.
 */
export function truncateBody (text: string, max = 10_000): { text: string, truncated: boolean } {
  if (text.length <= max) return { text, truncated: false }
  return { text: text.slice(0, max), truncated: true }
}

/**
 * Serialize the /admin/info services list into a markdown summary for the agent.
 * Each service `name` doubles as its GitHub repo slug ("owner/repo").
 */
export function serializeServicesInfo (services: ServiceInfo[]): string {
  if (!services.length) return 'No services configured.'
  const lines = services.map((s) => {
    if (s.error) return `- **${s.name}**: error loading info (${s.error})`
    if (!s.loaded) return `- **${s.name}**: loading…`
    const parts = [`installed version: ${s.version ?? 'unknown'}`]
    if (s.commit) parts.push(`commit: ${s.commit}`)
    if (s.date) parts.push(`date: ${s.date}`)
    if (s.pullRequests) {
      parts.push(`base commit: ${s.baseCommit ?? 'unknown'}`)
      parts.push(s.pullRequests.length
        ? 'staging pull requests: ' + s.pullRequests.map(pr => `#${pr.number} ${pr.title} (${pr.url})`).join('; ')
        : 'default branch only, no pull request')
      if (s.excludedPullRequests?.length) {
        parts.push('left out of staging: ' + s.excludedPullRequests.map(pr => `#${pr.number} ${pr.title} (${pr.reason})`).join('; '))
      }
      if (s.releaseTag && s.mergedSinceRelease) {
        parts.push(s.mergedSinceRelease.length
          ? `merged into the default branch since ${s.releaseTag}: ` + s.mergedSinceRelease.map(c => `${c.number ? '#' + c.number : c.sha.slice(0, 7)} ${c.title}`).join('; ')
          : `nothing merged into the default branch since ${s.releaseTag}`)
      }
    }
    return `- **${s.name}** (GitHub repo: ${s.name}) — ${parts.join(', ')}`
  })
  return ['Data Fair services and their currently installed versions:', '', ...lines].join('\n')
}
