import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { execSync } from 'node:child_process'

export const name = 'update-notifier'
export const inject = ['webServer']

const DSH_PACKAGE = '@deepseek-ai/dsh'
const DEFAULT_CACHE_TTL_MS = 15 * 60 * 1000 // 15 minutes
const REQUEST_TIMEOUT_MS = 5000

export const DIST_TAGS_ENDPOINTS = [
  'https://registry.npmmirror.com/-/package/@deepseek-ai/dsh/dist-tags',
  'https://registry.npmjs.org/-/package/@deepseek-ai/dsh/dist-tags'
]

export const REGISTRY_ENDPOINTS = [
  'https://registry.npmmirror.com/@deepseek-ai%2fdsh/latest',
  'https://registry.npmjs.org/@deepseek-ai%2fdsh/latest'
]

export const GITHUB_RELEASES_ENDPOINTS = [
  'https://api.github.com/repos/deepseek-ai/deepseek-harness/releases'
]

export const DEFAULT_RELEASE_URL = 'https://github.com/deepseek-ai/deepseek-harness/releases'

/**
 * Extract clean semver string from a GitHub release tag name.
 * Handles formats: 'dsh-v0.1.3-alpha.1', 'v0.1.3-alpha.1', '0.1.3-alpha.1'
 * @param {string} tagName
 * @returns {string|null}
 */
export function parseGitHubReleaseTag(tagName) {
  if (!tagName || typeof tagName !== 'string') return null
  const m = tagName.trim().match(/^(?:dsh-)?v?([0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?)$/)
  return m ? m[1] : null
}

/**
 * Generate upgrade commands for a specific tag or package specifier.
 * Supports optional GitHub release tarball URL for zero-git environments.
 * @param {string} [tag='latest']
 * @param {string|null} [tarballUrl=null]
 * @returns {{ npm: string, pnpm: string, yarn: string, tarball?: string }}
 */
export function buildUpgradeCommands(tag = 'latest', tarballUrl = null) {
  const specifier = tag ? `${DSH_PACKAGE}@${tag}` : DSH_PACKAGE
  const cmds = {
    npm: `npm install -g ${specifier}`,
    pnpm: `pnpm add -g ${specifier}`,
    yarn: `yarn global add ${specifier}`
  }
  if (tarballUrl) {
    cmds.tarball = `npm install -g ${tarballUrl}`
  }
  return cmds
}

/**
 * Parse a semver string into structured components.
 * Supports standard semver 2.0: major.minor.patch[-prerelease][+build]
 * @param {string} v
 */
export function parseSemver(v) {
  if (!v || typeof v !== 'string') return null
  const cleaned = v.trim().replace(/^[vV]/, '')
  const match = cleaned.match(/^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+([0-9A-Za-z.-]+))?$/)
  if (!match) return null

  return {
    raw: v,
    major: parseInt(match[1], 10),
    minor: parseInt(match[2], 10),
    patch: parseInt(match[3], 10),
    prerelease: match[4] ? match[4].split('.') : [],
    build: match[5] ? match[5].split('.') : []
  }
}

/**
 * Compare two semver strings according to SemVer 2.0.0 rules.
 * @param {string} v1
 * @param {string} v2
 * @returns {number} 1 if v1 > v2, -1 if v1 < v2, 0 if v1 === v2
 */
export function compareSemver(v1, v2) {
  const s1 = parseSemver(v1)
  const s2 = parseSemver(v2)

  if (!s1 || !s2) {
    if (s1 && !s2) return 1
    if (!s1 && s2) return -1
    return String(v1).localeCompare(String(v2))
  }

  if (s1.major !== s2.major) return s1.major > s2.major ? 1 : -1
  if (s1.minor !== s2.minor) return s1.minor > s2.minor ? 1 : -1
  if (s1.patch !== s2.patch) return s1.patch > s2.patch ? 1 : -1

  // Core versions match, compare prereleases
  const p1 = s1.prerelease
  const p2 = s2.prerelease

  // Normal version has higher precedence than prerelease version
  if (p1.length === 0 && p2.length > 0) return 1
  if (p1.length > 0 && p2.length === 0) return -1
  if (p1.length === 0 && p2.length === 0) return 0

  // Compare prerelease identifiers left to right
  const maxLen = Math.max(p1.length, p2.length)
  for (let i = 0; i < maxLen; i++) {
    const id1 = p1[i]
    const id2 = p2[i]

    if (id1 === undefined) return -1 // smaller set of prerelease identifiers
    if (id2 === undefined) return 1
    if (id1 === id2) continue

    const isNum1 = /^\d+$/.test(id1)
    const isNum2 = /^\d+$/.test(id2)

    if (isNum1 && isNum2) {
      const n1 = parseInt(id1, 10)
      const n2 = parseInt(id2, 10)
      if (n1 !== n2) return n1 > n2 ? 1 : -1
      continue
    }

    // Numeric identifiers have lower precedence than non-numeric
    if (isNum1 && !isNum2) return -1
    if (!isNum1 && isNum2) return 1

    // Both non-numeric: lexical comparison
    const cmp = id1.localeCompare(id2)
    if (cmp !== 0) return cmp > 0 ? 1 : -1
  }

  return 0
}

