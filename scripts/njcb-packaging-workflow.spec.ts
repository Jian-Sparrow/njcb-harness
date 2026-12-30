import { readFileSync } from 'node:fs'
import yaml from 'js-yaml'
import { expect, it } from 'vitest'

function workflow(platform: 'windows' | 'uos') {
  const file = new URL(`../.github/workflows/njcb-${platform}.yml`, import.meta.url)
  return yaml.load(readFileSync(file, 'utf8')) as {
    name: string
    'run-name': string
    on: Record<string, unknown>
    permissions: Record<string, string>
    jobs: {
      installer: {
        if: string
        'runs-on': string
        steps: Array<{ uses?: string; with?: Record<string, unknown>; run?: string }>
      }
    }
  }
}

it.each(['windows', 'uos'] as const)('%s packages pushes and manual runs from the selected NJCB branch', (platform) => {
  const config = workflow(platform)
  expect(config.name).toBe(platform === 'uos' ? 'njcb harness UOS x64' : 'njcb harness Windows x64')
  expect(config.on).toEqual({ workflow_dispatch: null, push: { branches: ['njcb-main', 'preview'] } })
  expect(config['run-name']).toContain('${{ github.ref_name }}')
  expect(config.jobs.installer.if).toBe(
    "github.event.deleted != true && (github.ref == 'refs/heads/njcb-main' || github.ref == 'refs/heads/preview')",
  )
  expect(config.permissions).toEqual({ contents: 'read' })
  expect(config.jobs.installer['runs-on']).toMatch(platform === 'uos' ? /^ubuntu-/ : /^windows-/)
  const checkout = config.jobs.installer.steps.find(step => step.uses?.startsWith('actions/checkout@'))
  expect(checkout?.with?.['persist-credentials']).toBe(false)
  expect(checkout?.with).not.toHaveProperty('ref')
})

it('distinguishes preview downloads while keeping the Windows main artifact name', () => {
  const { steps } = workflow('windows').jobs.installer
  const upload = steps.find(step => step.uses?.startsWith('actions/upload-artifact@'))
  expect(upload?.with?.name).toBe("njcb-harness-windows-x64${{ github.ref_name == 'preview' && '-preview' || '' }}")
})

it('assembles the DEB from the same versioned UOS build as the trial AppImage', () => {
  const { steps } = workflow('uos').jobs.installer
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
  const { steps } = workflow('uos').jobs.installer
  const uploads = steps.filter(step => step.uses?.startsWith('actions/upload-artifact@'))
  expect(uploads.map(step => step.with?.path)).toEqual([
    '${{ runner.temp }}/njcb-harness-uos-amd64-deb-${{ env.PACKAGE_VERSION }}.zip',
    '${{ runner.temp }}/njcb-harness-uos-amd64-appimage-${{ env.PACKAGE_VERSION }}.zip',
  ])
  for (const upload of uploads) {
    expect(upload.with).toMatchObject({ archive: false, 'if-no-files-found': 'error' })
  }
})
