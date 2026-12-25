import type { ResolvedOptions } from "./options"

export type GhostRuntimeState = {
  enabled: boolean
  model: string | undefined
  debug: boolean
}

export type GhostStateStorage = {
  get(): GhostRuntimeState
  update(mutation: (draft: GhostRuntimeState) => void): Promise<void> | void
}

export function initialGhostState(opts: ResolvedOptions): GhostRuntimeState {
  return { enabled: opts.enabled, model: undefined, debug: false }
}

export function createMemoryGhostState(initial: GhostRuntimeState): GhostStateStorage {
  let state = { ...initial }
  return {
    get: () => state,
    update: (mutation) => {
      const draft = { ...state }
      mutation(draft)
      state = draft
    },
  }
}