/**
 * Safely reads and parses package.json if it exists at target directory.
 * @param {string} dir
 */
function readPackageJsonVersion(dir) {
  try {
    const file = path.join(dir, 'package.json')
    if (!fs.existsSync(file)) return null
    const content = fs.readFileSync(file, 'utf8')
    const pkg = JSON.parse(content)
    if (pkg.name === DSH_PACKAGE && typeof pkg.version === 'string') {
      return { version: pkg.version, path: file }
    }
    return null
  } catch {
    return null
  }
}

/**
 * Multi-tier detection of current local DSH version.
 * @returns {{ version: string, source: string, packagePath?: string }}
 */
export function detectLocalVersion() {
  // Tier 1: Traverse upwards from process.argv[1] (typically .../dsh/lib/bin.js).
  // Global installs expose a symlink (Homebrew: /opt/homebrew/bin/dsh → …/dsh/lib/bin.js).
  // Node keeps the symlink path in argv[1], so walking up from it never reaches the
  // package directory; resolve the real path first and then walk up from it.
  if (process.argv[1]) {
    const entries = [process.argv[1]]
    try {
      const realEntry = fs.realpathSync(process.argv[1])
      if (realEntry !== entries[0]) entries.unshift(realEntry)
    } catch {}
    for (const entry of entries) {
      try {
        let cur = path.resolve(path.dirname(entry))
        for (let i = 0; i < 6; i++) {
          const res = readPackageJsonVersion(cur)
          if (res) {
            return { version: res.version, source: 'process-argv', packagePath: res.path }
          }
          const parent = path.dirname(cur)
          if (parent === cur) break
          cur = parent
        }
      } catch {}
    }
  }

  // Tier 2: Check Windows global npm directory
  if (process.env.APPDATA) {
    const winGlobal = path.join(process.env.APPDATA, 'npm', 'node_modules', '@deepseek-ai', 'dsh')
    const res = readPackageJsonVersion(winGlobal)
    if (res) {
      return { version: res.version, source: 'global-npm-win', packagePath: res.path }
    }
  }

  // Tier 3: Check global pnpm directories
  if (process.env.LOCALAPPDATA) {
    const pnpmGlobal = path.join(process.env.LOCALAPPDATA, 'pnpm', 'global', '5', 'node_modules', '@deepseek-ai', 'dsh')
    const res = readPackageJsonVersion(pnpmGlobal)
    if (res) {
      return { version: res.version, source: 'global-pnpm-win', packagePath: res.path }
    }
  }

  // Tier 4: Check standard Unix / macOS paths (incl. Homebrew prefixes)
  const unixPaths = [
    '/usr/local/lib/node_modules/@deepseek-ai/dsh',
    '/usr/lib/node_modules/@deepseek-ai/dsh',
    '/opt/homebrew/lib/node_modules/@deepseek-ai/dsh',
    '/home/linuxbrew/.linuxbrew/lib/node_modules/@deepseek-ai/dsh'
  ]
  for (const up of unixPaths) {
    const res = readPackageJsonVersion(up)
    if (res) {
      return { version: res.version, source: 'global-unix', packagePath: res.path }
    }
  }

  // Tier 5: Fallback to running CLI `dsh --version`
  try {
    const stdout = execSync('dsh --version', { encoding: 'utf8', timeout: 2500, stdio: ['ignore', 'pipe', 'ignore'] }).trim()
    if (stdout) {
      const parsed = stdout.replace(/^[vV]/, '').split(/\s+/)[0]
      if (parseSemver(parsed)) {
        return { version: parsed, source: 'cli-exec' }
      }
    }
  } catch {}

  // Tier 6: Default fallback
  return { version: '0.1.2-rc.1', source: 'fallback-default' }
}

/**
 * Safe fetch JSON helper:
 * 1. Explicitly sets 'accept-encoding': 'identity' to request uncompressed payload.
 * 2. Checks raw buffer for Gzip magic bytes (0x1F, 0x8B) and automatically decompresses with zlib.
 * This defends against proxy/agent setups (e.g. Surge/undici bridge) where Content-Encoding headers
 * are lost or stripped, preventing SyntaxError: Unexpected token '\x1f'.
 * @param {string} url
 * @param {RequestInit} [options]
 * @returns {Promise<any>}
 */
