import { invoke } from '@tauri-apps/api/core'

// Only the opt-in flag lives in the WebView. The credential is profile-scoped in the encrypted worta session store.
const marker = 'worta.desktop.remember'
export const desktopSession = {
  enabled() {
    return typeof localStorage !== 'undefined' && localStorage.getItem(marker) === '1'
  },
  async load(): Promise<{ userId: string; token: string } | null> {
    if (!this.enabled()) return null
    const raw = await invoke<string | null>('desktop_session', { action: 'load' })
    if (!raw) { localStorage.removeItem(marker); return null }
    return JSON.parse(raw)
  },
  async save(userId: string, token: string) {
    await invoke('desktop_session', { action: 'save', data: JSON.stringify({ userId, token }) })
    localStorage.setItem(marker, '1')
  },
  async clear() {
    if (!this.enabled()) return
    localStorage.removeItem(marker)
    await invoke('desktop_session', { action: 'clear' })
  },
}
