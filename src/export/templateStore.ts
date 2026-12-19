/**
 * The user's Bambu Studio template: a project they saved from their own Bambu Studio, kept in this
 * browser so "Download for Bambu Studio" can reuse its printer, process and filament settings.
 */
import { checkBambuTemplate, describeBambuTemplate, readBambuTemplate, type BambuTemplate } from './threeMf.ts'

const KEY = 'litholab.bambuTemplate'

interface Stored {
  file: string
  settings: Record<string, unknown>
}

function read(): Stored | null {
  try {
    const raw = localStorage.getItem(KEY)
    if (!raw) return null
    const stored = JSON.parse(raw) as Stored
    checkBambuTemplate(stored)
    return stored
  } catch {
    return null
  }
}

/** The stored template, or null when none has been chosen (or it can no longer be read). */
export function loadBambuTemplate(): BambuTemplate | null {
  const stored = read()
  return stored ? { settings: stored.settings } : null
}

/** Wires the template row in the Settings dialog. */
export function initBambuTemplateUi(): void {
  const info = document.getElementById('bambuTemplateInfo')
  const pick = document.getElementById('bambuTemplatePick') as HTMLButtonElement | null
  const clear = document.getElementById('bambuTemplateClear') as HTMLButtonElement | null
  const input = document.getElementById('bambuTemplateFile') as HTMLInputElement | null
  if (!info || !pick || !clear || !input) return

  const show = (problem?: string): void => {
    const stored = read()
    clear.hidden = !stored
    pick.textContent = stored ? 'Replace…' : 'Choose .3mf…'
    info.replaceChildren()
    const line = (text: string, strong = false): void => {
      const el = document.createElement(strong ? 'strong' : 'span')
      el.textContent = text
      info.append(el)
    }
    if (problem) line(problem, true)
    if (!stored) {
      line('No template chosen yet.')
      return
    }
    const d = describeBambuTemplate(stored)
    line(stored.file, true)
    line(`Printer: ${d.printer}`)
    line(`Process: ${d.process}`)
    line(`Filament: ${d.filaments.join(', ')}`)
  }

  pick.addEventListener('click', () => input.click())
  clear.addEventListener('click', () => {
    try {
      localStorage.removeItem(KEY)
    } catch {
      /* ignore */
    }
    show()
  })
  input.addEventListener('change', async () => {
    const file = input.files?.[0]
    input.value = ''
    if (!file) return
    try {
      const template = await readBambuTemplate(file)
      const stored: Stored = { file: file.name, settings: template.settings }
      localStorage.setItem(KEY, JSON.stringify(stored))
      show()
    } catch (e) {
      show(e instanceof Error ? e.message : String(e))
    }
  })
  show()
}