export async function safeFetchJson(url, options = {}) {
  const customHeaders = options.headers || {}
  const res = await fetch(url, {
    ...options,
    headers: {
      'accept-encoding': 'identity',
      ...customHeaders
    }
  })

  if (!res.ok) {
    throw new Error(`HTTP ${res.status}: ${res.statusText} (${url})`)
  }

  const arrayBuffer = await res.arrayBuffer()
  const buf = Buffer.from(arrayBuffer)
  let dataBuf = buf

  if (buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b) {
    try {
      dataBuf = zlib.gunzipSync(buf)
    } catch {
      // Keep original buffer if gunzip fails
    }
  }

  return JSON.parse(dataBuf.toString('utf8'))
}

/**
 * Fetch all dist-tags from npm registry endpoints with dual-source fallback.
 * @param {object} [options]
 * @param {string[]} [options.endpoints]
 * @param {number} [options.timeout]
 * @returns {Promise<{ distTags: Record<string, string>, registryUrl: string }>}
 */
export async function fetchDistTags(options = {}) {
  const endpoints = options.endpoints || DIST_TAGS_ENDPOINTS
  const timeout = options.timeout || REQUEST_TIMEOUT_MS
  let lastError = null

  for (const url of endpoints) {
    try {
      const data = await safeFetchJson(url, {
        headers: {
          accept: 'application/json',
          'user-agent': 'dsh-version-status/0.1.8'
        },
        signal: AbortSignal.timeout(timeout)
      })

      if (data && typeof data === 'object' && (typeof data.latest === 'string' || typeof data.alpha === 'string')) {
        return {
          distTags: data,
          registryUrl: url
        }
      }
      lastError = new Error(`Invalid dist-tags payload from ${url}`)
    } catch (err) {
      lastError = err
    }
  }

  // Fallback: try individual tag manifest
  try {
    const fallbackLatest = await fetchLatestVersion({ timeout })
    return {
      distTags: {
        latest: fallbackLatest.version
      },
      registryUrl: fallbackLatest.registryUrl
    }
  } catch {
    throw lastError || new Error('Failed to fetch dist-tags from all registry endpoints')
  }
}

/**
 * Fetch the latest version from npm registry endpoints with dual-source fallback.
 * Backward-compatible helper.
 * @param {object} [options]
 * @param {string[]} [options.endpoints]
 * @param {number} [options.timeout]
 * @returns {Promise<{ version: string, registryUrl: string }>}
 */
export async function fetchLatestVersion(options = {}) {
  const endpoints = options.endpoints || REGISTRY_ENDPOINTS
  const timeout = options.timeout || REQUEST_TIMEOUT_MS
  let lastError = null

  for (const url of endpoints) {
    try {
      const data = await safeFetchJson(url, {
        headers: {
          accept: 'application/json',
          'user-agent': 'dsh-version-status/0.1.8'
        },
        signal: AbortSignal.timeout(timeout)
      })

      if (data && typeof data.version === 'string') {
        return {
          version: data.version.trim(),
          registryUrl: url
        }
      }
      lastError = new Error(`Invalid registry response payload from ${url}`)
    } catch (err) {
      lastError = err
    }
  }

  throw lastError || new Error('Failed to fetch latest version from all registry endpoints')
}

/**
 * Fetch GitHub Releases for deepseek-harness with rate-limit and error resilience.
 * @param {object} [options]
 * @param {string[]} [options.endpoints]
 * @param {number} [options.timeout]
 * @returns {Promise<{ releases: Array<object>, latestAlpha: object|null, latestStable: object|null, githubUrl: string, error?: string }>}
 */
export async function fetchGitHubReleases(options = {}) {
  const endpoints = options.endpoints || GITHUB_RELEASES_ENDPOINTS
  const timeout = options.timeout || REQUEST_TIMEOUT_MS
  let lastError = null

  for (const url of endpoints) {
    try {
      const data = await safeFetchJson(url, {
        headers: {
          accept: 'application/vnd.github+json',
          'user-agent': 'dsh-version-status/0.1.8'
        },
        signal: AbortSignal.timeout(timeout)
      })

      if (!Array.isArray(data)) {
        lastError = new Error(`Invalid GitHub releases payload from ${url}`)
        continue
      }

      const parsedReleases = []
      for (const item of data) {
        if (item.draft) continue
        const version = parseGitHubReleaseTag(item.tag_name)
        if (!version) continue
        const sem = parseSemver(version)
        if (!sem) continue

        const tagName = item.tag_name
        parsedReleases.push({
          tagName,
          version,
          name: item.name || tagName,
          prerelease: !!item.prerelease,
          publishedAt: item.published_at,
          htmlUrl: item.html_url || `https://github.com/deepseek-ai/deepseek-harness/releases/tag/${tagName}`,
          tarballUrl: `https://codeload.github.com/deepseek-ai/deepseek-harness/tar.gz/refs/tags/${tagName}`
        })
      }

      let latestAlpha = null
      let latestNext = null
      let latestStable = null

      for (const rel of parsedReleases) {
        const isAlpha = rel.version.includes('alpha') || (rel.prerelease && rel.version.includes('alpha'))
        const isNext = rel.version.includes('next') || rel.version.includes('rc') || rel.version.includes('beta')

        if (isAlpha) {
          if (!latestAlpha || compareSemver(rel.version, latestAlpha.version) > 0) {
            latestAlpha = rel
          }
        }
        if (isNext) {
          if (!latestNext || compareSemver(rel.version, latestNext.version) > 0) {
            latestNext = rel
          }
        }
        if (!rel.prerelease) {
          if (!latestStable || compareSemver(rel.version, latestStable.version) > 0) {
            latestStable = rel
          }
        }
      }

      // If no specific alpha found, fallback to highest prerelease
      if (!latestAlpha) {
        for (const rel of parsedReleases) {
          if (rel.prerelease) {
            if (!latestAlpha || compareSemver(rel.version, latestAlpha.version) > 0) {
              latestAlpha = rel
            }
          }
        }
      }

      // If no specific next found, fallback to latestAlpha or highest prerelease
      if (!latestNext) {
        latestNext = latestAlpha
      }

      return {
        releases: parsedReleases,
        latestAlpha,
        latestNext,
        latestStable,
        githubUrl: url
      }
    } catch (err) {
      lastError = err
    }
  }

  // Graceful degradation: return empty release list with error recorded, do not throw
  return {
    releases: [],
    latestAlpha: null,
    latestNext: null,
    latestStable: null,
    githubUrl: endpoints[0],
    error: lastError ? lastError.message : 'GitHub API unavailable'
  }
}

