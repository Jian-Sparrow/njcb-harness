/** Committed install icon dimensions and the NJCB mark inside each launcher tile. */
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  APP_ICON_VARIANTS, ICON_OUTPUT_DIRECTORY, MASKABLE_ARTWORK_SCALE, TILE_SOURCE,
  tileDocument,
} from '../scripts/render-app-icons.ts'
import { pngSize } from './png-size.ts'

describe('web install icons', () => {
  it('ships every declared variant at its declared edge', async () => {
    for (const variant of APP_ICON_VARIANTS) {
      expect(pngSize(await readFile(join(ICON_OUTPUT_DIRECTORY, variant.file))))
        .toEqual([variant.size, variant.size])
    }
  })

  it('retains the product SVG and scales only the maskable artwork', async () => {
    const source = await readFile(TILE_SOURCE, 'utf8')
    const artwork = source.slice(source.indexOf('<g '))
    for (const { kind } of APP_ICON_VARIANTS) {
      const tile = tileDocument(source, kind)
      expect(tile).toContain(artwork.trimEnd())
      expect(tile).toContain('viewBox="0 0 108 108"')
      expect(tile.includes(`scale(${MASKABLE_ARTWORK_SCALE})`)).toBe(kind === 'maskable')
      expect(tile.includes('rx="230"')).toBe(kind === 'rounded')
    }
  })

  it('rejects non-PNG bytes and incomplete image headers', () => {
    expect(() => pngSize(Buffer.from('<svg/>'))).toThrow(/PNG IHDR/)
    expect(() => pngSize(Buffer.alloc(33))).toThrow(/PNG IHDR/)
  })

  it('requires an SVG with a scalable viewBox', () => {
    expect(() => tileDocument('')).toThrow(/viewBox/)
    expect(() => tileDocument('<svg></svg>')).toThrow(/viewBox/)
  })
})
