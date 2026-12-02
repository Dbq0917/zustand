import type {
  StateCreator,
  StoreApi,
  StoreMutatorIdentifier,
} from '../vanilla.ts'

export interface StateStorage<R = unknown> {
  getItem: (name: string) => string | null | PromiseLike<string | null>
  setItem: (name: string, value: string) => R
  removeItem: (name: string) => R
}

export type StorageValue<S> = {
  state: S
  version?: number
}

export interface PersistStorage<S, R = unknown> {
  getItem: (
    name: string,
  ) => StorageValue<S> | null | PromiseLike<StorageValue<S> | null>
  setItem: (name: string, value: StorageValue<S>) => R
  removeItem: (name: string) => R
}

type JsonStorageOptions = {
  reviver?: (key: string, value: unknown) => unknown
  replacer?: (key: string, value: unknown) => unknown
}

export function createJSONStorage<S, R = unknown>(
  getStorage: () => StateStorage<R>,
  options?: JsonStorageOptions,
): PersistStorage<S, unknown> | undefined {
  let storage: StateStorage<R> | undefined
  try {
    storage = getStorage()
  } catch {
    // prevent error if the storage is not defined (e.g. when server side rendering a page)
    return
  }
  const persistStorage: PersistStorage<S, R> = {
    getItem: (name) => {
      const parse = (str: string | null) => {
        if (str === null) {
          return null
        }
        return JSON.parse(str, options?.reviver) as StorageValue<S>
      }
      const str = storage.getItem(name) ?? null
      if (isPromiseLike(str)) {
        return str.then(parse)
      }
      return parse(str)
    },
    setItem: (name, newValue) =>
      storage.setItem(name, JSON.stringify(newValue, options?.replacer)),
    removeItem: (name) => storage.removeItem(name),
  }
  return persistStorage
}

export interface PersistOptions<
  S,
  PersistedState = S,
  PersistReturn = unknown,
> {
  /** Name of the storage (must be unique) */
  name: string
  /**
   * Use a custom persist storage.
   *
   * Combining `createJSONStorage` helps creating a persist storage
   * with JSON.parse and JSON.stringify.
   *
   * @default createJSONStorage(() => window.localStorage)
   */
  storage?: PersistStorage<PersistedState, PersistReturn> | undefined
  /**
   * Filter the persisted value.
   *
   * @params state The state's value
   */
  partialize?: (state: S) => PersistedState
  /**
   * A function returning another (optional) function.
   * The main function will be called before the state rehydration.
   * The returned function will be called after the state rehydration or when an error occurred.
   */
  onRehydrateStorage?: (
    state: S,
  ) => ((state?: S, error?: unknown) => void) | void
  /**
   * If the stored state's version mismatch the one specified here, the storage will not be used.
   * This is useful when adding a breaking change to your store.
   */
  version?: number
  /**
   * A function to perform persisted state migration.
   * This function will be called when persisted state versions mismatch with the one specified here.
   */
  migrate?: (
    persistedState: unknown,
    version: number,
  ) => PersistedState | PromiseLike<PersistedState>
  /**
   * A function to perform custom hydration merges when combining the stored state with the current one.
   * By default, this function does a shallow merge.
   * The optional third argument `changedKeys` lists the top-level state keys
   * written by local updates while the hydration read was in flight. The
   * default merge keeps the current (local) values for those keys and takes
   * the persisted values for every other key, so an interleaved edit is never
   * overwritten by a stale read. Custom merges can use the same set to
   * implement a race-safe merge.
   */
  merge?: (
    persistedState: unknown,
    currentState: S,
    changedKeys?: ReadonlySet<string>,
  ) => S

  /**
   * An optional boolean that will prevent the persist middleware from triggering hydration on initialization,
   * This allows you to call `rehydrate()` at a specific point in your apps rendering life-cycle.
   *
   * This is useful in SSR application.
   *
   * @default false
   */
  skipHydration?: boolean
}

type PersistListener<S> = (state: S) => void

type StorePersist<S, Ps, Pr> = S extends {
  getState: () => infer T
  setState: {
    // capture both overloads of setState
    (...args: infer Sa1): infer Sr1
    (...args: infer Sa2): infer Sr2
  }
}
  ? {
      setState(...args: Sa1): Sr1 | Pr
      setState(...args: Sa2): Sr2 | Pr
      persist: {
        setOptions: (options: Partial<PersistOptions<T, Ps, Pr>>) => void
        clearStorage: () => void
        rehydrate: () => Promise<void>
        hasHydrated: () => boolean
        onHydrate: (fn: PersistListener<T>) => () => void
        onFinishHydration: (fn: PersistListener<T>) => () => void
        getOptions: () => Partial<PersistOptions<T, Ps, Pr>>
      }
    }
  : never

const isPromiseLike = (value: unknown): value is PromiseLike<unknown> =>
  typeof (value as PromiseLike<unknown>)?.then === 'function'

