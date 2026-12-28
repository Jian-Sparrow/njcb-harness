/** Build a Linux x64 desktop for distribution through the UOS software center. */
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { satisfies } from 'semver'
import { desktopBuildCommitEnvironment, readDesktopBuildCommit } from './desktop-build-commit.mjs'
import { desktopTargetBuildPaths } from './desktop-build-paths.mjs'
import { DESKTOP_BUILD_VERSION_ENV, validateDesktopBuildVersion } from './desktop-build-version.mjs'
import { localUnsignedPackageEnvironment, validateDesktopPackageEnvironment } from './desktop-package-environment.mjs'
import { requireDesktopToolchain } from './desktop-toolchain-preflight.ts'
import { packageTarget, parseDesktopPackageInvocation } from './package-target.ts'

const desktop = resolve(import.meta.dirname, '..')
const repository = resolve(desktop, '../..')
const assembler = join(desktop, 'packaging/uos/assemble.sh')

/**
 * Resolve the UOS entry point without selecting any feed, release credentials or signing preset.
 * @param argv - Fixed packaging mode followed by the optional full build version.
 * @param product - Version shared by the workspace and desktop.
 * @param platform - Build host OS.
 * @param arch - Build host CPU.
 * @param env - Caller environment before release settings are removed.
 * @returns Linux invocation, version, isolated environment and delivery format.
 */
export function uosBuildPlan(
  argv: readonly string[], product: string, platform: NodeJS.Platform, arch: string, env: NodeJS.ProcessEnv,
): {
  mode: 'deb' | 'local' | 'check'
  invocation: ReturnType<typeof parseDesktopPackageInvocation>
  version: string
  environment: NodeJS.ProcessEnv
} {
  const { values, positionals } = parseArgs({
    args: argv.filter(arg => arg !== '--'),
    options: { 'build-version': { type: 'string' } },
    allowPositionals: true,
  })
  const [mode] = positionals
  if (positionals.length !== 1 || (mode !== 'check' && mode !== 'local' && mode !== 'deb')) {
    throw new Error('UOS packaging requires check, local or deb')
  }
  const invocation = parseDesktopPackageInvocation([
    'linux-x64', '--unsigned', ...(mode === 'check' ? ['--check'] : []), ...(mode === 'deb' ? ['--dir'] : []),
  ], platform, arch)
  const version = validateDesktopBuildVersion(values['build-version'] ?? product, product)
  const environment: NodeJS.ProcessEnv = {
    ...localUnsignedPackageEnvironment(env),
    DSH_DESKTOP_UOS: '1',
    DSH_DESKTOP_APP_ID: 'com.njcb.harness',
    DSH_DESKTOP_TARGET_PLATFORM: 'linux',
    DSH_DESKTOP_TARGET_ARCH: 'x64',
    [DESKTOP_BUILD_VERSION_ENV]: version,
  }
  return { mode, invocation, version, environment }
}

async function main(): Promise<void> {
  const workspace = JSON.parse(readFileSync(join(repository, 'package.json'), 'utf8')) as { version: string; engines: { node: string } }
  const app = JSON.parse(readFileSync(join(desktop, 'package.json'), 'utf8')) as { version: string }
  const { mode, invocation, version, environment } = uosBuildPlan(
    process.argv.slice(2), workspace.version, process.platform, process.arch, process.env,
  )
  if (app.version !== workspace.version) throw new Error('UOS packaging requires matching desktop and workspace versions')
  if (!satisfies(process.version, workspace.engines.node)) throw new Error(`UOS packaging requires Node ${workspace.engines.node}`)
  validateDesktopPackageEnvironment(environment, invocation.target, invocation)
  await requireDesktopToolchain('linux', environment)
  Object.assign(environment, desktopBuildCommitEnvironment(readDesktopBuildCommit(repository)))
  const tools = { cwd: desktop, stdio: 'inherit', env: { PATH: process.env.PATH, LC_ALL: 'C' } } as const
  execFileSync('bash', [assembler, 'check', resolve(dirname(process.execPath), '../include/node')], tools)
  if (invocation.check) {
    console.log(`UOS amd64 build host ready for ${version}. Target-machine checks are separate.`)
    return
  }

  // packageTarget runs both prepared and packaged runtime smoke tests before returning.
  await packageTarget(invocation, environment, undefined)
  const paths = desktopTargetBuildPaths(invocation.target.name, environment)
  const output = join(repository, 'dist/uos-amd64')
  execFileSync('bash', [assembler, mode, paths.unsignedArtifacts, version, output], tools)
}

if (import.meta.main) await main()
