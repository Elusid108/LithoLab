/** Light / dark / follow-browser theme. Applied via <html data-theme>; CSS tokens live in app.css. */
export type ThemePref = 'light' | 'dark' | 'system'
const KEY = 'litholab_theme'
const mq = window.matchMedia('(prefers-color-scheme: dark)')
const listeners = new Set<(dark: boolean) => void>()

export function getThemePref(): ThemePref {
  try {
    const v = localStorage.getItem(KEY)
    if (v === 'light' || v === 'dark' || v === 'system') return v
  } catch {
    /* ignore */
  }
  return 'system'
}

export function isDark(): boolean {
  return document.documentElement.dataset.theme === 'dark'
}

export function applyTheme(pref: ThemePref = getThemePref()): void {
  const dark = pref === 'dark' || (pref === 'system' && mq.matches)
  document.documentElement.dataset.theme = dark ? 'dark' : 'light'
  listeners.forEach((fn) => fn(dark))
}

export function setThemePref(pref: ThemePref): void {
  try {
    localStorage.setItem(KEY, pref)
  } catch {
    /* ignore */
  }
  applyTheme(pref)
}

export function onThemeChange(fn: (dark: boolean) => void): void {
  listeners.add(fn)
}

mq.addEventListener('change', () => {
  if (getThemePref() === 'system') applyTheme('system')
})
applyTheme()
