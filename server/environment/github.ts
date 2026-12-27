/** GitHub releases as an update source for script programs. Only assets with a published SHA-256 digest are used. */
export type GithubResource = {
  /** `owner/name` of a public repository. */
  repository: string
  /** Picks the release asset to install; `names` lists every usable asset of the release. May throw to explain why none fits. */
  asset(name: string, names: readonly string[]): boolean
}

export type GithubAsset = { name: string; url: string; size: number; sha256: string }
export type GithubRelease = { version: string; prerelease: boolean; note?: string; assets: GithubAsset[] }

export const githubDownloadHosts: ReadonlySet<string> = new Set([
  'github.com', 'objects.githubusercontent.com', 'release-assets.githubusercontent.com', 'github-releases.githubusercontent.com',
])

const maximumAsset = 4 * 1024 ** 3

function release(value: unknown, slug: string): GithubRelease | undefined {
  if (!value || typeof value !== 'object') return undefined
  const row = value as Record<string, unknown>
  if (row.draft === true || typeof row.tag_name !== 'string' || !row.tag_name.trim()) return undefined
  const tag = row.tag_name.trim()
  const assets: GithubAsset[] = []
  for (const item of Array.isArray(row.assets) ? row.assets as Record<string, unknown>[] : []) {
    const name = typeof item?.name === 'string' ? item.name : ''
    const digest = typeof item?.digest === 'string' ? /^sha256:([a-f\d]{64})$/iu.exec(item.digest) : undefined
    const url = `https://github.com/${slug}/releases/download/${encodeURIComponent(tag)}/${encodeURIComponent(name)}`
    if (!name || !digest || item.browser_download_url !== url || !Number.isSafeInteger(item.size) || Number(item.size) < 1 || Number(item.size) > maximumAsset) continue
    assets.push({ name, url, size: Number(item.size), sha256: digest[1].toLowerCase() })
  }
  return { version: tag, prerelease: row.prerelease === true, note: typeof row.body === 'string' ? row.body.slice(0, 4000) : undefined, assets }
}

/** The newest release for the channel: stable uses GitHub's latest release, beta and alpha include prereleases. */
export async function latestGithubRelease(resource: Pick<GithubResource, 'repository'>, channel: 'stable' | 'beta' | 'alpha', signal: AbortSignal, load: typeof fetch = fetch) {
  const slug = resource.repository.trim()
  if (!/^[\w.-]+\/[\w.-]+$/u.test(slug)) throw new Error('GitHub 仓库名无效')
  const response = await load(`https://api.github.com/repos/${slug}/releases${channel === 'stable' ? '/latest' : '?per_page=20'}`, {
    signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]), redirect: 'error',
    headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'AutoMascWebui' },
  })
  if ((response.status === 403 || response.status === 429) && response.headers.get('x-ratelimit-remaining') === '0') {
    const reset = Number(response.headers.get('x-ratelimit-reset'))
    const minutes = Number.isFinite(reset) && reset > 0 ? Math.max(1, Math.ceil((reset * 1000 - Date.now()) / 60_000)) : undefined
    throw new Error(`GitHub 访问次数已达上限（每小时 60 次）${minutes ? `，约 ${minutes} 分钟后恢复` : '，请稍后再试'}。填写 Mirror酱 CDK 可改用 Mirror酱下载`)
  }
  if (!response.ok) throw new Error(`GitHub 发行查询失败（HTTP ${response.status}）`)
  const text = await response.text()
  if (text.length > 4 * 1024 * 1024) throw new Error('GitHub 发行记录过大')
  const body = JSON.parse(text) as unknown
  const found = (Array.isArray(body) ? body : [body]).map(item => release(item, slug)).find(item => item !== undefined)
  if (!found) throw new Error('GitHub 没有可识别的发行版')
  return found
}
