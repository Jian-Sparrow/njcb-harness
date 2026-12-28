import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { desktopTargetBuildPaths } from '../scripts/desktop-build-paths.mjs'
import { createElectronBuilderConfig } from '../scripts/electron-builder-config.mjs'
import { uosBuildPlan } from '../scripts/package-uos.ts'

const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }

describe('NJCB UOS desktop', () => {
  it('keeps the activated UOS tree separate from ordinary Linux and Windows builds', () => {
    const env = { DSH_DESKTOP_UOS: '1' }
    const uos = desktopTargetBuildPaths('linux-x64', env)
    const linux = desktopTargetBuildPaths('linux-x64', {})
    expect(uos.root).toBe(join(linux.root, '..', 'uos-amd64'))
    expect(uos.packedDsh).not.toBe(linux.packedDsh)
    expect(uos.runtime).not.toBe(linux.runtime)
    expect(uos.unsignedArtifacts).not.toBe(linux.unsignedArtifacts)
    expect(desktopTargetBuildPaths('win-x64', env)).toEqual(desktopTargetBuildPaths('win-x64', {}))
    expect(desktopTargetBuildPaths('mac-arm64', env)).toEqual(desktopTargetBuildPaths('mac-arm64', {}))
  })

  it('uses a local Linux directory for DEB and excludes the upstream release feed and policy', () => {
    const plan = uosBuildPlan(['deb'], version, 'linux', 'x64', {
      DSH_DESKTOP_AUTO_UPDATE_ENV: 'production', DSH_DESKTOP_MANDATORY_UPDATE_CONFIG: '{}',
      DOWNLOAD_PROD_COS_SECRET_KEY: 'must-not-ship',
    })
    expect(plan.invocation).toMatchObject({ target: { name: 'linux-x64' }, directory: true, unsigned: true })
    expect(plan.version).toBe(version)
    expect(plan.environment.DOWNLOAD_PROD_COS_SECRET_KEY).toBeUndefined()
    const config = createElectronBuilderConfig(plan.environment, 'linux', 'x64')
    expect(config).toMatchObject({
      appId: 'com.njcb.harness', publish: null,
      extraMetadata: { dshDesktopAppId: 'com.njcb.harness', desktopName: 'njcb-harness.desktop' },
      linux: { executableName: 'njcb-harness', category: 'Office', syncDesktopName: true },
    })
    expect(config.extraMetadata).not.toHaveProperty('dshMandatoryUpdatePolicy')
    expect(config.directories.output).toContain('uos-amd64')
    expect(config.extraResources[0]).toMatchObject({ to: 'runtime', filter: ['**/*', '!bin/node.cmd', '!cli/command-path.ps1'] })
    const generic = createElectronBuilderConfig({ ...plan.environment, DSH_DESKTOP_UOS: undefined }, 'linux', 'x64')
    expect(generic.extraResources[0]).not.toHaveProperty('filter')
    expect(generic.extraMetadata).not.toHaveProperty('desktopName')
    const win = createElectronBuilderConfig({
      ...plan.environment, DSH_DESKTOP_TARGET_PLATFORM: 'win32', DSH_DESKTOP_MANDATORY_UPDATE_MODE: 'managed',
    }, 'win32', 'x64')
    expect(win.extraResources[0]).not.toHaveProperty('filter')
    expect(win.extraMetadata).not.toHaveProperty('desktopName')
  })

  it('uses an AppImage for local trials and identifies build checks separately', () => {
    const local = uosBuildPlan(['local'], version, 'linux', 'x64', {})
    expect(local.invocation).toMatchObject({ directory: false, unsigned: true, check: false })
    expect(createElectronBuilderConfig(local.environment, 'linux', 'x64')).toMatchObject({ linux: { target: ['AppImage'] } })
    expect(uosBuildPlan(['check'], '1.0.0', 'linux', 'x64', {}).invocation.check).toBe(true)
  })

  it('passes the requested build version to the packaged application', () => {
    const plan = uosBuildPlan(['deb', '--build-version', '0.3.0-rc.3.20261228.1'], '0.3.0-rc.3', 'linux', 'x64', {})
    expect(plan.environment.DSH_DESKTOP_BUILD_VERSION).toBe('0.3.0-rc.3.20261228.1')
  })

  it('rejects other hosts, foreign versions and release or target overrides', () => {
    expect(() => uosBuildPlan(['deb'], '1.0.0', 'linux', 'arm64', {})).toThrow(/Linux x64/)
    expect(() => uosBuildPlan(['local'], '1.0.0', 'darwin', 'x64', {})).toThrow(/Linux x64/)
    for (const args of [['rpm'], ['deb', '--build-version', '1.0.1'], ['deb', '--dir'], ['deb', 'win-x64'], ['local', '--publish']]) {
      expect(() => uosBuildPlan(args, '1.0.0', 'linux', 'x64', {})).toThrow()
    }
  })

  const debHost = process.platform === 'linux' && process.arch === 'x64' && existsSync('/usr/bin/dpkg-deb')
  it.runIf(debHost)('assembles and extracts an amd64 package using dpkg-deb', () => {
    execFileSync('bash', [join(import.meta.dirname, 'uos-archive.sh')], { stdio: 'inherit' })
  }, 30_000)
})
