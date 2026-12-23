import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it } from 'vitest'
import {
  buildReleaseNotes,
  extractChangelogSection,
  normalizeReleaseTag,
  rewriteRepoLinks,
} from '../scripts/build-release-notes.mjs'

const execFileAsync = promisify(execFile)
const SCRIPT_PATH = resolve('scripts/build-release-notes.mjs')
const roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

describe('GitHub Release notes builder', () => {
  it('normalizes tags and rejects invalid version inputs', () => {
    expect(normalizeReleaseTag('v2.0.2')).toEqual({ version: '2.0.2', tag: 'v2.0.2' })
    expect(normalizeReleaseTag('2.0.2-rc.1')).toEqual({ version: '2.0.2-rc.1', tag: 'v2.0.2-rc.1' })
    expect(() => normalizeReleaseTag('latest')).toThrow(/Invalid release tag/)
  })

  it('extracts exact changelog sections and fails loudly when missing or empty', () => {
    const sample = [
      '# Changelog',
      '',
      '## 2.0.2',
      '',
      '- Added feature A.',
      '',
      '## 2.0.1',
      '',
      '- Prior fix.',
    ].join('\n')
    expect(extractChangelogSection(sample, '2.0.2', 'CHANGELOG.md')).toEqual({
      body: '- Added feature A.',
      previousVersion: '2.0.1',
    })
    expect(extractChangelogSection(sample, '2.0.1', 'CHANGELOG.md')).toEqual({
      body: '- Prior fix.',
      previousVersion: undefined,
    })
    expect(() => extractChangelogSection(sample, '9.9.9', 'CHANGELOG.md'))
      .toThrow(/CHANGELOG\.md is missing a "## 9\.9\.9" section/)
    expect(() => extractChangelogSection('# Changelog\n\n## 2.0.2\n\n## 2.0.1\n\n- Old', '2.0.2', 'CHANGELOG.md'))
      .toThrow(/empty "## 2\.0\.2" section/)
  })

  it('rewrites repo-relative links to tag-pinned GitHub blob URLs while keeping external and anchor links intact', () => {
    const rewritten = rewriteRepoLinks(
      'See [Note](docs/agent-notes/note.md), [Local](./README.md), [Ext](https://example.com), and [Anchor](#top).',
      'https://github.com/ClickPM/dsh-acp-interactive',
      'v2.0.2',
    )
    expect(rewritten).toBe(
      'See [Note](https://github.com/ClickPM/dsh-acp-interactive/blob/v2.0.2/docs/agent-notes/note.md), '
      + '[Local](https://github.com/ClickPM/dsh-acp-interactive/blob/v2.0.2/README.md), '
      + '[Ext](https://example.com), and [Anchor](#top).',
    )
  })

  it('builds complete bilingual release notes for the current package version via CLI', async () => {
    const manifest = JSON.parse(await readFile(resolve('package.json'), 'utf8')) as { version: string }
    const root = await mkdtemp(join(tmpdir(), 'dsh-release-notes-'))
    roots.push(root)
    const outPath = join(root, 'release-notes.md')

    await execFileAsync(process.execPath, [SCRIPT_PATH, `v${manifest.version}`, '--output', outPath])
    const generated = await readFile(outPath, 'utf8')
    expect(generated).toContain(`deepseekharness-acp-interactive@${manifest.version}`)
    expect(generated).toContain('dsh-acp-interactive install-t3')
    expect(generated).toContain("### What's new")
    expect(generated).toContain('### 中文说明')
    expect(generated).toContain(`/releases/download/v${manifest.version}/SHA256SUMS.txt`)
    expect(generated).not.toMatch(/\]\(docs\//)

    const builtWithoutInstallT3 = buildReleaseNotes({
      tag: 'v2.0.1',
      packageName: 'deepseekharness-acp-interactive',
      repoUrl: 'https://github.com/ClickPM/dsh-acp-interactive/',
      changelogEn: '## 2.0.1\n\nEnglish notes.',
      changelogZh: '## 2.0.1\n\n中文说明。',
      includeInstallT3: false,
    })
    expect(builtWithoutInstallT3).not.toContain('install-t3')
    expect(builtWithoutInstallT3).toContain('English notes.')
    expect(builtWithoutInstallT3).toContain('中文说明。')
  })
})