const toSyncThenable = <Value>(value: Value): PromiseLike<Value> => ({
  then(onFulfilled) {
    return onFulfilled
      ? toThenable(onFulfilled)(value)
      : (this as PromiseLike<any>)
  },
})

const toThenable =
  <Result, Input>(fn: (input: Input) => Result | PromiseLike<Result>) =>
  (input: Input): PromiseLike<Result> => {
    try {
      const result = fn(input)
      return isPromiseLike(result) ? result : toSyncThenable(result as Result)
    } catch (error) {
      return {
        then(_onFulfilled, onRejected) {
          return onRejected
            ? toThenable(onRejected)(error)
            : (this as PromiseLike<any>)
        },
      }
    }
  }

const persistImpl: PersistImpl = (config, baseOptions) => (set, get, api) => {
  type S = ReturnType<typeof config>
  let options = {
    storage: createJSONStorage<S, void>(() => window.localStorage),
    partialize: (state: S) => state,
    version: 0,
    merge: (
      persistedState: unknown,
      currentState: S,
      changedKeys?: ReadonlySet<string>,
    ) => {
      const mergedState = {
        ...currentState,
        ...(persistedState as object),
      } as S
      if (changedKeys && changedKeys.size > 0) {
        const currentRecord = currentState as Record<string, unknown>
        const mergedRecord = mergedState as Record<string, unknown>
        for (const key of changedKeys) {
          // '*' marks a whole-state replacement (e.g. a non-object state or
          // `setState(next, true)`); keep the entire live state in that case.
          if (key === '*') {
            return currentState
          }
          if (Object.prototype.hasOwnProperty.call(currentRecord, key)) {
            mergedRecord[key] = currentRecord[key]
          }
        }
      }
      return mergedState
    },
    ...baseOptions,
  }

  let hasHydrated = false
  // Counter to track hydration versions and prevent race conditions
  // when multiple rehydrate() calls happen concurrently
  let hydrationVersion = 0
  // Top-level keys changed by local writes during the active hydration
  // readback. It is reset when a hydration starts and cleared once the
  // merged state has been applied; null means no readback is in flight.
  let hydrationDirtyKeys: Set<string> | null = null
  const hydrationListeners = new Set<PersistListener<S>>()
  const finishHydrationListeners = new Set<PersistListener<S>>()
  let storage = options.storage

  if (!storage) {
    return config(
      (...args) => {
        console.warn(
          `[zustand persist middleware] Unable to update item '${options.name}', the given storage is currently unavailable.`,
        )
        set(...(args as Parameters<typeof set>))
      },
      get,
      api,
    )
  }

  const setItem = () => {
    const state = options.partialize({ ...get() })
    return (storage as PersistStorage<S, unknown>).setItem(options.name, {
      state,
      version: options.version,
    })
  }

  // Record the keys a local write touched while a hydration read is pending.
  // Comparing the state before and after the write keeps this correct for
  // object partials, function updaters and `replace` writes alike, and only
  // the store's own write layer (not the hydration `set`) is observed.
  const recordLocalWrite = (previousState: S) => {
    if (!hydrationDirtyKeys) {
      return
    }
    const nextState = get()
    if (
      previousState !== null &&
      typeof previousState === 'object' &&
      nextState !== null &&
      typeof nextState === 'object'
    ) {
      const previousRecord = previousState as Record<string, unknown>
      const nextRecord = nextState as Record<string, unknown>
      for (const key of Object.keys(nextRecord)) {
        if (!Object.is(previousRecord[key], nextRecord[key])) {
          hydrationDirtyKeys.add(key)
        }
      }
      for (const key of Object.keys(previousRecord)) {
        if (!(key in nextRecord)) {
          hydrationDirtyKeys.add(key)
        }
      }
    } else {
      hydrationDirtyKeys.add('*')
    }
  }

  const savedSetState = api.setState

  api.setState = (...args) => {
    const previousState = get()
    savedSetState(...(args as Parameters<typeof savedSetState>))
    recordLocalWrite(previousState)
    return setItem()
  }

  const configResult = config(
    (...args) => {
      const previousState = get()
      set(...(args as Parameters<typeof set>))
      recordLocalWrite(previousState)
      return setItem()
    },
    get,
    api,
  )

  api.getInitialState = () => configResult

  // a workaround to solve the issue of not storing rehydrated state in sync storage
  // the set(state) value would be later overridden with initial state by create()
  // to avoid this, we merge the state from localStorage into the initial state.
  let stateFromStorage: S | undefined

  // rehydrate initial state with existing stored state
  const hydrate = () => {
    if (!storage) return

    // On the first invocation of 'hydrate', state will not yet be defined (this is
    // true for both the 'asynchronous' and 'synchronous' case). Pass 'configResult'
    // as a backup  to 'get()' so listeners and 'onRehydrateStorage' are called with
    // the latest available state.

    // Increment version to invalidate any in-flight hydration
    const currentVersion = ++hydrationVersion
    hasHydrated = false
    // A new readback starts a fresh race window: only writes after this point
    // are considered interleaved with this hydration.
    hydrationDirtyKeys = new Set<string>()
    hydrationListeners.forEach((cb) => cb(get() ?? configResult))

    const postRehydrationCallback =
      options.onRehydrateStorage?.(get() ?? configResult) || undefined

    // bind is used to avoid `TypeError: Illegal invocation` error
    return toThenable(storage.getItem.bind(storage))(options.name)
      .then((deserializedStorageValue) => {
        if (deserializedStorageValue) {
          if (
            typeof deserializedStorageValue.version === 'number' &&
            deserializedStorageValue.version !== options.version
          ) {
            if (options.migrate) {
              const migration = options.migrate(
                deserializedStorageValue.state,
                deserializedStorageValue.version,
              )
              if (isPromiseLike(migration)) {
                return migration.then((result) => [true, result] as const)
              }
              return [true, migration] as const
            }
            console.error(
              `State loaded from storage couldn't be migrated since no migrate function was provided`,
            )
          } else {
            return [false, deserializedStorageValue.state] as const
          }
        }
        return [false, undefined] as const
      })
      .then((migrationResult) => {
        // Abort if a newer hydration has started
        if (currentVersion !== hydrationVersion) {
          return
        }
        const [migrated, migratedState] = migrationResult
        const currentState = get() ?? configResult
        stateFromStorage = options.merge(
          migratedState as S,
          currentState,
          hydrationDirtyKeys ?? undefined,
        )

        set(stateFromStorage as S, true)
        if (migrated) {
          return setItem()
        }
      })
      .then(() => {
        // Abort if a newer hydration has started
        if (currentVersion !== hydrationVersion) {
          return
        }
        // The readback merge is done; writes from the post-rehydration
        // callback happen after the race window and must not be preserved
        // against this hydration.
        hydrationDirtyKeys = null
        postRehydrationCallback?.(get(), undefined)

        // It's possible that 'postRehydrationCallback' updated the state. To ensure
        // that isn't overwritten when returning 'stateFromStorage' below
        // (synchronous-case only), update 'stateFromStorage' to point to the latest
        // state. In the asynchronous case, 'stateFromStorage' isn't used after this
        // callback, so there's no harm in updating it to match the latest state.
        stateFromStorage = get()
        hasHydrated = true
        finishHydrationListeners.forEach((cb) => cb(stateFromStorage as S))
      })
      .then(
        () => undefined,
        (e: unknown) => {
          // Abort if a newer hydration has started
          if (currentVersion !== hydrationVersion) {
            return
          }
          hydrationDirtyKeys = null
          postRehydrationCallback?.(undefined, e)
        },
      )
  }

  ;(api as StoreApi<S> & StorePersist<StoreApi<S>, S, unknown>).persist = {
    setOptions: (newOptions) => {
      options = {
        ...options,
        ...newOptions,
      }

      if (newOptions.storage) {
        storage = newOptions.storage
      }
    },
    clearStorage: () => {
      ++hydrationVersion
      hydrationDirtyKeys = null
      storage?.removeItem(options.name)
    },
    getOptions: () => options,
    rehydrate: () => {
      try {
        return Promise.resolve(hydrate())
      } catch (error) {
        return Promise.reject(error)
      }
    },
    hasHydrated: () => hasHydrated,
    onHydrate: (cb) => {
      hydrationListeners.add(cb)

      return () => {
        hydrationListeners.delete(cb)
      }
    },
    onFinishHydration: (cb) => {
      finishHydrationListeners.add(cb)

      return () => {
        finishHydrationListeners.delete(cb)
      }
    },
  }

  if (!options.skipHydration) {
    hydrate()
  }

  return stateFromStorage || configResult
}

type Persist = <
  T,
  Mps extends [StoreMutatorIdentifier, unknown][] = [],
  Mcs extends [StoreMutatorIdentifier, unknown][] = [],
  U = T,
>(
  initializer: StateCreator<T, [...Mps, ['zustand/persist', unknown]], Mcs>,
  options: PersistOptions<T, U>,
) => StateCreator<T, Mps, [['zustand/persist', U], ...Mcs]>

declare module '../vanilla' {
  interface StoreMutators<S, A> {
    'zustand/persist': WithPersist<S, A>
  }
}

type Write<T, U> = Omit<T, keyof U> & U

type WithPersist<S, A> = Write<S, StorePersist<S, A, unknown>>

type PersistImpl = <T>(
  storeInitializer: StateCreator<T, [], []>,
  options: PersistOptions<T, T>,
) => StateCreator<T, [], []>

export const persist = persistImpl as unknown as Persist
