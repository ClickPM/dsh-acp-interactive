export function normalizeReleaseTag(raw: string): { version: string; tag: string }
export function extractChangelogSection(
  markdown: string,
  version: string,
  sourceName?: string,
): { body: string; previousVersion: string | undefined }
export function rewriteRepoLinks(markdown: string, repoUrl: string, tag: string): string
export function buildReleaseNotes(input: {
  tag: string
  packageName: string
  repoUrl: string
  changelogEn: string
  changelogZh: string
  includeInstallT3?: boolean
}): string
