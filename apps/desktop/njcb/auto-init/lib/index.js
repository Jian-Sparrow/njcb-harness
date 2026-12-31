/**
 * NJCB Auto Init
 *
 * Runs inside the NJCB Harness desktop-host process after the application is
 * ready. It prepares the company npm and pip registries, asks the application's own
 * PluginManager to install dshmarket, waits for the install and hot reload,
 * and finally adds the offline market configuration to cordis.patch.yml.
 *
 * No third-party modules are used: the plugin can be present before pnpm is
 * run for the first time.
 */

import {
  closeSync,
  copyFileSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { randomBytes, randomUUID } from 'node:crypto'
import { dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

export const name = 'njcb-auto-init'
// Read appReady/pluginManager from ctx after readiness. Deliberately do not
// inject pluginManager: HMR may replace that service while it reloads its own
// configuration, and this initializer must survive that replacement.
export const inject = ['profileContext']

export const DEFAULT_REGISTRY = 'http://132.1.96.62:8861/npm/'
export const DEFAULT_PACKAGE = 'dshmarket'
// Plugin installation is opt-in: the NSIS wizard records the chosen packages,
// while development launches and unattended profiles keep the registry change
// without contacting a plugin feed.
export const DEFAULT_PACKAGES = []
export const DEFAULT_PIP_INDEX_URL = 'http://132.1.96.62:8862/pypi/simple/'
export const DEFAULT_PIP_TRUSTED_HOST = '132.1.96.62'

const STATE_DIRECTORY = '.njcb-auto-init'
const STATE_FILE = 'state.json'
const LOG_FILE = 'auto-init.log'
const RUNTIME_KEY = Symbol.for('njcb-auto-init.runtime.v1')

const PATCH_TEMPLATE = [
  '# Your patch layer for this dsh profile, applied after every bundle layer:',
  '# a top-level YAML array of loader patch entries (id-targeted config',
  '# overrides, disables, and insert lists; `!!js` expressions allowed).',
  '[]',
  '',
].join('\n')

function normalizeOptions(config) {
  const input = config && typeof config === 'object' ? config : {}
  const registry = String(input.registry ?? DEFAULT_REGISTRY).trim()
  if (!/^https?:\/\//i.test(registry)) throw new Error(`njcb-auto-init: invalid registry URL: ${registry}`)
  const requested = input.packages !== undefined
    ? input.packages
    : input.packageName !== undefined ? [input.packageName] : DEFAULT_PACKAGES
  if (!Array.isArray(requested)) throw new Error('njcb-auto-init: packages must be an array')
  const packages = []
  for (const value of requested) {
    const packageName = String(value).trim()
    if (!/^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/i.test(packageName)) {
      throw new Error(`njcb-auto-init: invalid package name: ${packageName}`)
    }
    if (!packages.includes(packageName)) packages.push(packageName)
  }
  // `packageName` is retained for older callers. dshmarket remains the
  // primary package when selected, otherwise the first selected bundle is it.
  const packageName = packages.includes(DEFAULT_PACKAGE) ? DEFAULT_PACKAGE : (packages[0] ?? '')
  return {
    registry,
    packageName,
    packages,
    startDelayMs: Math.max(0, Number(input.startDelayMs ?? 250)),
    settleMs: Math.max(0, Number(input.settleMs ?? 1800)),
    // First-time installs fetch dshmarket and its dependency graph from the
    // company registry; on a slow intranet this can take several minutes.
    activeTimeoutMs: Math.max(1000, Number(input.activeTimeoutMs ?? 300000)),
    pollMs: Math.max(50, Number(input.pollMs ?? 350)),
    // dshmarket uses its own npm registry setting as well as pnpm's .npmrc.
    // Keep that registry inside the intranet unless an operator opts out.
    configureMarket: input.configureMarket !== false,
  }
}

/** Update or append registry= while retaining unrelated npm settings. */
export function ensureNpmrcText(original, registry) {
  if (original === undefined || original === null) return `registry=${registry}\n`
  const bom = original.startsWith('\uFEFF') ? '\uFEFF' : ''
  const body = bom ? original.slice(1) : original
  const eol = body.includes('\r\n') ? '\r\n' : '\n'
  const lines = body.split(/\r?\n/)
  const kept = []
  let replaced = false
  for (const line of lines) {
    if (/^\s*registry\s*=/.test(line)) {
      if (!replaced) kept.push(`registry=${registry}`)
      replaced = true
    } else {
      kept.push(line)
    }
  }
  if (!replaced) {
    kept.push(`registry=${registry}`)
  }
  while (kept.length > 0 && kept[kept.length - 1] === '') kept.pop()
  return `${bom}${kept.join(eol)}${eol}`
}

/** Update or append the company pip settings while retaining unrelated environment values. */
export function ensurePipEnvText(original) {
  const settings = [
    ['PIP_INDEX_URL', DEFAULT_PIP_INDEX_URL],
    ['PIP_TRUSTED_HOST', DEFAULT_PIP_TRUSTED_HOST],
  ]
  if (original === undefined || original === null || original.replace(/^\uFEFF/, '').trim() === '') {
    return `${settings.map(([key, value]) => `${key}=${value}`).join('\n')}\n`
  }
  const bom = original.startsWith('\uFEFF') ? '\uFEFF' : ''
  const body = bom ? original.slice(1) : original
  const eol = body.includes('\r\n') ? '\r\n' : '\n'
  let lines = body.split(/\r?\n/)
  for (const [key, value] of settings) {
    const next = []
    let replaced = false
    for (const line of lines) {
      if (new RegExp(`^\\s*${key}\\s*=`).test(line)) {
        if (!replaced) next.push(`${key}=${value}`)
        replaced = true
      } else {
        next.push(line)
      }
    }
    if (!replaced) next.push(`${key}=${value}`)
    lines = next
  }
  while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  return `${bom}${lines.join(eol)}${eol}`
}

function normalizedLines(text) {
  const bom = text.startsWith('\uFEFF')
  const body = bom ? text.slice(1) : text
  const eol = body.includes('\r\n') ? '\r\n' : '\n'
  let normalized = body.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
  if (normalized.endsWith('\n')) normalized = normalized.slice(0, -1)
  const lines = normalized.length > 0 ? normalized.split('\n') : []
  return { bom, eol, lines }
}

function joinPatchText({ bom, eol, lines }) {
  return `${bom ? '\uFEFF' : ''}${lines.join(eol)}${eol}`
}

function assertAppendablePatch(lines) {
  let seenEntry = false
  for (const line of lines) {
    const trimmed = line.trim()
    const emptyOrComment = trimmed.length === 0 || trimmed.startsWith('#')
    const topEntry = /^-(?:[ \t]|$)/.test(line)
    const continuation = seenEntry && /^[ \t]+/.test(line)
    if (!emptyOrComment && !topEntry && !continuation && trimmed !== '---' && !/^\[\s*\]\s*(?:#.*)?$/.test(trimmed)) {
      throw new Error(`cordis.patch.yml 顶层不是可安全追加的 YAML 列表（遇到：${trimmed}）；未修改该文件。`)
    }
    if (topEntry) seenEntry = true
  }
}

function appendPatchBlock(patch, blockLines) {
  const lines = [...patch.lines]
  if (!lines.some((line) => /^-(?:[ \t]|$)/.test(line) || /^[ \t]+/.test(line))) {
    // Empty document, comments only, or the shipped [] placeholder.
    let placeholder = false
    for (const line of lines) {
      const trimmed = line.trim()
      if (trimmed.length === 0 || trimmed.startsWith('#') || trimmed === '---') continue
      if (!placeholder && /^\[\s*\]\s*(?:#.*)?$/.test(trimmed)) {
        placeholder = true
        continue
      }
      throw new Error(`cordis.patch.yml 顶层不是 YAML 列表（遇到：${trimmed}）；未修改该文件。`)
    }
    for (let index = lines.length - 1; index >= 0; index -= 1) {
      if (/^\s*\[\s*\]\s*(?:#.*)?$/.test(lines[index])) {
        lines.splice(index, 1)
        break
      }
    }
  } else {
    assertAppendablePatch(lines)
  }
  while (lines.length > 0 && lines[lines.length - 1].trim() === '') lines.pop()
  if (lines.length > 0 && lines[lines.length - 1].trim() !== '---') lines.push('')
  lines.push(...blockLines)
  return joinPatchText({ ...patch, lines })
}

/**
 * Ensure the plugin-manager row requests only the company registry. This is
 * the same id-targeted block format the Harness itself uses in its user
 * layer. Unrelated settings in an existing config block are retained.
 */
export function ensurePluginManagerPatchText(original, registry) {
  const patch = normalizedLines(original ?? PATCH_TEMPLATE)
  const lines = patch.lines
  const idPattern = /^-[ \t]+id[ \t]*:[ \t]+["']?plugin-manager["']?[ \t]*(?:#.*)?$/
  const itemPattern = /^-(?:[ \t]|$)/
  const entryStarts = []
  for (let index = 0; index < lines.length; index += 1) {
    if (idPattern.test(lines[index])) entryStarts.push(index)
  }
  // Only the last matching block is authoritative. Remove earlier duplicates
  // so a later run cannot fuse their configs or leave stale registries behind.
  if (entryStarts.length > 1) {
    const remove = new Set()
    for (let duplicate = 0; duplicate < entryStarts.length - 1; duplicate += 1) {
      for (let cursor = entryStarts[duplicate]; cursor < entryStarts[duplicate + 1]; cursor += 1) remove.add(cursor)
    }
    return ensurePluginManagerPatchText(
      joinPatchText({ ...patch, lines: lines.filter((_, index) => !remove.has(index)) }),
      registry,
    )
  }
  const entryStart = entryStarts.length === 0 ? -1 : entryStarts[0]
  const block = [
    '- id: plugin-manager',
    '  config:',
    `    registry: ${registry}`,
    '    fallbackRegistries: []',
  ]
  if (entryStart < 0) return appendPatchBlock(patch, block)

  let nextEntry = lines.length
  for (let index = entryStart + 1; index < lines.length; index += 1) {
    if (itemPattern.test(lines[index])) {
      nextEntry = index
      break
    }
  }
  let bodyEnd = nextEntry
  while (bodyEnd > entryStart + 1 && (/^[ \t]*$/.test(lines[bodyEnd - 1]) || /^[ \t]*#/.test(lines[bodyEnd - 1]))) {
    bodyEnd -= 1
  }

  let propertyIndent = -1
  for (let index = entryStart + 1; index < bodyEnd; index += 1) {
    const line = lines[index]
    if (/^[ \t]*$/.test(line) || /^[ \t]*#/.test(line)) continue
    const indent = line.match(/^[ \t]*/)[0].length
    if (propertyIndent < 0 || indent < propertyIndent) propertyIndent = indent
  }
  if (propertyIndent < 1) propertyIndent = 2

  let configIndex = -1
  for (let index = entryStart + 1; index < bodyEnd; index += 1) {
    const match = lines[index].match(/^([ \t]*)config[ \t]*:(.*)$/)
    if (!match || match[1].length !== propertyIndent) continue
    const tail = match[2].trim()
    if (tail.length > 0 && !tail.startsWith('#') && !/^\{\s*\}(?:\s*#.*)?$/.test(tail) && !/^(?:null|~)(?:\s*#.*)?$/.test(tail)) {
      throw new Error(`现有 plugin-manager.config 不是块格式（${tail}）；为保护已有设置，未修改 cordis.patch.yml。`)
    }
    configIndex = index
    break
  }

  const result = []
  const spaces = (count) => ' '.repeat(count)
  if (configIndex < 0) {
    result.push(...lines.slice(0, entryStart + 1))
    result.push(...lines.slice(entryStart + 1, bodyEnd))
    result.push(`${spaces(propertyIndent)}config:`)
    result.push(`${spaces(propertyIndent + 2)}registry: ${registry}`)
    result.push(`${spaces(propertyIndent + 2)}fallbackRegistries: []`)
    result.push(...lines.slice(bodyEnd))
  } else {
    result.push(...lines.slice(0, configIndex))
    result.push(`${spaces(propertyIndent)}config:`)
    let configEnd = bodyEnd
    for (let index = configIndex + 1; index < bodyEnd; index += 1) {
      const line = lines[index]
      if (/^[ \t]*$/.test(line) || /^[ \t]*#/.test(line)) continue
      if (line.match(/^[ \t]*/)[0].length <= propertyIndent) {
        configEnd = index
        break
      }
    }
    let childIndent = -1
    for (let index = configIndex + 1; index < configEnd; index += 1) {
      const line = lines[index]
      if (/^[ \t]*$/.test(line) || /^[ \t]*#/.test(line)) continue
      const indent = line.match(/^[ \t]*/)[0].length
      if (childIndent < 0 || indent < childIndent) childIndent = indent
    }
    if (childIndent < 0) childIndent = propertyIndent + 2
    if (childIndent <= propertyIndent) throw new Error('无法识别现有 plugin-manager.config 的缩进；未修改 cordis.patch.yml。')
    if (configIndex + 1 < configEnd && /^[ \t]*-/.test(lines[configIndex + 1])) {
      throw new Error('现有 plugin-manager.config 不是键值映射；未修改 cordis.patch.yml。')
    }
    const skip = new Set()
    for (let index = configIndex + 1; index < configEnd; index += 1) {
      const line = lines[index]
      if (/^[ \t]*$/.test(line) || /^[ \t]*#/.test(line)) continue
      const indent = line.match(/^[ \t]*/)[0].length
      if (indent === childIndent && /^[ \t]*(?:registry|fallbackRegistries)[ \t]*:/.test(line)) {
        skip.add(index)
        for (let child = index + 1; child < configEnd; child += 1) {
          const childLine = lines[child]
          if (/^[ \t]*$/.test(childLine) || /^[ \t]*#/.test(childLine)) continue
          const childLevel = childLine.match(/^[ \t]*/)[0].length
          if (childLevel > childIndent || (childLevel === childIndent && /^[ \t]*-/.test(childLine))) skip.add(child)
          else break
        }
      }
    }
    for (let index = configIndex + 1; index < configEnd; index += 1) {
      if (!skip.has(index)) result.push(lines[index])
    }
    result.push(`${spaces(childIndent)}registry: ${registry}`)
    result.push(`${spaces(childIndent)}fallbackRegistries: []`)
    result.push(...lines.slice(configEnd))
  }
  return joinPatchText({ ...patch, lines: result })
}

/**
 * Idempotently place exactly one market entry at the end of the user layer.
 * The literal "True" and exact key order match the company configuration.
 */
export function ensureMarketPatchText(original, registry) {
  const patch = normalizedLines(original ?? PATCH_TEMPLATE)
  const lines = patch.lines
  const idPattern = /^-[ \t]+id[ \t]*:[ \t]+["']?dsh-market["']?[ \t]*(?:#.*)?$/
  const itemPattern = /^-(?:[ \t]|$)/
  const remove = new Set()
  let hadExisting = false
  for (let index = 0; index < lines.length;) {
    if (idPattern.test(lines[index])) {
      hadExisting = true
      let end = index + 1
      while (end < lines.length && !itemPattern.test(lines[end])) end += 1
      for (let cursor = index; cursor < end; cursor += 1) remove.add(cursor)
      index = end
    } else {
      index += 1
    }
  }
  let result = lines.filter((_, index) => !remove.has(index))
  if (remove.size > 0) {
    // Reuse the safe append path, including removal of an emptied [] placeholder.
    const remainder = { ...patch, lines: result }
    const text = appendPatchBlock(remainder, [
      '- id: dsh-market',
      '  name: dshmarket',
      '  config:',
      '    offline: True',
      `    npmRegistry: ${registry}`,
    ])
    return text
  }
  return appendPatchBlock(patch, [
    '- id: dsh-market',
    '  name: dshmarket',
    '  config:',
    '    offline: True',
    `    npmRegistry: ${registry}`,
  ])
}

function atomicWriteFileSync(file, text) {
  const directory = dirname(file)
  mkdirSync(directory, { recursive: true })
  const temp = join(directory, `.${process.pid}.${Date.now()}.${randomBytes(6).toString('hex')}.njcb-auto-init.tmp`)
  let fd
  try {
    fd = openSync(temp, 'wx', 0o600)
    writeFileSync(fd, text, 'utf8')
    fsyncSync(fd)
    closeSync(fd)
    fd = undefined
    renameSync(temp, file)
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd) } catch {}
    }
    try { if (existsSync(temp)) unlinkSync(temp) } catch {}
  }
}

function readOptional(file) {
  try {
    return readFileSync(file, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return undefined
    throw error
  }
}

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

function toIso(now) {
  return new Date(now).toISOString()
}

function createContext(profileDir, options, runtime) {
  const stateDir = join(profileDir, STATE_DIRECTORY)
  const statePath = join(stateDir, STATE_FILE)
  const logPath = join(stateDir, LOG_FILE)
  mkdirSync(stateDir, { recursive: true })
  const envPath = join(dirname(dirname(profileDir)), '.env')
  let backupDir
  const state = {
    schemaVersion: 1,
    ...(runtime.previousState?.attempts ? { attempts: runtime.previousState.attempts } : {}),
    status: 'running',
    registry: options.registry,
    packageName: options.packageName,
    packages: [...options.packages],
    startedAt: toIso(runtime.started),
    updatedAt: toIso(runtime.started),
  }
  const persist = (patch = {}) => {
    Object.assign(state, patch, { updatedAt: toIso(Date.now()) })
    atomicWriteFileSync(statePath, `${JSON.stringify(state, null, 2)}\n`)
  }
  const log = (level, message) => {
    const line = `${toIso(Date.now())} [${level}] ${message}\n`
    try { writeFileSync(logPath, line, { encoding: 'utf8', flag: 'a' }) } catch {}
    if (level === 'error') console.error(`njcb-auto-init: ${message}`)
    else console.log(`njcb-auto-init: ${message}`)
  }
  const backup = (file) => {
    if (!existsSync(file)) return
    if (backupDir === undefined) {
      backupDir = join(stateDir, 'backups', runtime.stamp)
      mkdirSync(backupDir, { recursive: true })
    }
    const target = join(
      backupDir,
      file === join(profileDir, '.npmrc') ? 'npmrc' : file === envPath ? 'dsh.env' : 'cordis.patch.yml',
    )
    if (!existsSync(target)) copyFileSync(file, target)
  }
  return { stateDir, statePath, logPath, state, persist, log, backup }
}

function writeManagedFile(file, transform, context) {
  const original = readOptional(file)
  const desiredText = transform(original)
  if (original === desiredText) return { changed: false }
  if (original !== undefined) context.backup(file)
  // One retry protects against a concurrent HMR/config writer changing the
  // small file between our read and atomic replacement.
  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (readOptional(file) !== original) {
      context.log('info', `检测到 ${file} 被其他进程更新，重新读取后合并。`)
      return writeManagedFile(file, transform, context)
    }
    atomicWriteFileSync(file, desiredText)
    if (readOptional(file) === desiredText) return { changed: true }
  }
  throw new Error(`原子写入后校验失败：${file}`)
}

function installedOnDisk(profileDir, packageName) {
  let manifest
  try { manifest = JSON.parse(readFileSync(join(profileDir, 'package.json'), 'utf8')) } catch { return false }
  const deps = { ...manifest.dependencies, ...manifest.devDependencies, ...manifest.optionalDependencies }
  if (!Object.hasOwn(deps, packageName)) return false
  try {
    const metadata = JSON.parse(readFileSync(join(profileDir, 'node_modules', packageName, 'package.json'), 'utf8'))
    return metadata.name === packageName && typeof metadata.version === 'string'
  } catch {
    return false
  }
}

function selectedBundles(profileDir) {
  try {
    const manifest = JSON.parse(readFileSync(join(profileDir, 'package.json'), 'utf8'))
    return Array.isArray(manifest?.dsh?.profile?.bundles) ? manifest.dsh.profile.bundles : []
  } catch {
    return []
  }
}

/**
 * A completion marker avoids repeating the installation on every launch, but
 * it is not the only evidence: a desktop recovery or a later uninstall may
 * have removed dshmarket or the profile's npm source. Only skip the work when
 * the desired installed state is still present on disk.
 */
function completionStillValid(profileDir, previousState, options) {
  if (previousState?.status !== 'complete') return false
  const packages = options.packages ?? [options.packageName]
  const recorded = Array.isArray(previousState.packages)
    ? previousState.packages
    : previousState.packageName ? [previousState.packageName] : []
  if (previousState.registry !== options.registry || recorded.length !== packages.length || recorded.some((name, index) => name !== packages[index])) return false
  const npmrc = readOptional(join(profileDir, '.npmrc'))
  if (npmrc === undefined || ensureNpmrcText(npmrc, options.registry) !== npmrc) return false
  const envPath = join(dirname(dirname(profileDir)), '.env')
  const env = readOptional(envPath)
  if (env === undefined || ensurePipEnvText(env) !== env) return false
  const patch = readOptional(join(profileDir, 'cordis.patch.yml'))
  if (patch === undefined) return false
  try {
    // The marker is only valid while all three managed outcomes still hold:
    // the app-plugin-manager source, the NPM registry file, and both the
    // dsh-market runtime config and its installed/selected bundle.
    if (ensurePluginManagerPatchText(patch, options.registry) !== patch) return false
    if (packages.includes(DEFAULT_PACKAGE) && ensureMarketPatchText(patch, options.registry) !== patch) return false
  } catch {
    return false
  }
  const bundles = selectedBundles(profileDir)
  return packages.every((name) => installedOnDisk(profileDir, name) && bundles.includes(name))
}

async function waitForManager(ctx, timeoutMs, log) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const manager = ctx.get('pluginManager')
    if (manager && typeof manager.installBundle === 'function') return manager
    await delay(200)
  }
  throw new Error('应用内 pluginManager 服务在等待时间内未就绪。')
}

function isPluginManager(value) {
  return Boolean(value && typeof value.installBundle === 'function')
}

function managerIdentity(value) {
  return value?.[Symbol.for('cordis.original')] ?? value
}

/**
 * The plugin-manager row is itself managed by HMR. Writing its config makes
 * the Host dispose the old manager and create a new one; an install started
 * on the old instance is cancelled and rolled back. Wait until the service
 * identity has changed and stayed stable for a full quiet window before
 * calling installBundle. Looking up pluginManager only after the write is
 * not enough: the old instance remains registered until its watcher fires.
 */
async function waitForReloadedManager(ctx, previous, options, log, recovering = false) {
  const deadline = Date.now() + options.activeTimeoutMs
  const quietMs = Math.max(500, Math.min(options.settleMs, 3000))
  const previousIdentity = managerIdentity(previous)
  let candidate
  let stableSince = Date.now()
  let announced = false
  const firstNotice = recovering
    ? '应用内 plugin-manager 实例在安装期间被释放，等待 Host 提供新的稳定实例后重试。'
    : '检测到 Host 已热重载 plugin-manager 实例，等待新实例稳定。'
  const stableNotice = recovering
    ? '新的 plugin-manager 实例已稳定，重试应用内安装。'
    : 'plugin-manager 新实例已稳定，继续使用该实例安装 dshmarket。'
  while (Date.now() < deadline) {
    let current
    try {
      current = ctx.get('pluginManager')
    } catch {
      current = undefined
    }
    // ctx.get() returns a fresh context-tracing proxy on every call. Compare
    // Cordis' underlying service instance instead of the wrapper identity.
    const identity = managerIdentity(current)
    if (identity !== candidate) {
      candidate = identity
      stableSince = Date.now()
      if (isPluginManager(current) && identity !== previousIdentity) {
        if (!announced) log('info', firstNotice)
        announced = true
      }
    }
    if (announced && isPluginManager(current) && identity === candidate && Date.now() - stableSince >= quietMs) {
      log('info', stableNotice)
      return current
    }
    await delay(Math.min(100, options.pollMs))
  }
  throw new Error(recovering
    ? '安装期间 plugin-manager 实例被释放，但等待 Host 提供新的稳定实例超时。'
    : '已写入 plugin-manager 配置，但等待 Host 热重载出稳定实例超时；未在可能被销毁的旧实例上启动安装。')
}

function isManagerDisposed(error) {
  return error?.code === 'PLUGIN_MANAGER_UNAVAILABLE'
    || /the manager is disposed|retry after the Host reloads it/i.test(String(error?.message ?? error ?? ''))
}

/**
 * HMR can reconcile the profile more than once around startup. A manager
 * created by an earlier reconciliation may pass the quiet-window check and
 * then be disposed just as installBundle begins. The manager itself reports
 * `cancelled` (or PLUGIN_MANAGER_UNAVAILABLE) in that case. Wait for the next
 * stable instance and retry within the same bounded initialization window;
 * never treat a disposed manager as a reason to leave the one-shot setup
 * half-finished for a later launch.
 */
async function installBundleReliably(ctx, initialManager, options, log, requestId, packageName = options.packageName) {
  const deadline = Date.now() + options.activeTimeoutMs
  let manager = initialManager
  let attempts = 0
  while (Date.now() < deadline) {
    attempts += 1
    try {
      if (!isPluginManager(manager)) {
        manager = await waitForManager(ctx, Math.max(1, deadline - Date.now()), log)
      }
      const result = await manager.installBundle(packageName, { registry: options.registry, requestId })
      if (result?.application !== 'cancelled') return { manager, result, attempts }
      log('warn', `installBundle 被取消（通常为 plugin-manager 热重载释放了实例），准备等待稳定实例后重试；第 ${attempts} 次尝试。`)
    } catch (error) {
      if (!isManagerDisposed(error)) throw error
      log('warn', `installBundle 遇到已释放的 plugin-manager 实例，准备等待稳定实例后重试；第 ${attempts} 次尝试。`)
    }
    if (Date.now() >= deadline) throw new Error('plugin-manager 热重载导致安装多次取消，在等待预算内未完成。')
    manager = await waitForReloadedManager(ctx, manager, options, log, true)
  }
  throw new Error('plugin-manager 热重载导致安装多次取消，在等待预算内未完成。')
}

async function waitForMarketActive(ctx, packageName, timeoutMs, pollMs, log) {
  const deadline = Date.now() + timeoutMs
  let lastDiagnostic = ''
  while (Date.now() < deadline) {
    let manager
    try { manager = ctx.get('pluginManager') } catch {}
    // listPlugins() projects the live Loader fibers (fiberPhase, enabled,
    // diagnostic, entryId). listBundles() only reports the declared patch rows
    // and does not carry a fiber state, so it cannot prove activation itself.
    if (manager && typeof manager.listPlugins === 'function') {
      try {
        const plugins = await manager.listPlugins()
        const rows = plugins.filter((entry) => entry.moduleName === packageName || entry.moduleName === 'dsh-market')
        const active = rows.find((entry) => entry.enabled !== false && entry.fiberPhase === 'active')
        if (active) {
          let bundle
          if (typeof manager.listBundles === 'function') {
            try {
              const bundles = await manager.listBundles({ names: [packageName] })
              bundle = Array.isArray(bundles) ? bundles[0] : undefined
            } catch {}
          }
          if (!bundle || bundle.error === undefined) {
            return { bundle, rows: [active], entryId: active.entryId ?? null }
          }
          const bundleError = describeFailure(bundle.error)
          if (`bundle error: ${bundleError}` !== lastDiagnostic) {
            lastDiagnostic = `bundle error: ${bundleError}`
            log('info', `等待 ${packageName} 激活：${lastDiagnostic}`)
          }
        } else {
          const details = rows.length > 0
            ? rows.map((entry) => `${entry.moduleName}=${entry.fiberPhase ?? 'missing'}${entry.enabled === false ? '(disabled)' : ''}${entry.diagnostic ? `(${entry.diagnostic})` : ''}`).join('; ')
            : `未发现 ${packageName} 运行行`
          if (details !== lastDiagnostic) {
            lastDiagnostic = details
            log('info', `等待 ${packageName} 激活：${details}`)
          }
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        if (message !== lastDiagnostic) {
          lastDiagnostic = message
          log('info', `读取 ${packageName} 运行状态：${message}`)
        }
      }
    }
    await delay(pollMs)
  }
  throw new Error(`${packageName} 在等待时间内未进入 active 状态${lastDiagnostic ? `：${lastDiagnostic}` : ''}`)
}

function summarizeInstall(result) {
  if (!result || typeof result !== 'object') return { application: 'unknown' }
  const summary = {}
  for (const key of ['application', 'stage', 'changed', 'bundle', 'version', 'target', 'registries', 'restartReason', 'warnings', 'pendingBuilds']) {
    if (result[key] !== undefined) summary[key] = result[key]
  }
  if (result.error !== undefined) {
    summary.error = result.error instanceof Error
      ? { name: result.error.name, message: result.error.message, ...(result.error.code ? { code: result.error.code } : {}) }
      : result.error
  }
  return summary
}

function describeFailure(error) {
  if (error === undefined || error === null) return ''
  if (typeof error === 'string') return error
  if (error instanceof Error) return error.message
  return error.message ?? error.diagnostic ?? error.code ?? JSON.stringify(error)
}

async function runInitialization(ctx, profileDir, options, runtime, context) {
  const started = runtime.started
  const { state, persist, log, backup, stateDir, statePath, logPath } = context
  const npmrcPath = join(profileDir, '.npmrc')
  const envPath = join(dirname(dirname(profileDir)), '.env')
  const patchPath = join(profileDir, 'cordis.patch.yml')
  let stage = 'prepare'
  try {
    log('info', `开始一次性初始化；profile=${profileDir}；registry=${options.registry}；packages=${options.packages.join(', ') || '(none)'}`)
    persist()

    stage = 'npmrc'
    const npmrcChanged = writeManagedFile(npmrcPath, (text) => ensureNpmrcText(text, options.registry), context).changed
    log('info', npmrcChanged ? `已原子写入 ${npmrcPath}` : `.npmrc 已符合目标，无需改写`)
    persist({ stages: { npmrc: npmrcChanged ? 'written' : 'unchanged' } })

    stage = 'pip-config'
    const envChanged = writeManagedFile(envPath, ensurePipEnvText, context).changed
    log('info', envChanged ? `已原子写入 ${envPath}` : `.dsh/.env 内网 pip 源已符合目标，无需改写`)
    persist({ stages: { ...state.stages, pipConfig: envChanged ? 'written' : 'unchanged' } })

    stage = 'plugin-manager-config'
    if (readOptional(patchPath) === undefined) throw new Error(`找不到 desktop profile 的 cordis.patch.yml：${patchPath}`)
    let previousManager
    try { previousManager = ctx.get('pluginManager') } catch {}
    const managerChanged = writeManagedFile(
      patchPath,
      (text) => ensurePluginManagerPatchText(text, options.registry),
      context,
    ).changed
    log('info', managerChanged ? '已原子写入 plugin-manager 内网源配置，等待 HMR 处理配置变化。' : 'plugin-manager 内网源配置已就绪。')
    persist({ stages: { ...state.stages, pluginManagerConfig: managerChanged ? 'written' : 'unchanged' } })

    // If the config was already in place, do not force a reload. Otherwise
    // wait for the replacement instance so an HMR disposal cannot cancel an
    // in-flight pnpm installation.
    const managerBeforeReconcile = managerChanged
      ? await waitForReloadedManager(ctx, previousManager, options, log)
      : previousManager
    let manager = isPluginManager(managerBeforeReconcile)
      ? managerBeforeReconcile
      : await waitForManager(ctx, options.activeTimeoutMs, log)

    // Install each bundle selected in the installer through the application's
    // own plugin manager and company registry. Installs are sequential because
    // each successful bundle can reload the Host and replace pluginManager.
    let installSummary
    for (const packageName of options.packages) {
      stage = 'install'
      let installedNow = installedOnDisk(profileDir, packageName)
      if (!installedNow) {
        log('info', `通过应用内 pluginManager.installBundle('${packageName}') 安装，指定 registry=${options.registry}`)
        const requestId = `njcb-auto-init-${randomUUID()}`
        persist({ stages: { ...state.stages, [`install:${packageName}`]: 'installing' }, currentPackage: packageName, requestId })
        const installed = await installBundleReliably(ctx, manager, options, log, requestId, packageName)
        manager = installed.manager
        const result = installed.result
        installSummary = summarizeInstall(result)
        installSummary.attempts = installed.attempts
        persist({ install: installSummary, installs: { ...(state.installs ?? {}), [packageName]: installSummary } })
        log('info', `installBundle('${packageName}') 返回：application=${result?.application}; stage=${result?.stage}; version=${result?.version ?? 'unknown'}; changed=${result?.changed}; attempts=${installed.attempts}`)
        if (result?.application !== 'applied') {
          const reason = describeFailure(result?.error) || result?.restartReason || result?.application || 'unknown result'
          const error = new Error(`${packageName} 安装/激活未完成（application=${result?.application}，stage=${result?.stage}）：${reason}`)
          error.stage = result?.stage ?? 'install'
          error.details = installSummary
          throw error
        }
        installedNow = installedOnDisk(profileDir, packageName)
        if (!installedNow) throw new Error(`installBundle('${packageName}') 返回 applied，但 profile 依赖或 node_modules 包元数据校验失败。`)
      } else {
        log('info', `${packageName} 已在 profile 中安装，跳过重复安装。`)
        installSummary = { application: 'already-installed', bundle: packageName }
        persist({ install: installSummary, installs: { ...(state.installs ?? {}), [packageName]: installSummary } })
      }

      if (!selectedBundles(profileDir).includes(packageName)) {
        stage = 'enable'
        if (typeof manager.setBundleEnabled !== 'function') throw new Error(`${packageName} 已安装但未在 bundles 中启用，且当前 PluginManager 不支持 setBundleEnabled。`)
        log('info', `在 profile bundles 中启用 ${packageName}`)
        const enabled = await manager.setBundleEnabled(packageName, true)
        persist({ enable: summarizeInstall(enabled) })
        if (enabled?.application !== 'applied' || enabled?.restartReason || enabled?.error) {
          const error = new Error(`${packageName} 已安装但启用未完成：${describeFailure(enabled?.error) || enabled?.restartReason || enabled?.application || 'unknown'}`)
          error.stage = 'enable'
          error.details = summarizeInstall(enabled)
          throw error
        }
      }
      persist({ stages: { ...state.stages, [`install:${packageName}`]: 'applied' } })
      // A successful install publishes and reloads. Re-read the service before
      // the next package so a later call never targets a disposed instance.
      try { manager = ctx.get('pluginManager') ?? manager } catch {}
    }

    if (options.configureMarket === true && options.packages.includes(DEFAULT_PACKAGE)) {
      stage = 'market-config'
      // The marker is written only after the installed bundle is actually active.
      await waitForMarketActive(ctx, DEFAULT_PACKAGE, options.activeTimeoutMs, options.pollMs, log)
      // The installation itself performs a Host reload. Re-read the service
      // after activation so the reload request below never targets a manager
      // instance that a concurrent HMR reconciliation has already replaced.
      try { manager = ctx.get('pluginManager') ?? manager } catch {}
      log('info', `${DEFAULT_PACKAGE} 安装后已进入 active 状态；开始写入离线市场配置。`)
      persist({ stages: { ...state.stages, install: 'applied', activation: 'active' } })

      if (readOptional(patchPath) === undefined) throw new Error(`cordis.patch.yml 在安装期间消失：${patchPath}`)
      const marketChanged = writeManagedFile(
        patchPath,
        (text) => ensureMarketPatchText(text, options.registry),
        context,
      ).changed
      log('info', marketChanged ? '已原子追加 dsh-market 离线配置，等待 HMR 重载结果。' : 'dsh-market 离线配置已存在，等待运行态确认。')

      stage = 'market-reload'
      let reloadResult = { warnings: [] }
      if (typeof manager.configure === 'function' && typeof manager.reload === 'function') {
        reloadResult = await manager.configure(() => manager.reload(['dsh-market']))
        const safeReload = {}
        for (const key of ['warnings', 'restartReason']) if (reloadResult?.[key] !== undefined) safeReload[key] = reloadResult[key]
        persist({ reload: safeReload })
        if (reloadResult?.restartReason) {
          const error = new Error(`dsh-market 配置已写入，但运行态要求重启：${reloadResult.restartReason}`)
          error.stage = 'market-reload'
          error.details = safeReload
          throw error
        }
        log('info', 'HMR reload 未返回 restartReason；继续确认 dsh-market 插件纤维状态。')
      }
      const activeMarket = await waitForMarketActive(ctx, DEFAULT_PACKAGE, options.activeTimeoutMs, options.pollMs, log)
      if (activeMarket.bundle?.error) throw new Error(`dsh-market 处于 active 但 bundle 带诊断：${activeMarket.bundle.error.message ?? JSON.stringify(activeMarket.bundle.error)}`)

      persist({
        status: 'complete',
        completedAt: toIso(Date.now()),
        stages: { ...state.stages, marketConfig: marketChanged ? 'written' : 'unchanged', marketReload: 'applied' },
        activeEntryId: activeMarket.entryId ?? null,
      })
      log('info', `初始化完成：${options.packages.join(', ')} 已安装，离线市场配置已生效。状态文件=${statePath}`)
    } else {
      if (options.packages.length === 0) log('info', '插件清单为空：仅保留官方插件源配置，不安装额外插件。')
      persist({ status: 'complete', completedAt: toIso(Date.now()) })
      log('info', `初始化完成：${options.packages.join(', ') || '未选择插件'} 已安装。状态文件=${statePath}`)
    }
    return true
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    persist({
      status: 'failed',
      failedStage: error?.stage ?? stage,
      stages: { ...state.stages, [stage === 'prepare' ? 'prepare' : stage]: 'failed' },
      lastError: { message, details: error?.details ?? null },
    })
    log('error', `初始化失败（stage=${error?.stage ?? stage}）：${message}。下次启动将自动重试；日志=${logPath}`)
    return false
  }
}

export function apply(ctx, rawConfig = {}) {
  const profileContext = ctx.get('profileContext')
  if (!profileContext || typeof profileContext.dir !== 'string' || profileContext.dir.length === 0) {
    console.error('njcb-auto-init: profileContext.dir is unavailable; initialization skipped.')
    return
  }
  let options
  try {
    options = normalizeOptions(rawConfig)
  } catch (error) {
    console.error(`njcb-auto-init: ${error instanceof Error ? error.message : String(error)}`)
    return
  }
  const profileDir = profileContext.dir
  // The native installer writes the wizard choices before first launch. Read
  // them after the profile exists; rawConfig remains the fallback for manual
  // installations and older profiles without a selection file.
  try {
    const selectionPath = join(profileDir, STATE_DIRECTORY, 'installer-selection.json')
    if (existsSync(selectionPath)) {
      const selection = JSON.parse(readFileSync(selectionPath, 'utf8').replace(/^\uFEFF/, ''))
      if (!selection || typeof selection !== 'object' || !Array.isArray(selection.packages)) {
        throw new Error('installer-selection.json 缺少 packages 数组')
      }
      options = normalizeOptions({
        ...rawConfig,
        registry: typeof selection.registry === 'string' ? selection.registry : rawConfig.registry,
        packages: selection.packages,
      })
      console.log(`njcb-auto-init: loaded installer selection (${options.packages.join(', ') || 'no plugins'}).`)
    }
  } catch (error) {
    console.error(`njcb-auto-init: ignored invalid installer selection: ${error instanceof Error ? error.message : String(error)}`)
  }
  const runtime = (globalThis[RUNTIME_KEY] ??= { active: new Set() })
  let stopped = false
  let timer
  let off = () => {}
  const schedule = () => {
    if (stopped) return
    timer = setTimeout(async () => {
      if (stopped || runtime.active.has(profileDir)) return
      runtime.active.add(profileDir)
      try {
        const previousState = readJson(join(profileDir, STATE_DIRECTORY, STATE_FILE))
        if (completionStillValid(profileDir, previousState, options)) {
          const context = createContext(profileDir, options, { started: Date.now(), stamp: `${Date.now()}-complete`, previousState })
          context.log('info', '一次性初始化已完成，直接跳过。')
          return
        }
        if (previousState?.status === 'complete') {
          const context = createContext(profileDir, options, { started: Date.now(), stamp: `${Date.now()}-recheck`, previousState })
          context.log('info', '检测到已记录完成，但当前 .npmrc、.dsh/.env 或 dshmarket 安装状态不完整；进入幂等修复检查。')
        }
        const started = Date.now()
        const context = createContext(profileDir, options, {
          started,
          stamp: `${new Date(started).toISOString().replace(/[:.]/g, '-')}-${randomBytes(3).toString('hex')}`,
          previousState,
        })
        await runInitialization(ctx, profileDir, options, { started }, context)
      } catch (error) {
        console.error(`njcb-auto-init: unexpected initialization error: ${error instanceof Error ? error.stack ?? error.message : String(error)}`)
      } finally {
        runtime.active.delete(profileDir)
      }
    }, options.startDelayMs)
    timer.unref?.()
  }

  const appReady = ctx.get('appReady')
  if (appReady && typeof appReady.onReady === 'function') {
    off = appReady.onReady(schedule)
  } else {
    // rc4 Host has no appReady service. The initializer waits for the manager
    // and uses the Host's own lock instead of gating on an optional service.
    schedule()
  }
  ctx.effect(() => () => {
    stopped = true
    if (timer !== undefined) clearTimeout(timer)
    if (typeof off === 'function') off()
  }, 'njcb-auto-init: lifecycle')
}

export const _internals = {
  normalizeOptions,
  ensurePipEnvText,
  installedOnDisk,
  completionStillValid,
  summarizeInstall,
  installBundleReliably,
  isManagerDisposed,
  atomicWriteFileSync,
  STATE_DIRECTORY,
  STATE_FILE,
  LOG_FILE,
  PATCH_TEMPLATE,
}
