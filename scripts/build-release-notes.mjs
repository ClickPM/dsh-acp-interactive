/**
 * Build bilingual GitHub Release notes from CHANGELOG.md and CHANGELOG.zh.md.
 *
 * Fails loudly when either changelog lacks a non-empty `## <version>` section
 * so tagged releases never publish empty auto-generated announcements.
 */

import { readFile, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')

/**
 * Normalize a tag or version string (`v2.0.2` or `2.0.2`) to `{ version, tag }`.
 * @param raw - tag or semver string.
 */
export function normalizeReleaseTag(raw) {
  const trimmed = String(raw ?? '').trim()
  const version = trimmed.startsWith('v') ? trimmed.slice(1) : trimmed
  if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version)) {
    throw new Error(`Invalid release tag/version: ${JSON.stringify(raw)}`)
  }
  return { version, tag: `v${version}` }
}

/**
 * Extract the exact `## <version>` section body and the immediately following
 * historical version heading (if present) from a changelog markdown file.
 * @param markdown - full changelog contents.
 * @param version - exact version string without leading `v`.
 * @param sourceName - filename included in error messages.
 */
export function extractChangelogSection(markdown, version, sourceName = 'CHANGELOG.md') {
  const lines = markdown.replace(/\r\n/g, '\n').split('\n')
  const headingPattern = /^##\s+([^\s#]+)\s*$/
  let startLine = -1
  let endLine = lines.length
  let previousVersion

  for (let i = 0; i < lines.length; i += 1) {
    const match = headingPattern.exec(lines[i])
    if (!match) continue
    if (startLine < 0) {
      if (match[1] === version) startLine = i + 1
    } else {
      endLine = i
      previousVersion = match[1]
      break
    }
  }

  if (startLine < 0) {
    throw new Error(`${sourceName} is missing a "## ${version}" section.`)
  }
  const body = lines.slice(startLine, endLine).join('\n').trim()
  if (body.length === 0) {
    throw new Error(`${sourceName} has an empty "## ${version}" section.`)
  }
  return { body, previousVersion }
}

/**
 * Convert repo-relative markdown links (`[text](docs/foo.md)`) to tag-pinned
 * GitHub blob URLs so links stay clickable inside a GitHub Release body.
 * @param markdown - changelog section body.
 * @param repoUrl - canonical repository HTTPS URL without trailing slash.
 * @param tag - git tag (e.g. `v2.0.2`).
 */
export function rewriteRepoLinks(markdown, repoUrl, tag) {
  return markdown.replace(/\]\(([^)\s]+)\)/g, (full, target) => {
    if (/^(?:https?:\/\/|mailto:|#)/i.test(target)) return full
    const cleaned = target.replace(/^\.\//, '')
    return `](${repoUrl}/blob/${tag}/${cleaned})`
  })
}

/**
 * Compose the complete bilingual GitHub Release announcement markdown.
 * @param input - version metadata and changelog contents.
 */
export function buildReleaseNotes({
  tag: rawTag,
  packageName,
  repoUrl,
  changelogEn,
  changelogZh,
  includeInstallT3 = true,
}) {
  const { version, tag } = normalizeReleaseTag(rawTag)
  const cleanRepoUrl = repoUrl.replace(/\/+$/, '')
  const en = extractChangelogSection(changelogEn, version, 'CHANGELOG.md')
  const zh = extractChangelogSection(changelogZh, version, 'CHANGELOG.zh.md')

  const enBody = rewriteRepoLinks(en.body, cleanRepoUrl, tag)
  const zhBody = rewriteRepoLinks(zh.body, cleanRepoUrl, tag)

  const installLines = [
    `npm install --global ${packageName}@${version}`,
    ...(includeInstallT3 ? ['dsh-acp-interactive install-t3'] : []),
    'dsh-acp-interactive --setup',
  ]

  const footerLinks = [
    ...(en.previousVersion
      ? [`[Full changelog](${cleanRepoUrl}/compare/v${en.previousVersion}...${tag})`]
      : []),
    `[SHA-256 checksums](${cleanRepoUrl}/releases/download/${tag}/SHA256SUMS.txt)`,
  ]

  return [
    `[English setup guide](${cleanRepoUrl}/blob/${tag}/README.md) · `
    + `[中文安装指南](${cleanRepoUrl}/blob/${tag}/README.zh.md) · `
    + `[npm](https://www.npmjs.com/package/${packageName}/v/${version}) · `
    + `[DSH Clawd](${cleanRepoUrl}/releases/download/${tag}/dsh-clawd.json)`,
    '',
    '```sh',
    ...installLines,
    '```',
    '',
    '### What\'s new',
    '',
    enBody,
    '',
    '### 中文说明',
    '',
    zhBody,
    '',
    footerLinks.join(' · '),
    '',
  ].join('\n')
}

async function main() {
  const args = process.argv.slice(2)
  let rawTag
  let outputPath
  let includeInstallT3 = true

  for (let i = 0; i < args.length; i += 1) {
    const token = args[i]
    if (token === '--output' || token === '-o') {
      outputPath = args[++i]
      if (!outputPath) throw new Error('--output requires a file path.')
    } else if (token === '--no-install-t3') {
      includeInstallT3 = false
    } else if (!token.startsWith('-') && rawTag === undefined) {
      rawTag = token
    } else {
      throw new Error(`Unknown argument: ${token}`)
    }
  }

  const manifest = JSON.parse(await readFile(resolve(repositoryRoot, 'package.json'), 'utf8'))
  const repoUrl = manifest.repository?.url?.replace(/^git\+/, '').replace(/\.git$/, '')
  if (!repoUrl) throw new Error('package.json is missing repository.url')
  const [changelogEn, changelogZh] = await Promise.all([
    readFile(resolve(repositoryRoot, 'CHANGELOG.md'), 'utf8'),
    readFile(resolve(repositoryRoot, 'CHANGELOG.zh.md'), 'utf8'),
  ])

  const notes = buildReleaseNotes({
    tag: rawTag ?? `v${manifest.version}`,
    packageName: manifest.name,
    repoUrl,
    changelogEn,
    changelogZh,
    includeInstallT3,
  })

  if (outputPath) {
    await writeFile(resolve(outputPath), notes, 'utf8')
  } else {
    process.stdout.write(notes)
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await main()
}
