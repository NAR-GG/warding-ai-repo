import { cp, mkdir, readdir, rm } from 'node:fs/promises'
import { join } from 'node:path'

const wiki = process.argv[2]
if (!wiki) {
  console.error('사용법: pnpm sync-docs <warding-mobile-repo/wiki 경로>')
  process.exit(1)
}

await rm('docs', { recursive: true, force: true })
await mkdir('docs/features', { recursive: true })
for (const name of await readdir(join(wiki, 'features'))) {
  if (name.endsWith('.md') && name !== 'index.md') await cp(join(wiki, 'features', name), join('docs/features', name))
}
await cp(join(wiki, 'overview.md'), 'docs/overview.md')
console.log('docs 를 갱신했습니다')
