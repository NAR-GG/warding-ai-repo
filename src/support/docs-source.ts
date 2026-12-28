import { createHash } from 'node:crypto'
import { readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'

export type DocFile = { path: string; content: string }

export type DocsSnapshot = { version: string; files: DocFile[] }

export type DocsSource = {
  name: string
  snapshot(knownVersion?: string): Promise<DocsSnapshot | null>
}

type Fetch = typeof fetch

const FEATURES_DIR = 'wiki/features'
const OVERVIEW = 'wiki/overview.md'

function versionOf(entries: string[]) {
  return createHash('sha256').update([...entries].sort().join('\n')).digest('hex').slice(0, 16)
}

function isDoc(name: string) {
  return name.endsWith('.md') && name !== 'index.md'
}

type Listing = { name: string; path: string; sha: string; type: string; download_url: string | null }

export function githubDocs(repo: string, ref = 'main', fetchImpl: Fetch = fetch): DocsSource {
  async function getJson<T>(path: string): Promise<T> {
    const response = await fetchImpl(`https://api.github.com/repos/${repo}/contents/${path}?ref=${encodeURIComponent(ref)}`, {
      headers: { accept: 'application/vnd.github+json', 'user-agent': 'warding-support-bot' },
      signal: AbortSignal.timeout(15_000),
    })
    if (!response.ok) throw new Error(`github ${path} ${response.status}`)
    return (await response.json()) as T
  }

  return {
    name: `github:${repo}@${ref}`,
    async snapshot(knownVersion) {
      const [features, overview] = await Promise.all([getJson<Listing[]>(FEATURES_DIR), getJson<Listing>(OVERVIEW)])
      const listed = [...features.filter((entry) => entry.type === 'file' && isDoc(entry.name)), overview]
      const version = versionOf(listed.map((entry) => `${entry.path}:${entry.sha}`))
      if (version === knownVersion) return null
      const files = await Promise.all(
        listed.map(async (entry) => {
          if (!entry.download_url) throw new Error(`download_url 이 없습니다: ${entry.path}`)
          const response = await fetchImpl(entry.download_url, { signal: AbortSignal.timeout(15_000) })
          if (!response.ok) throw new Error(`github raw ${entry.path} ${response.status}`)
          return { path: entry.path.replace(/^wiki\//, ''), content: await response.text() }
        }),
      )
      return { version, files }
    },
  }
}

export function docsSourceFromEnv(env: NodeJS.ProcessEnv = process.env): DocsSource {
  return env.SUPPORT_DOCS_DIR
    ? dirDocs(env.SUPPORT_DOCS_DIR)
    : githubDocs(env.SUPPORT_WIKI_REPO || 'NAR-GG/warding-mobile-repo', env.SUPPORT_WIKI_REF || 'main')
}

export function dirDocs(wikiDir: string): DocsSource {
  return {
    name: `dir:${wikiDir}`,
    async snapshot(knownVersion) {
      const names = (await readdir(join(wikiDir, 'features'))).filter(isDoc).sort()
      const paths = [...names.map((name) => `features/${name}`), 'overview.md']
      const files = await Promise.all(paths.map(async (path) => ({ path, content: await readFile(join(wikiDir, path), 'utf8') })))
      const version = versionOf(files.map((file) => `${file.path}:${createHash('sha256').update(file.content).digest('hex')}`))
      return version === knownVersion ? null : { version, files }
    },
  }
}