/**
 * Service class managing version checks, caching, channel support, and multi-source response assembly.
 */
export class VersionService {
  constructor(options = {}) {
    this.cacheTtlMs = options.cacheTtlMs || DEFAULT_CACHE_TTL_MS
    this.requestTimeoutMs = options.requestTimeoutMs || REQUEST_TIMEOUT_MS
    this.cachedRaw = null
    this.inFlightPromise = null
  }

  /**
   * Detect the local DSH version for the current request and merge it over a
   * remote snapshot. The 15-minute TTL only covers registry/GitHub release
   * data; the local version and its source are never frozen by that cache.
   * @private
   */
  _withFreshLocal(raw) {
    const local = detectLocalVersion()
    return {
      ...raw,
      currentVersion: local.version,
      sources: {
        ...(raw.sources || {}),
        local: local.source
      }
    }
  }

  /**
   * Builds update status, utilizing cache unless force is specified.
   * @param {object} [opts]
   * @param {boolean} [opts.force]
   * @param {string} [opts.channel] 'latest' | 'next' | 'alpha'
   * @param {string} [opts.mockLatest]
   * @param {string} [opts.mockNext]
   * @param {string} [opts.mockAlpha]
   * @param {object|null} [opts.mockGitHubRelease]
   */
  async getStatus(opts = {}) {
    const { force = false, channel = 'latest', mockLatest, mockNext, mockAlpha, mockGitHubRelease } = opts
    const now = Date.now()

    // If mock parameters are provided, build instant synthetic result for testing
    if (mockLatest !== undefined || mockNext !== undefined || mockAlpha !== undefined || mockGitHubRelease !== undefined) {
      const local = detectLocalVersion()
      const effectiveLatest = mockLatest || '0.1.2-rc.1'
      const effectiveNext = mockNext || '0.1.7-rc.2'
      let effectiveAlpha = mockAlpha
      let effectiveGh = null
      let effectiveGhNext = null

      if (mockGitHubRelease !== undefined) {
        effectiveGh = mockGitHubRelease
        if (effectiveGh && !effectiveAlpha) {
          effectiveAlpha = effectiveGh.version
        }
      } else if (mockAlpha !== undefined) {
        if (mockAlpha) {
          effectiveGh = {
            tagName: `dsh-v${mockAlpha}`,
            version: mockAlpha,
            name: `v${mockAlpha}`,
            prerelease: true,
            publishedAt: '2026-09-04T11:34:32Z',
            htmlUrl: `https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v${mockAlpha}`,
            tarballUrl: `https://codeload.github.com/deepseek-ai/deepseek-harness/tar.gz/refs/tags/dsh-v${mockAlpha}`
          }
        }
      }

      if (mockNext !== undefined && mockNext) {
        effectiveGhNext = {
          tagName: `dsh-v${mockNext}`,
          version: mockNext,
          name: `v${mockNext}`,
          prerelease: true,
          publishedAt: '2026-09-04T11:34:32Z',
          htmlUrl: `https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v${mockNext}`,
          tarballUrl: `https://codeload.github.com/deepseek-ai/deepseek-harness/tar.gz/refs/tags/dsh-v${mockNext}`
        }
      }

      return this._formatResponse({
        currentVersion: local.version,
        channel,
        distTags: {
          latest: effectiveLatest,
          next: effectiveNext,
          alpha: effectiveAlpha || '0.1.2-alpha.5'
        },
        githubData: {
          releases: [effectiveGh, effectiveGhNext].filter(Boolean),
          latestAlpha: effectiveGh,
          latestNext: effectiveGhNext || (mockGitHubRelease !== undefined ? effectiveGh : null),
          latestStable: null
        },
        hasError: false,
        errorMessage: null,
        checkedAt: now,
        sources: {
          local: local.source,
          registry: 'mock-override',
          github: 'mock-override'
        }
      })
    }

    // Return unexpired cache if available and not forced
    if (!force && this.cachedRaw && (now - this.cachedRaw.checkedAt < this.cacheTtlMs)) {
      return this._formatResponse({
        ...this._withFreshLocal(this.cachedRaw),
        channel
      })
    }

    // Reuse in-flight fetch if multiple requests arrive simultaneously
    if (this.inFlightPromise) {
      const raw = await this.inFlightPromise
      // Each caller still gets its own fresh local detection and comparison.
      return this._formatResponse({ ...this._withFreshLocal(raw), channel })
    }

    this.inFlightPromise = (async () => {
      let distTags = {}
      let registryUrl = null
      let githubData = null
      let hasError = false
      let errorMessage = null

      const [npmRes, ghRes] = await Promise.allSettled([
        fetchDistTags({ timeout: this.requestTimeoutMs }),
        fetchGitHubReleases({ timeout: this.requestTimeoutMs })
      ])

      if (npmRes.status === 'fulfilled') {
        distTags = npmRes.value.distTags || {}
        registryUrl = npmRes.value.registryUrl
      } else {
        hasError = true
        errorMessage = npmRes.reason instanceof Error ? npmRes.reason.message : String(npmRes.reason)

        // If we have stale cache, preserve its distTags while noting error
        if (this.cachedRaw && this.cachedRaw.distTags) {
          distTags = this.cachedRaw.distTags
          registryUrl = this.cachedRaw.sources?.registry || 'stale-cache'
        }
      }

      if (ghRes.status === 'fulfilled') {
        githubData = ghRes.value
      } else {
        githubData = {
          releases: [],
          latestAlpha: null,
          latestStable: null,
          error: ghRes.reason instanceof Error ? ghRes.reason.message : String(ghRes.reason)
        }
      }

      const rawResult = {
        distTags,
        githubData,
        hasError,
        errorMessage,
        checkedAt: Date.now(),
        sources: {
          registry: registryUrl || 'none',
          github: githubData?.githubUrl || GITHUB_RELEASES_ENDPOINTS[0]
        }
      }

      if (!hasError || !this.cachedRaw) {
        this.cachedRaw = rawResult
      }
      return rawResult
    })().finally(() => {
      this.inFlightPromise = null
    })

    const raw = await this.inFlightPromise
    return this._formatResponse({ ...this._withFreshLocal(raw), channel })
  }

