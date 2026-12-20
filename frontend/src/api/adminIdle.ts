// Keep the deadline with the in-memory session, even when the panel unmounts.
// A suspended tab may resume after its deadline before its timer can fire.
const HOUR = 60 * 60 * 1000
const REPORT_INTERVAL = 30_000

export function adminIdle(signal: AbortSignal, expire: () => void, report: () => Promise<void>) {
  let lastInput = Date.now()
  let lastReport = -Infinity
  let deadline: ReturnType<typeof setTimeout>
  let trailing: ReturnType<typeof setTimeout> | undefined
  let reporting = false

  function active() {
    if (signal.aborted) return false
    if (Date.now() - lastInput < HOUR) return true
    expire()
    return false
  }

  function checkDeadline() {
    if (active()) deadline = setTimeout(checkDeadline, HOUR - (Date.now() - lastInput))
  }

  function send() {
    if (!active() || reporting) return
    lastReport = Date.now()
    reporting = true
    // A failed refresh invalidates the session in the API client. A transient
    // network error must not create periodic, unattended activity.
    void report().catch(() => { lastReport = -Infinity }).finally(() => { reporting = false })
  }

  function input() {
    if (!active()) return
    lastInput = Date.now()
    clearTimeout(trailing)
    if (lastInput - lastReport >= REPORT_INTERVAL && !reporting) send()
    else trailing = setTimeout(send, 1000)
  }

  deadline = setTimeout(checkDeadline, HOUR)
  window.addEventListener('pageshow', active, { signal })
  window.addEventListener('focus', active, { signal })
  document.addEventListener('visibilitychange', active, { signal })
  signal.addEventListener('abort', () => {
    clearTimeout(deadline)
    clearTimeout(trailing)
  }, { once: true })
  return { active, input }
}
