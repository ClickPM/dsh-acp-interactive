import { createRequire } from 'node:module'
import { describe, expect, it } from 'vitest'

const require = createRequire(import.meta.url)
const { id: instanceId } = require('../registry/agent.json')
const theme = require('deepseekharness-acp-interactive/integrations/t3/dsh-clawd.json')
const css: string = theme.css

describe('bundled DSH Clawd theme', () => {
  it('uses the registry ID to replace only our model picker fallback', () => {
    // T3 has no instance ID on the composer icon. Accent colors and generated
    // display-name aliases cannot uniquely identify a local command.
    const selectors = Array.from(
      css.matchAll(/(?:^|[{}])([^{}]+)\{[^{}]*var\(--dsh-whale\)/g),
      match => match[1]!.trim(),
    )
    expect(selectors).toEqual([
      `[data-model-picker-sidebar] [data-model-picker-provider="${instanceId}"] [data-slot="acp-icon-fallback"]`,
    ])
    expect(css).not.toContain('data-provider-accent-color')
  })

  it('keeps both palettes and the particle effects available offline', () => {
    expect(theme).toMatchObject({
      version: 1, id: 'dsh-clawd', appearance: 'dark', variants: { light: expect.any(Object) },
    })
    expect(css).toContain('Copyright (c) 2026 rohit3a')
    expect(css).toContain('@keyframes eff-particle-flow')
    expect(css).toContain('@keyframes eff-thumb-burst')
    expect(css).toContain('data-effort-level*="persist" i')
    expect(css).toMatch(/prefers-reduced-motion:\s*reduce[^}]*--eff-pt-dust:\s*none/)
    const urls = Array.from(css.matchAll(/url\(([^)]+)\)/g), match => match[1])
    expect(urls).toHaveLength(7)
    for (const url of urls) expect(url).toMatch(/^"data:image\/svg\+xml;base64,[\w+/]+=*"$/)
  })

  it('supports the T3 Code 0.1.16 popover viewport wrapper and horizontal rail add-provider slot', () => {
    expect(css).toContain('[data-slot=popover-popup] div:has(>div>[data-model-picker-effort]){width:100%!important;')
    expect(css).not.toContain('[data-slot=popover-popup]>div:has(>div>[data-model-picker-effort])')
    expect(css).toContain('flex-direction:row!important;align-items:center!important;border-bottom:1px solid var(--line);&>div:first-child{')
    expect(css).toContain('&>div:last-child:not(:first-child){')
    expect(css).toContain('width:max-content;min-width:100%;')
    expect(css).toContain('& [data-model-picker-provider=favorites]+div{')
  })
})