  /**
   * Format structured API response with dual-channel metadata and multi-source arbitration.
   * @private
   */
  _formatResponse(data) {
    const localVersion = data.currentVersion
    const distTags = data.distTags || {}
    const githubData = data.githubData || {}
    const ghAlpha = githubData.latestAlpha || null
    const ghNext = githubData.latestNext || null
    const ghStable = githubData.latestStable || null

    // 1. Latest Version arbitration: compare npm latest with GitHub stable
    let latestVersion = distTags.latest || localVersion
    let latestSource = 'npm'
    if (ghStable && compareSemver(ghStable.version, latestVersion) > 0) {
      latestVersion = ghStable.version
      latestSource = 'github-release'
    }

    // 2. Next Version arbitration: compare npm next with GitHub next
    let nextVersion = distTags.next || null
    let nextSource = 'npm'
    let nextReleaseTagName = null
    let nextReleaseUrl = null
    let nextTarballUrl = null

    if (ghNext) {
      if (!nextVersion || compareSemver(ghNext.version, nextVersion) >= 0) {
        nextVersion = ghNext.version
        nextSource = 'github-release'
        nextReleaseTagName = ghNext.tagName
        nextReleaseUrl = ghNext.htmlUrl
        nextTarballUrl = ghNext.tarballUrl
      }
    }

    if (!nextVersion) {
      nextVersion = latestVersion
    }

    // 3. Alpha Version arbitration: compare npm alpha with GitHub alpha
    let alphaVersion = distTags.alpha || null
    let alphaSource = 'npm'
    let alphaReleaseTagName = null
    let alphaReleaseUrl = null
    let alphaTarballUrl = null

    if (ghAlpha) {
      if (!alphaVersion || compareSemver(ghAlpha.version, alphaVersion) >= 0) {
        alphaVersion = ghAlpha.version
        alphaSource = 'github-release'
        alphaReleaseTagName = ghAlpha.tagName
        alphaReleaseUrl = ghAlpha.htmlUrl
        alphaTarballUrl = ghAlpha.tarballUrl
      }
    }

    if (!alphaVersion) {
      alphaVersion = latestVersion
    }

    const channels = {}

    // 1. latest channel entry
    const latestCmp = compareSemver(latestVersion, localVersion)
    channels.latest = {
      tag: 'latest',
      version: latestVersion,
      source: latestSource,
      updateAvailable: latestCmp > 0,
      comparison: latestCmp,
      upgradeCommand: `npm install -g ${DSH_PACKAGE}@latest`,
      upgradeCommands: buildUpgradeCommands('latest')
    }

    // 2. next channel entry
    const nextCmp = compareSemver(nextVersion, localVersion)
    const nextTarballCmd = nextTarballUrl
      ? `npm install -g ${nextTarballUrl}`
      : (nextReleaseTagName ? `npm install -g https://codeload.github.com/deepseek-ai/deepseek-harness/tar.gz/refs/tags/${nextReleaseTagName}` : null)

    const nextUpgradeCmds = buildUpgradeCommands('next', nextTarballUrl)
    if (nextTarballCmd && !nextUpgradeCmds.tarball) {
      nextUpgradeCmds.tarball = nextTarballCmd
    }

    channels.next = {
      tag: 'next',
      version: nextVersion,
      source: nextSource,
      releaseTagName: nextReleaseTagName || null,
      releaseUrl: nextReleaseUrl || (nextReleaseTagName ? `https://github.com/deepseek-ai/deepseek-harness/releases/tag/${nextReleaseTagName}` : DEFAULT_RELEASE_URL),
      updateAvailable: nextCmp > 0,
      comparison: nextCmp,
      upgradeCommand: `npm install -g ${DSH_PACKAGE}@next`,
      upgradeCommands: nextUpgradeCmds
    }

    // 3. alpha channel entry
    const alphaCmp = compareSemver(alphaVersion, localVersion)
    const alphaTarballCmd = alphaTarballUrl
      ? `npm install -g ${alphaTarballUrl}`
      : (alphaReleaseTagName ? `npm install -g https://codeload.github.com/deepseek-ai/deepseek-harness/tar.gz/refs/tags/${alphaReleaseTagName}` : null)

    const alphaUpgradeCmds = buildUpgradeCommands('alpha', alphaTarballUrl)
    if (alphaTarballCmd && !alphaUpgradeCmds.tarball) {
      alphaUpgradeCmds.tarball = alphaTarballCmd
    }

    channels.alpha = {
      tag: 'alpha',
      version: alphaVersion,
      source: alphaSource,
      releaseTagName: alphaReleaseTagName || null,
      releaseUrl: alphaReleaseUrl || (alphaReleaseTagName ? `https://github.com/deepseek-ai/deepseek-harness/releases/tag/${alphaReleaseTagName}` : DEFAULT_RELEASE_URL),
      updateAvailable: alphaCmp > 0,
      comparison: alphaCmp,
      upgradeCommand: `npm install -g ${DSH_PACKAGE}@alpha`,
      upgradeCommands: alphaUpgradeCmds
    }

    const selectedChannel = ['alpha', 'next'].includes(data.channel) ? data.channel : 'latest'
    const activeChannel = channels[selectedChannel] || channels.latest
    const targetVersion = activeChannel.version
    const updateAvailable = activeChannel.updateAvailable

    const activeGh = selectedChannel === 'alpha' ? ghAlpha : (selectedChannel === 'next' ? (ghNext || ghAlpha) : null)
    const releaseUrl = activeChannel.releaseUrl || (activeGh ? activeGh.htmlUrl : DEFAULT_RELEASE_URL)

    return {
      ok: true,
      currentVersion: localVersion,
      channel: selectedChannel,
      latestVersion,
      nextVersion,
      alphaVersion,
      targetVersion,
      updateAvailable,
      hasUpdate: updateAvailable,
      distTags,
      githubRelease: ghAlpha ? {
        tagName: ghAlpha.tagName,
        version: ghAlpha.version,
        name: ghAlpha.name || ghAlpha.tagName,
        prerelease: ghAlpha.prerelease,
        publishedAt: ghAlpha.publishedAt,
        htmlUrl: ghAlpha.htmlUrl,
        tarballUrl: ghAlpha.tarballUrl
      } : null,
      channels,
      hasError: !!data.hasError,
      errorMessage: data.errorMessage || null,
      checkedAt: data.checkedAt,
      checkedAtIso: new Date(data.checkedAt).toISOString(),
      sources: data.sources || {
        local: 'unknown',
        registry: 'none',
        github: GITHUB_RELEASES_ENDPOINTS[0]
      },
      upgradeCommand: activeChannel.upgradeCommand,
      upgradeCommands: activeChannel.upgradeCommands,
      releaseUrl,
      changelogUrl: releaseUrl
    }
  }
}

