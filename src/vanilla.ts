type SetStateInternal<T> = {
  _(
    partial: T | Partial<T> | { _(state: T): T | Partial<T> }['_'],
    replace?: false,
  ): void
  _(state: T | { _(state: T): T }['_'], replace: true): void
}['_']

export interface StoreApi<T> {
  setState: SetStateInternal<T>
  getState: () => T
  getInitialState: () => T
  subscribe: (listener: (state: T, prevState: T) => void) => () => void
}

// Internal, non-enumerable extension used by middlewares that must observe an
// outer update only after every nested write it triggered has settled.
export interface StoreApiInternals<T> extends StoreApi<T> {
  subscribeSettled: (listener: () => void) => () => void
}

export type ExtractState<S> = S extends { getState: () => infer T } ? T : never

type Get<T, K, F> = K extends keyof T ? T[K] : F

export type Mutate<S, Ms> = number extends Ms['length' & keyof Ms]
  ? S
  : Ms extends []
    ? S
    : Ms extends [[infer Mi, infer Ma], ...infer Mrs]
      ? Mutate<StoreMutators<S, Ma>[Mi & StoreMutatorIdentifier], Mrs>
      : never

export type StateCreator<
  T,
  Mis extends [StoreMutatorIdentifier, unknown][] = [],
  Mos extends [StoreMutatorIdentifier, unknown][] = [],
  U = T,
> = ((
  setState: Get<Mutate<StoreApi<T>, Mis>, 'setState', never>,
  getState: Get<Mutate<StoreApi<T>, Mis>, 'getState', never>,
  store: Mutate<StoreApi<T>, Mis>,
) => U) & { $$storeMutators?: Mos }

// eslint-disable-next-line @typescript-eslint/no-unused-vars, @typescript-eslint/no-empty-object-type
export interface StoreMutators<S, A> {}
export type StoreMutatorIdentifier = keyof StoreMutators<unknown, unknown>

type CreateStore = {
  <T, Mos extends [StoreMutatorIdentifier, unknown][] = []>(
    initializer: StateCreator<T, [], Mos>,
  ): Mutate<StoreApi<T>, Mos>

  <T>(): <Mos extends [StoreMutatorIdentifier, unknown][] = []>(
    initializer: StateCreator<T, [], Mos>,
  ) => Mutate<StoreApi<T>, Mos>
}

type CreateStoreImpl = <
  T,
  Mos extends [StoreMutatorIdentifier, unknown][] = [],
>(
  initializer: StateCreator<T, [], Mos>,
) => Mutate<StoreApi<T>, Mos>

const createStoreImpl: CreateStoreImpl = (createState) => {
  type TState = ReturnType<typeof createState>
  type Listener = (state: TState, prevState: TState) => void
  let state: TState
  const listeners: Set<Listener> = new Set()
  // Bumped whenever a listener is added or removed, so the notification loop
  // can reuse a cached snapshot instead of copying the whole set every time.
  let listenersVersion = 0
  let listenersSnapshot: Listener[] | undefined
  let snapshotVersion = -1
  // While a batch of notifications is in flight, nested setState calls are
  // queued here and flushed one at a time once the current batch completes.
  let pendingSetStates: Array<() => void> | undefined
  // True only while the outer update is draining the queue. Writes made during
  // notification are queued; writes made while draining run immediately (their
  // own notifications enqueue any deeper writes for the next drain round).
  let isDraining = false
  // Fired after an outer setState and every nested write it queued have fully
  // settled, so middlewares (e.g. persist) observe the final state only.
  const settleListeners = new Set<() => void>()

  const notifyListeners = (nextState: TState, previousState: TState) => {
    if (!listeners.size) {
      return
    }
    // Snapshot the live set once per set-change. The array is rebuilt only
    // when the set was (un)subscribed since the previous snapshot; otherwise
    // it is reused without allocating on every notification.
    if (
      !listenersSnapshot ||
      snapshotVersion !== listenersVersion ||
      listenersSnapshot.length !== listeners.size
    ) {
      listenersSnapshot = Array.from(listeners)
      snapshotVersion = listenersVersion
    }
    const snapshot = listenersSnapshot
    for (let i = 0; i < snapshot.length; i += 1) {
      snapshot[i]!(nextState, previousState)
    }
  }

  const notifySettled = () => {
    if (settleListeners.size) {
      // The settle set cannot change during its own dispatch: callbacks only
      // read state, and (un)subscribing mutates a different listener set.
      settleListeners.forEach((listener) => listener())
    }
  }

  const setState: StoreApi<TState>['setState'] = (partial, replace) => {
    if (pendingSetStates && !isDraining) {
      const queuedUpdate = () =>
        (setState as (...args: unknown[]) => void)(partial, replace)
      pendingSetStates.push(queuedUpdate)
      return
    }
    // TODO: Remove type assertion once https://github.com/microsoft/TypeScript/issues/37663 is resolved
    // https://github.com/microsoft/TypeScript/issues/37663#issuecomment-759728342
    const nextState =
      typeof partial === 'function'
        ? (partial as (state: TState) => TState)(state)
        : partial
    if (!Object.is(nextState, state)) {
      const previousState = state
      state =
        (replace ?? (typeof nextState !== 'object' || nextState === null))
          ? (nextState as TState)
          : Object.assign({}, state, nextState)
      const isOuterUpdate = pendingSetStates === undefined
      if (isOuterUpdate) {
        pendingSetStates = []
      }
      try {
        notifyListeners(state, previousState)
        if (isOuterUpdate) {
          const queued = pendingSetStates!
          // Flush writes queued from inside the notifications layer by layer.
          // Each round drains only the tasks present when it started; deeper
          // writes produced while running them are queued for the next round,
          // so a converging chain always terminates. Every write keeps its
          // own intermediate state and emits an ordered notification batch.
          while (queued.length) {
            const layer = queued.splice(0, queued.length)
            try {
              isDraining = true
              for (const runUpdate of layer) {
                runUpdate()
              }
            } finally {
              isDraining = false
            }
          }
        }
      } finally {
        if (isOuterUpdate) {
          pendingSetStates = undefined
        }
      }
      if (isOuterUpdate) {
        notifySettled()
      }
    }
  }

  const getState: StoreApi<TState>['getState'] = () => state

  const getInitialState: StoreApi<TState>['getInitialState'] = () =>
    initialState

  const subscribe: StoreApi<TState>['subscribe'] = (listener) => {
    listeners.add(listener)
    listenersVersion += 1
    listenersSnapshot = undefined
    // Unsubscribe
    return () => {
      if (listeners.delete(listener)) {
        listenersVersion += 1
        listenersSnapshot = undefined
      }
    }
  }

  // Internal hook for middlewares. It runs after an outer update and all of
  // its queued nested updates have settled, always observing the final state.
  const subscribeSettled = (listener: () => void) => {
    settleListeners.add(listener)
    return () => {
      settleListeners.delete(listener)
    }
  }

  const api = {
    setState,
    getState,
    getInitialState,
    subscribe,
  }
  // Kept non-enumerable so the public api surface (and its shape snapshots)
  // stays limited to the documented StoreApi members.
  Object.defineProperty(api, 'subscribeSettled', {
    value: subscribeSettled,
    configurable: true,
    writable: true,
  })
  const initialState = (state = createState(setState, getState, api))
  return api as any
}

export const createStore = ((createState) =>
  createState ? createStoreImpl(createState) : createStoreImpl) as CreateStore
