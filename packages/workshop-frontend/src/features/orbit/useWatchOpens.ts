import { useSyncExternalStore } from 'react'

const subscribe = (refresh: () => void) => {
  window.addEventListener('storage', refresh)
  window.addEventListener('orbit-watch-open', refresh)
  return () => {
    window.removeEventListener('storage', refresh)
    window.removeEventListener('orbit-watch-open', refresh)
  }
}

/** Keep a count on this device without storing which source, topic or conversation was opened. */
export const useWatchOpens = (workspaceId: string) => {
  const key = 'orbit-watch-opens-' + workspaceId
  const read = () => {
    try { return Number(localStorage.getItem(key)) || 0 } catch { return 0 }
  }
  const opens = useSyncExternalStore(subscribe, read)
  const onOpen = () => {
    try {
      localStorage.setItem(key, String(read() + 1))
      window.dispatchEvent(new Event('orbit-watch-open'))
    } catch { /* A link still works with storage disabled. */ }
  }
  return { opens, onOpen }
}