/**
 * Send JSON HTTP response with no-store cache control.
 * @param {import('node:http').ServerResponse} res
 * @param {number} status
 * @param {any} body
 */
export function sendJson(res, status, body) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store'
  })
  res.end(JSON.stringify(body, null, 2))
}

/** 读取请求头；Node 的 headers 是名字归一化后的普通对象。 */
function headerValue(headers, name) {
  const value = headers?.[name]
  return typeof value === 'string' ? value : Array.isArray(value) ? value[0] : undefined
}

/** 与 DSH client-connection 的 isLoopbackHostname 对齐：localhost、[::1] 与 127/8。 */
function isLoopbackHostname(hostname) {
  if (hostname === 'localhost' || hostname === '[::1]') return true
  const parts = hostname.split('.')
  return parts.length === 4 && parts[0] === '127' && parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255)
}

/** 按指定 scheme 解析裸 authority（host 或 host:port）；非法值返回 undefined。 */
function parseAuthority(authority, scheme = 'http:') {
  try {
    return new URL(`${scheme}//${authority}`)
  } catch {
    return undefined
  }
}

/** 绑定地址的 URL 主机名形式：IPv6 加方括号，去掉接口 zone。 */
function bindHostname(bindHost) {
  if (typeof bindHost !== 'string' || bindHost === '') return undefined
  const zoneAt = bindHost.indexOf('%')
  const bare = zoneAt === -1 ? bindHost : bindHost.slice(0, zoneAt)
  try {
    return new URL(`http://${bare.includes(':') ? `[${bare}]` : bare}`).hostname.toLowerCase()
  } catch {
    return undefined
  }
}

