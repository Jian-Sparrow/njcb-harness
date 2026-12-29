import { existsSync, readFileSync } from 'node:fs'
import yaml from 'js-yaml'
import { expect, it } from 'vitest'

function workflow() {
  const file = new URL('../.github/workflows/njcb-uos.yml', import.meta.url)
  expect(existsSync(file), 'The UOS workflow must be discoverable under .github/workflows').toBe(true)
  return yaml.load(readFileSync(file, 'utf8')) as {
    name: string
    on: Record<string, unknown>
    permissions: Record<string, string>
    jobs: { installer: { 'runs-on': string; steps: Array<{ uses?: string; with?: Record<string, unknown>; run?: string }> } }
  }
}

it('keeps the UOS installer manual and read-only on a hosted Linux runner', () => {
  const config = workflow()
  expect(config.name).toBe('njcb harness UOS x64')
  expect(Object.keys(config.on)).toEqual(['workflow_dispatch'])
  expect(config.permissions).toEqual({ contents: 'read' })
  expect(config.jobs.installer['runs-on']).toMatch(/^ubuntu-/)
  const checkout = config.jobs.installer.steps.find(step => step.uses?.startsWith('actions/checkout@'))
  expect(checkout?.with?.['persist-credentials']).toBe(false)
})

it('assembles the DEB from the same versioned UOS build as the trial AppImage', () => {
  const { steps } = workflow().jobs.installer
  const commands = steps.map(step => step.run ?? '').join('\n')
  expect(commands).toContain('pnpm install --frozen-lockfile')
  expect(commands.match(/pnpm run package:desktop:[\w:]+/g)).toEqual([
    'pnpm run package:desktop:uos:x64:check',
    'pnpm run package:desktop:uos:x64:local',
  ])
  expect(commands).toContain('package:desktop:uos:x64:local --build-version "$PACKAGE_VERSION"')
  expect(commands).toContain('apps/desktop/.desktop-build/targets/uos-amd64/unsigned-artifacts')
  expect(commands).toMatch(/packaging\/uos\/assemble\.sh deb .*"\$PACKAGE_VERSION"/)
})

it('offers two separate ZIP downloads and fails if either one is missing', () => {
  const { steps } = workflow().jobs.installer
  const uploads = steps.filter(step => step.uses?.startsWith('actions/upload-artifact@'))
  expect(uploads.map(step => step.with?.path)).toEqual([
    '${{ runner.temp }}/njcb-harness-uos-amd64-deb-${{ env.PACKAGE_VERSION }}.zip',
    '${{ runner.temp }}/njcb-harness-uos-amd64-appimage-${{ env.PACKAGE_VERSION }}.zip',
  ])
  for (const upload of uploads) {
    expect(upload.with).toMatchObject({ archive: false, 'if-no-files-found': 'error' })
  }
})
