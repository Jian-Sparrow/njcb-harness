// Cut an installer-time payload from the full snapshot built from selection-lock.json.
//
// This never re-resolves anything. The full snapshot already carries one exact
// version per package and the tarballs that back them; the installer only needs
// the closure of the handful of plugins it seeds. Slicing rather than fetching
// keeps the installer build hermetic and keeps the seeded versions identical to
// the ones the intranet market serves.
import fs from 'node:fs/promises'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { fileURLToPath, pathToFileURL } from 'node:url'

const source = path.dirname(fileURLToPath(import.meta.url))

/** True when a manifest ships a tarball for the platform the installer targets. */
export function supportsTarget(manifest) {
  const compatible = values => !values || (
    !values.includes('!win32')
    && (!values.some(value => !value.startsWith('!')) || values.includes('win32') || values.includes('any'))
  )
  const cpu = values => !values || (
    !values.includes('!x64')
    && (!values.some(value => !value.startsWith('!')) || values.includes('x64') || values.includes('any'))
  )
  return compatible(manifest.os) && cpu(manifest.cpu)
}

/**
 * Flatten the selection into exact versions the snapshot must contain.
 * Vendored archives have no packument version of their own in selection.json,
 * so their version comes from the snapshot's own flattened selection.
 */
export function selectedSpecs(selection, full) {
  const specs = { ...(selection.plugins ?? {}) }
  for (const [name, relative] of Object.entries(selection.vendor ?? {})) {
    if (Object.hasOwn(specs, name)) {
      throw new Error(`preinstall-selection.json names ${name} twice: remove it from "plugins" or "vendor", not both`)
    }
    const version = full.selection?.plugins?.[name]
    if (typeof version !== 'string') {
      throw new Error(`${name} is vendored from ${relative}, but the full snapshot does not record a version for it; rebuild the full snapshot`)
    }
    specs[name] = version
  }
  for (const [name, version] of Object.entries(specs)) {
    if (full.packages?.[name]?.versions?.[version] === undefined) {
      throw new Error(`${name}@${version} is selected for preinstall but is not in the full snapshot; rebuild the full snapshot`)
    }
  }
  return specs
}

/**
 * Every package name needed to install the selection on Windows x64.
 * Optional dependencies are included even when they are platform-excluded:
 * their metadata is harmless and pnpm will not request their tarballs.
 */
export function dependencyClosure(full, specs) {
  const included = new Set()
  const queue = []
  const include = name => {
    if (included.has(name)) return
    const pack = full.packages?.[name]
    if (pack === undefined) throw new Error(`${name}: required by the preinstall closure but missing from the full snapshot`)
    included.add(name)
    for (const manifest of Object.values(pack.versions)) queue.push(manifest)
  }
  for (const name of Object.keys(specs)) include(name)
  while (queue.length > 0) {
    const manifest = queue.shift()
    const dependencies = { ...(manifest.dependencies ?? {}), ...(manifest.optionalDependencies ?? {}) }
    for (const [name, spec] of Object.entries(dependencies)) {
      // npm aliases resolve through their target package name, which the
      // snapshot already carries as a separate entry.
      if (typeof spec !== 'string' || spec.startsWith('npm:')) continue
      include(name)
    }
  }
  return included
}

/** A registry with the same shape as the full snapshot, reduced to `included`. */
export function reduceRegistry(full, selection, specs, included) {
  const packages = {}
  for (const name of included) packages[name] = full.packages[name]
  const artifacts = {}
  for (const [filename, entry] of Object.entries(full.artifacts ?? {})) {
    if (included.has(entry.name)) artifacts[filename] = entry
  }
  // Refuse a payload pnpm would reject on the intranet: a tarball reference
  // with no matching artifact is a hard failure, not a skipped optional dep.
  for (const pack of Object.values(packages)) {
    for (const manifest of Object.values(pack.versions)) {
      if (!supportsTarget(manifest)) continue
      const tarball = manifest.dist?.tarball
      const filename = typeof tarball === 'string' ? path.posix.basename(tarball) : ''
      if (filename !== '' && !Object.hasOwn(artifacts, filename)) {
        throw new Error(`${manifest.name}@${manifest.version} needs ${filename}, which is not in the full snapshot`)
      }
    }
  }
  const shipped = { ...selection, plugins: { ...specs } }
  delete shipped.vendor
  return { ...full, packages, artifacts, selection: shipped }
}

/** Build the payload directory consumed by the installer. */
export async function buildPayload(snapshotDir, output) {
  const selection = JSON.parse(await fs.readFile(path.join(source, 'preinstall-selection.json'), 'utf8'))
  const full = JSON.parse(await fs.readFile(path.join(snapshotDir, 'registry.json'), 'utf8'))
  const specs = selectedSpecs(selection, full)
  const included = dependencyClosure(full, specs)
  const registry = reduceRegistry(full, selection, specs, included)
  const bytes = Buffer.from(JSON.stringify(registry))
  const hash = createHash('sha256').update(bytes).digest('hex')

  await fs.mkdir(path.join(output, 'tarballs'), { recursive: true })
  await fs.writeFile(path.join(output, 'registry.json'), bytes)
  await fs.writeFile(path.join(output, 'selection.json'), JSON.stringify(registry.selection, null, 2) + '\n')
  await fs.writeFile(path.join(output, 'plugins.txt'), Object.entries(registry.selection.plugins).map(([name, version]) => `${name}@${version}`).join('\r\n') + '\r\n')
  await fs.writeFile(path.join(output, 'preinstall.json'), JSON.stringify({ hash, specs, packages: [...included].sort() }, null, 2) + '\n')
  for (const filename of Object.keys(registry.artifacts)) {
    await fs.copyFile(path.join(snapshotDir, 'tarballs', filename), path.join(output, 'tarballs', filename))
  }
  // serve.mjs resolves tarballs relative to its own directory, so it has to
  // live beside the reduced registry, not beside the full snapshot.
  await fs.copyFile(path.join(snapshotDir, 'serve.mjs'), path.join(output, 'serve.mjs'))
  await fs.copyFile(path.join(source, 'Seed-plugins.ps1'), path.join(output, 'Seed-plugins.ps1'))
  console.log(`Preinstall payload: ${Object.keys(specs).length} plugins, ${included.size} packages, ${Object.keys(registry.artifacts).length} tarballs (${hash.slice(0, 12)})`)
  return { hash, specs, included, registry }
}

const invoked = process.argv[1] !== undefined && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
if (invoked) {
  const argv = process.argv.slice(2)
  if (argv.some(argument => argument.startsWith('--'))) {
    throw new Error(`unknown option; usage: node build-preinstall-payload.mjs [full-snapshot-dir] [output-dir]`)
  }
  const snapshotDir = path.resolve(argv[0] ?? path.join(source, 'offline-output'))
  const output = path.resolve(argv[1] ?? path.join(source, 'preinstall-payload'))
  await buildPayload(snapshotDir, output)
}
