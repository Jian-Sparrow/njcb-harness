import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildPayload, dependencyClosure, reduceRegistry, selectedSpecs } from './build-preinstall-payload.mjs'

const source = path.dirname(fileURLToPath(import.meta.url))
const full = JSON.parse(await fs.readFile(path.join(source, 'offline-output', 'registry.json'), 'utf8'))
const selection = JSON.parse(await fs.readFile(path.join(source, 'preinstall-selection.json'), 'utf8'))

test('preinstall selection pins exactly the two requested plugins', () => {
  assert.deepEqual(Object.keys(selection.plugins).sort(), ['dsh-univer-office'])
  assert.deepEqual(Object.keys(selection.vendor ?? {}), ['dshmarket'])
  const specs = selectedSpecs(selection, full)
  assert.equal(specs['dsh-univer-office'], '0.4.0')
  assert.equal(specs.dshmarket, '1.73.18-intra.3')
  // Plugins whose feature needs an external service stay in the market.
  for (const excluded of ['billion-context', '@openviking/dsh-memory-plugin']) {
    assert.equal(specs[excluded], undefined)
  }
})

test('the payload closure is self-contained on Windows x64', () => {
  const specs = selectedSpecs(selection, full)
  const included = dependencyClosure(full, specs)
  for (const name of Object.keys(specs)) assert.ok(included.has(name), `${name} missing from closure`)
  const registry = reduceRegistry(full, selection, specs, included)
  assert.deepEqual(Object.keys(registry.selection.plugins).sort(), Object.keys(specs).sort())
  assert.equal(registry.selection.vendor, undefined)
  for (const [filename, entry] of Object.entries(registry.artifacts)) {
    assert.ok(included.has(entry.name), `${filename} is outside the closure`)
  }
  // No dependency may be silently absent from the reduced registry.
  for (const pack of Object.values(registry.packages)) {
    for (const manifest of Object.values(pack.versions)) {
      for (const name of Object.keys(manifest.dependencies ?? {})) {
        assert.ok(Object.hasOwn(registry.packages, name) || name.startsWith('npm:'), `${manifest.name} needs ${name}`)
      }
    }
  }
})

test('buildPayload writes an installable snapshot beside the seed script', async () => {
  const output = await fs.mkdtemp(path.join(os.tmpdir(), 'njcb-preinstall-'))
  try {
    const result = await buildPayload(path.join(source, 'offline-output'), output)
    const written = JSON.parse(await fs.readFile(path.join(output, 'registry.json'), 'utf8'))
    assert.equal(written.selection.plugins.dshmarket, '1.73.18-intra.3')
    assert.equal(Object.keys(written.artifacts).length, Object.keys(result.registry.artifacts).length)
    for (const file of ['serve.mjs', 'Seed-plugins.ps1', 'selection.json', 'plugins.txt', 'preinstall.json']) {
      assert.ok((await fs.stat(path.join(output, file))).isFile(), `${file} not written`)
    }
    assert.match(result.hash, /^[0-9a-f]{64}$/)
  } finally {
    await fs.rm(output, { recursive: true, force: true })
  }
})