/** 对齐 DSH 的 isTrustedAuthority：无端口条目匹配任意端口，带端口条目精确匹配。 */
function isTrustedAuthority(hostUrl, trustedHosts, scheme) {
  return trustedHosts.some((entry) => {
    const entryUrl = parseAuthority(entry, scheme)
    if (entryUrl === undefined) return false
    const otherScheme = entryUrl.protocol === 'http:' ? 'https:' : 'http:'
    const explicitPort = entryUrl.port !== '' ? entryUrl.port : new URL(`${otherScheme}//${entry}`).port
    return explicitPort === ''
      ? entryUrl.hostname === hostUrl.hostname
      : entryUrl.host === hostUrl.host
  })
}

/** Origin 的 http(s) scheme；非法或非 http(s) 值返回 undefined。 */
function originScheme(origin) {
  try {
    const url = new URL(origin)
    return url.protocol === 'https:' ? 'https:' : url.protocol === 'http:' ? 'http:' : undefined
  } catch {
    return undefined
  }
}

/** 对齐 DSH 的 isSameAuthorityOrigin：Host 按 Origin 的 scheme 归一化默认端口后比较。 */
function isSameAuthorityOrigin(origin, host) {
  const scheme = originScheme(origin)
  if (scheme === undefined) return false
  const hostUrl = parseAuthority(host, scheme)
  return hostUrl !== undefined && new URL(origin).host === hostUrl.host
}

/** PUT/POST 只接受 JSON 请求体，允许带 charset 参数。 */
function isJsonContentType(value) {
  return typeof value === 'string' && /^application\/json\s*(?:;|$)/i.test(value.trim())
}

/** 读取宿主服务；未提供或未注入时 cordis 会抛错，这里统一降级为 undefined。 */
function readService(read) {
  try {
    return read()
  } catch {
    return undefined
  }
}

/**
 * Cordis plugin apply entrypoint.
 * Registers WebServer routes:
 *   - GET /api/dsh-version
 *   - GET /api/dsh-update/status
 */
