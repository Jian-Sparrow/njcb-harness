/**
 * Render the NJCB mark on white launcher tiles. Generic launchers use rounded
 * corners. Apple and maskable icons let the system apply the outer mask.
 *
 * The committed PNGs are the output; rerun
 * `pnpm --filter @deepseek-ai/dsh-web-frontend run render:app-icons` after the
 * tile artwork changes.
 * @module render-app-icons
 */

import { readFile, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/** Square logo shared with the desktop application. */
export const TILE_SOURCE = fileURLToPath(new URL('../../desktop/resources/icon.svg', import.meta.url))

/** Directory the generated PNGs are committed to. */
export const ICON_OUTPUT_DIRECTORY = fileURLToPath(new URL('../public/', import.meta.url))

/** Tile edge in source units; every render density is expressed against it. */
const TILE_EDGE = 1024

/** Radius of the rounded launcher tile, in tile units. */
const TILE_CORNER_RADIUS = 230

/** Density at which the source's own 1:1 scale renders. */
const SOURCE_DENSITY = 72

/** Samples per output pixel along each axis before reduction. */
const RENDER_SCALE = 4

/** The mark reaches 0.48 of its width from the centre. Shrink it to fit the safe radius. */
export const MASKABLE_ARTWORK_SCALE = 0.82

/** Radius a platform mask is guaranteed to show, as a fraction of the icon edge. */
export const MASKABLE_SAFE_RADIUS_RATIO = 0.4

/** One committed install icon: the manifest or link member it serves and its edge in pixels. */
export interface AppIconVariant {
  /** File name inside `public/`. */
  readonly file: string
  /** Square edge in pixels. */
  readonly size: number
  /** Target rendering; `tile` is an opaque square for system masking. */
  readonly kind: 'rounded' | 'tile' | 'maskable'
}

/**
 * Install icons the Web application ships. Chrome requires the 192px and 512px
 * raster pair to offer installation. Platforms that apply their own masks
 * receive a separate opaque maskable icon; Safari prefers the linked Apple touch icon.
 */
export const APP_ICON_VARIANTS: readonly AppIconVariant[] = [
  { file: 'icon-192.png', size: 192, kind: 'rounded' },
  { file: 'icon-512.png', size: 512, kind: 'rounded' },
  { file: 'icon-maskable-512.png', size: 512, kind: 'maskable' },
  { file: 'apple-touch-icon.png', size: 180, kind: 'tile' },
]

/**
 * Place the product SVG on a white tile, keeping its viewBox and internal references intact.
 * @param source - complete desktop SVG.
 * @param kind - launcher treatment, defaulting to an opaque square.
 * @returns A square SVG sized for rasterization.
 */
export function tileDocument(source: string, kind: AppIconVariant['kind'] = 'tile'): string {
  const logo = source.trim()
  const root = /^<svg\b[^>]*\bviewBox="[^"]+"[^>]*>/u.exec(logo)
  if (!root) throw new Error('app icons: expected an SVG with a viewBox')
  // Nested SVGs default to the enclosing viewport when the intrinsic dimensions are omitted.
  const artwork = root[0].replace(/\s(?:width|height)="[^"]*"/gu, '') + logo.slice(root[0].length)
  const center = TILE_EDGE / 2
  const radius = kind === 'rounded' ? TILE_CORNER_RADIUS : 0
  const transform = kind === 'maskable'
    ? `translate(${center} ${center}) scale(${MASKABLE_ARTWORK_SCALE}) translate(-${center} -${center})`
    : ''
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${TILE_EDGE}" height="${TILE_EDGE}">`
    + `<rect width="100%" height="100%" rx="${radius}" fill="white"/>`
    + `<g transform="${transform}">${artwork}</g></svg>`
}

/**
 * Rasterize one rewritten document at a square edge.
 * @param document - output of {@link tileDocument}.
 * @param size - square edge in pixels.
 * @returns the PNG bytes.
 */
async function renderPng(document: string, size: number): Promise<Buffer> {
  const { default: sharp } = await import('sharp')
  const renderSize = Math.max(TILE_EDGE, size * RENDER_SCALE)
  // Supersample the curves before downsampling to the final edge.
  const raster = await sharp(Buffer.from(document), { density: SOURCE_DENSITY * renderSize / TILE_EDGE })
    .png()
    .toBuffer()
  return sharp(raster)
    .resize(size, size, { kernel: 'lanczos3' })
    .png()
    .toBuffer()
}

/**
 * Render every install icon from the tile source.
 * @param source - complete `icon.svg` document.
 * @returns one PNG per {@link APP_ICON_VARIANTS} entry, in declaration order.
 */
export async function renderAppIcons(source: string): Promise<readonly { variant: AppIconVariant; png: Buffer }[]> {
  return Promise.all(APP_ICON_VARIANTS.map(async variant => ({
    variant,
    png: await renderPng(
      tileDocument(source, variant.kind),
      variant.size,
    ),
  })))
}

async function main(): Promise<void> {
  const icons = await renderAppIcons(await readFile(TILE_SOURCE, 'utf8'))
  await Promise.all(icons.map(async ({ variant, png }) => {
    await writeFile(resolve(ICON_OUTPUT_DIRECTORY, variant.file), png)
  }))
  console.info(`app icons: wrote ${icons.map(icon => icon.variant.file).join(', ')} to ${ICON_OUTPUT_DIRECTORY}`)
}

if (process.argv[1] !== undefined && import.meta.filename === resolve(process.argv[1])) await main()
