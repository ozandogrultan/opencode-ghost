export function createLifecycle(
  delay: number,
  allowed: (sessionID: string) => boolean,
  generate: (sessionID: string, signal: AbortSignal) => Promise<void>,
  clear: () => void,
  observed: (sessionID: string) => boolean = allowed,
  onError?: (error: unknown, sessionID: string) => void,
) {
  let timer: ReturnType<typeof setTimeout> | undefined
  let controller: AbortController | undefined
  let disposed = false
  let warned = false
  const completed = new Set<string>()
  const interrupt = () => {
    clearTimeout(timer)
    timer = undefined
    controller?.abort()
    controller = undefined
  }
  const cancel = () => { interrupt(); clear() }
  const run = async (sessionID: string) => {
    cancel()
    if (disposed || !allowed(sessionID)) return
    const current = new AbortController()
    controller = current
    try {
      await generate(sessionID, current.signal)
    } catch (error) {
      onError?.(error, sessionID)
    } finally {
      if (controller === current) controller = undefined
    }
  }
  return {
    interrupt,
    cancel,
    run,
    succeeded(id: string, sessionID: string) {
      if (disposed || !observed(sessionID) || completed.has(id)) return
      completed.add(id)
      if (completed.size > COMPLETION_HISTORY_LIMIT) completed.delete(completed.values().next().value!)
      cancel()
      timer = setTimeout(() => { timer = undefined; void run(sessionID) }, delay)
    },
    active: () => timer !== undefined || controller !== undefined,
    resetWarning() { warned = false },
    warn(show: () => void) {
      if (disposed || warned) return
      warned = true
      show()
    },
    dispose() { disposed = true; cancel() },
  }
}
export const COMPLETION_HISTORY_LIMIT = 1024

export function createSessionLifecycle(
  delay: number,
  allowed: (sessionID: string) => boolean,
  generate: (sessionID: string, signal: AbortSignal) => Promise<void>,
  clear: (sessionID: string) => void,
  observed: (sessionID: string) => boolean = allowed,
  onError?: (error: unknown, sessionID: string) => void,
) {
  type Run = { timer?: ReturnType<typeof setTimeout>; controller?: AbortController }
  const runs = new Map<string, Run>()
  const completed = new Set<string>()
  const seen = new Set<string>()
  let disposed = false
  let warned = false

  const stateFor = (sessionID: string) => {
    seen.add(sessionID)
    let state = runs.get(sessionID)
    if (!state) {
      state = {}
      runs.set(sessionID, state)
    }
    return state
  }
  const interrupt = (sessionID?: string) => {
    const targets = sessionID === undefined ? [...runs.keys()] : [sessionID]
    for (const id of targets) {
      const state = runs.get(id)
      if (!state) continue
      clearTimeout(state.timer)
      state.timer = undefined
      state.controller?.abort()
      state.controller = undefined
    }
  }
  const cancel = (sessionID?: string) => {
    const targets = sessionID === undefined ? [...seen] : [sessionID]
    interrupt(sessionID)
    for (const id of targets) clear(id)
  }
  const run = async (sessionID: string) => {
    cancel(sessionID)
    if (disposed || !allowed(sessionID)) return
    const state = stateFor(sessionID)
    const current = new AbortController()
    state.controller = current
    try {
      await generate(sessionID, current.signal)
    } catch (error) {
      onError?.(error, sessionID)
    } finally {
      if (state.controller === current) state.controller = undefined
    }
  }
  return {
    interrupt,
    cancel,
    cancelAll() { cancel() },
    run,
    succeeded(id: string, sessionID: string) {
      const key = `${sessionID}\n${id}`
      if (disposed || !observed(sessionID) || completed.has(key)) return
      completed.add(key)
      if (completed.size > COMPLETION_HISTORY_LIMIT) completed.delete(completed.values().next().value!)
      cancel(sessionID)
      const state = stateFor(sessionID)
      state.timer = setTimeout(() => {
        state.timer = undefined
        void run(sessionID)
      }, delay)
    },
    forget(sessionID: string) {
      interrupt(sessionID)
      runs.delete(sessionID)
      const prefix = `${sessionID}\n`
      for (const key of [...completed]) if (key.startsWith(prefix)) completed.delete(key)
    },
    active(sessionID?: string) {
      if (sessionID !== undefined) {
        const state = runs.get(sessionID)
        return state?.timer !== undefined || state?.controller !== undefined
      }
      for (const state of runs.values()) if (state.timer !== undefined || state.controller !== undefined) return true
      return false
    },
    resetWarning() { warned = false },
    warn(show: () => void) {
      if (disposed || warned) return
      warned = true
      show()
    },
    dispose() {
      disposed = true
      cancel()
      completed.clear()
    },
  }
}