export function apply(ctx) {
  const service = new VersionService()

  /** connection 服务（DSH Web 的 Host/Origin fence 所有者）及其 trustedHosts。 */
  function connectionService() {
    return readService(() => (typeof ctx.get === 'function' ? ctx.get('connection') : undefined))
  }

  function connectionTrustedHosts() {
    const trusted = readService(() => connectionService()?.trustedHosts)
    return Array.isArray(trusted) ? trusted.filter((entry) => typeof entry === 'string') : []
  }

  /** 监听器 scheme（https 由 TLS 配置决定，从不取自请求头）。 */
  function listenerScheme() {
    const protocol = readService(() => ctx.webServer?.protocol)
    return protocol === 'https:' || protocol === 'http:' ? protocol : 'http:'
  }

  /**
   * 本地 Host/Origin fence，与 DSH client-connection 的 isTrustedApiRequest 等价：
   * Host 必须是 loopback、监听器 bind 地址或 connection.trustedHosts 中的地址；
   * 拒绝 sec-fetch-site: cross-site；带 Origin 时必须是同一 authority（默认端口按 Origin 的 scheme 归一化）。
   */
  function trustedByLocalFence(req) {
    const headers = req.headers ?? {}
    const host = headerValue(headers, 'host')
    if (host === undefined || host === '') return false
    const origin = headerValue(headers, 'origin')
    const scheme = (origin !== undefined && originScheme(origin)) || listenerScheme()
    const hostUrl = parseAuthority(host, scheme)
    if (hostUrl === undefined) return false
    const bind = bindHostname(readService(() => ctx.webServer?.host))
    const hostTrusted = isLoopbackHostname(hostUrl.hostname)
      || (bind !== undefined && hostUrl.hostname === bind)
      || isTrustedAuthority(hostUrl, connectionTrustedHosts(), scheme)
    if (!hostTrusted) return false
    if (headerValue(headers, 'sec-fetch-site') === 'cross-site') return false
    if (origin === undefined || origin === '') return true
    return isSameAuthorityOrigin(origin, host)
  }

  /** 优先使用宿主的官方 fence，缺失 connection 服务时回退到等价的本地实现。 */
  function isTrustedRequest(req) {
    const connection = connectionService()
    // 真实宿主 ctx.get('connection') 返回 null（不是 undefined）。用 != null 同时覆盖两种
    // 「服务不存在」形态；若写成 !== undefined，null 会进入分支读 null.isTrusted 抛 TypeError，
    // 被 guard 包成 500 并泄漏内部错误文本。
    if (connection != null && typeof connection.isTrusted === 'function') {
      return readService(() => connection.isTrusted(req)) === true
    }
    return trustedByLocalFence(req)
  }

  /**
   * 读请求防护：与写请求共用同一套 Host/来源白名单。
   * 只读路径同样会被 DNS rebinding 利用（攻击者页面可读取本机 DSH 版本、渠道与升级命令），
   * 因此 GET 不再放行任意来源。
   */
  function assertTrustedRead(req) {
    if (!isTrustedRequest(req)) {
      throw Object.assign(new Error('拒绝不可信的读请求来源'), { statusCode: 403, code: 'FORBIDDEN' })
    }
  }

  /** 写请求防护：先做 Host/来源白名单（DNS rebinding 与跨站防护），再校验请求内容类型。 */
  function assertTrustedWrite(req) {
    if (!isTrustedRequest(req)) {
      throw Object.assign(new Error('拒绝不可信的写请求来源'), { statusCode: 403, code: 'FORBIDDEN' })
    }
    if (!isJsonContentType((req.headers ?? {})['content-type'])) {
      // 与宿主 client-connection 对齐：实体格式不受支持时返回 415，而不是 403。
      throw Object.assign(new Error('写请求必须使用 application/json'), {
        statusCode: 415,
        code: 'UNSUPPORTED_MEDIA_TYPE'
      })
    }
  }

  function guard(handler, { writeMethods = [], fencedRead = false } = {}) {
    return async (req, res) => {
      try {
        const method = String(req.method ?? '').toUpperCase()
        if (writeMethods.includes(method)) assertTrustedWrite(req)
        else if (fencedRead && method === 'GET') assertTrustedRead(req)
        await handler(req, res)
      } catch (error) {
        sendJson(res, error?.statusCode ?? 500, {
          ok: false,
          error: { code: error?.code ?? 'INTERNAL', message: String(error?.message ?? error) }
        })
      }
    }
  }

  async function handleStatusRequest(req, res) {
    if (req.method !== 'GET') {
      return sendJson(res, 405, { ok: false, error: { code: 'METHOD_NOT_ALLOWED', message: 'GET only' } })
    }

    try {
      const url = new URL(req.url || '/', 'http://localhost')
      const channel = url.searchParams.get('channel') || 'latest'
      const force = url.searchParams.has('force') || url.searchParams.has('refresh')
      const mockLatest = url.searchParams.get('mockLatest') || process.env.DSH_MOCK_LATEST_VERSION || undefined
      const mockNext = url.searchParams.get('mockNext') || process.env.DSH_MOCK_NEXT_VERSION || undefined
      const mockAlpha = url.searchParams.get('mockAlpha') || process.env.DSH_MOCK_ALPHA_VERSION || undefined
      const mockGitHubRelease = url.searchParams.get('mockGitHubRelease') ? JSON.parse(url.searchParams.get('mockGitHubRelease')) : undefined

      const status = await service.getStatus({ force, channel, mockLatest, mockNext, mockAlpha, mockGitHubRelease })
      sendJson(res, 200, status)
    } catch (err) {
      sendJson(res, 500, {
        ok: false,
        error: {
          code: 'INTERNAL_ERROR',
          message: err instanceof Error ? err.message : String(err)
        }
      })
    }
  }

  // 1. Register GET /api/dsh-version (Primary contract)
  ctx.effect(() =>
    ctx.webServer.register({
      kind: 'exact',
      path: '/api/dsh-version',
      handler: guard(handleStatusRequest, { fencedRead: true })
    })
  )

  // 2. Register GET /api/dsh-update/status (Alias for compatibility)
  ctx.effect(() =>
    ctx.webServer.register({
      kind: 'exact',
      path: '/api/dsh-update/status',
      handler: guard(handleStatusRequest, { fencedRead: true })
    })
  )
}
