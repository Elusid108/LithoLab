/**
 * Rebuilds src/export/data/bambuColors.json from Bambu Studio's own colour table:
 *   resources/profiles/BBL/filament/filaments_color_codes.json in github.com/bambulab/BambuStudio
 *
 *   node scripts/buildBambuColors.mjs path/to/filaments_color_codes.json
 *
 * Only single-colour filaments are kept (gradient and multi-colour spools have no one hex), with
 * their English name, the filament id Bambu Studio knows the line by, and the official hex.
 */
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const src = process.argv[2]
if (!src) {
  console.error('usage: node scripts/buildBambuColors.mjs <filaments_color_codes.json>')
  process.exit(1)
}
const { data } = JSON.parse(readFileSync(src, 'utf8'))
const lines = {}
for (const e of data) {
  if (!Array.isArray(e.fila_color) || e.fila_color.length !== 1) continue
  const hex = String(e.fila_color[0]).toUpperCase().slice(0, 7)
  const name = e.fila_color_name?.en?.trim()
  if (!name || !/^#[0-9A-F]{6}$/.test(hex) || !e.fila_type || !e.fila_id) continue
  const line = (lines[e.fila_type] ??= { id: e.fila_id, colors: [] })
  if (!line.colors.some((c) => c[0] === name)) line.colors.push([name, hex])
}
for (const line of Object.values(lines)) line.colors.sort((a, b) => a[0].localeCompare(b[0]))
const sorted = Object.fromEntries(Object.entries(lines).sort((a, b) => a[0].localeCompare(b[0])))
const out = resolve(dirname(fileURLToPath(import.meta.url)), '../src/export/data/bambuColors.json')
mkdirSync(dirname(out), { recursive: true })
writeFileSync(
  out,
  '{\n' +
    Object.entries(sorted)
      .map(([name, l]) => `  ${JSON.stringify(name)}: ${JSON.stringify(l)}`)
      .join(',\n') +
    '\n}\n',
)
const count = Object.values(sorted).reduce((n, l) => n + l.colors.length, 0)
console.log(`wrote ${out}: ${Object.keys(sorted).length} lines, ${count} colours`)
