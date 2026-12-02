import { describe, expect, it, vi } from 'vitest'
import { subscribeWithSelector } from 'zustand/middleware'
import { createStore } from 'zustand/vanilla'

describe('subscribe()', () => {
  it('should not be called if new state identity is the same', () => {
    const spy = vi.fn()
    const initialState = { value: 1, other: 'a' }
    const { setState, subscribe } = createStore(() => initialState)

    subscribe(spy)
    setState(initialState)
    expect(spy).not.toHaveBeenCalled()
  })

  it('should be called if new state identity is different', () => {
    const spy = vi.fn()
    const initialState = { value: 1, other: 'a' }
    const { setState, getState, subscribe } = createStore(() => initialState)

    subscribe(spy)
    setState({ ...getState() })
    expect(spy).toHaveBeenCalledWith(initialState, initialState)
  })

  it('should not be called when state slice is the same', () => {
    const spy = vi.fn()
    const initialState = { value: 1, other: 'a' }
    const { setState, subscribe } = createStore(
      subscribeWithSelector(() => initialState),
    )

    subscribe((s) => s.value, spy)
    setState({ other: 'b' })
    expect(spy).not.toHaveBeenCalled()
  })

  it('should be called when state slice changes', () => {
    const spy = vi.fn()
    const initialState = { value: 1, other: 'a' }
    const { setState, subscribe } = createStore(
      subscribeWithSelector(() => initialState),
    )

    subscribe((s) => s.value, spy)
    setState({ value: initialState.value + 1 })
    expect(spy).toHaveBeenCalledTimes(1)
    expect(spy).toHaveBeenCalledWith(initialState.value + 1, initialState.value)
  })

  it('should not be called when equality checker returns true', () => {
    const spy = vi.fn()
    const initialState = { value: 1, other: 'a' }
    const { setState, subscribe } = createStore(
      subscribeWithSelector(() => initialState),
    )

    subscribe((s) => s, spy, { equalityFn: () => true })
    setState({ value: initialState.value + 2 })
    expect(spy).not.toHaveBeenCalled()
  })

  it('should be called when equality checker returns false', () => {
    const spy = vi.fn()
    const initialState = { value: 1, other: 'a' }
    const { setState, subscribe } = createStore(
      subscribeWithSelector(() => initialState),
    )

    subscribe((s) => s.value, spy, { equalityFn: () => false })
    setState({ value: initialState.value + 2 })
    expect(spy).toHaveBeenCalledTimes(1)
    expect(spy).toHaveBeenCalledWith(initialState.value + 2, initialState.value)
  })

  it('should unsubscribe correctly', () => {
    const spy = vi.fn()
    const initialState = { value: 1, other: 'a' }
    const { setState, subscribe } = createStore(
      subscribeWithSelector(() => initialState),
    )

    const unsub = subscribe((s) => s.value, spy)

    setState({ value: initialState.value + 1 })
    unsub()
    setState({ value: initialState.value + 2 })

    expect(spy).toHaveBeenCalledTimes(1)
    expect(spy).toHaveBeenCalledWith(initialState.value + 1, initialState.value)
  })

  it('should keep consistent behavior with equality check', () => {
    const spy = vi.fn()
    const initialState = { value: 1, other: 'a' }
    const { getState, setState, subscribe } = createStore(
      subscribeWithSelector(() => initialState),
    )

    const isRoughEqual = (x: number, y: number) => Math.abs(x - y) < 1
    setState({ value: 0 })
    spy.mockReset()
    const spy2 = vi.fn()
    let prevValue = getState().value
    const unsub = subscribe((s) => {
      if (isRoughEqual(prevValue, s.value)) {
        // skip assuming values are equal
        return
      }
      spy(s.value, prevValue)
      prevValue = s.value
    })
    const unsub2 = subscribe((s) => s.value, spy2, { equalityFn: isRoughEqual })
    setState({ value: 0.5 })
    setState({ value: 1 })
    unsub()
    unsub2()
    expect(spy).toHaveBeenCalledTimes(1)
    expect(spy).toHaveBeenCalledWith(1, 0)
    expect(spy2).toHaveBeenCalledTimes(1)
    expect(spy2).toHaveBeenCalledWith(1, 0)
  })

  it('should call listener immediately when fireImmediately is true', () => {
    const spy = vi.fn()
    const initialState = { value: 1 }
    const { subscribe } = createStore(subscribeWithSelector(() => initialState))

    subscribe((s) => s.value, spy, { fireImmediately: true })

    expect(spy).toHaveBeenCalledTimes(1)
    expect(spy).toHaveBeenCalledWith(1, 1)
  })

  it('should queue a write back from inside a listener and notify in order', () => {
    const calls: Array<[number, number, string]> = []
    const { setState, getState, subscribe } = createStore(() => ({
      value: 0,
      derived: 0,
    }))

    // A component writes a derived value back from its subscription callback.
    subscribe((state, prevState) => {
      calls.push([state.value, prevState.value, 'derived-writer'])
      if (state.value === 1 && state.derived !== 1) {
        setState({ derived: 1 })
      }
    })
    subscribe((state, prevState) => {
      calls.push([state.value, prevState.value, 'reader'])
    })

    setState({ value: 1 })

    // The outer write notifies first, then the queued write-back notifies with
    // its own previous/current pair; every listener sees matching pairs.
    expect(calls).toEqual([
      [1, 0, 'derived-writer'],
      [1, 0, 'reader'],
      [1, 1, 'derived-writer'],
      [1, 1, 'reader'],
    ])
    expect(getState()).toEqual({ value: 1, derived: 1 })
  })

  it('should keep iterating a snapshot when a listener unsubscribes mid-batch', () => {
    const first = vi.fn()
    const second = vi.fn()
    const { setState, subscribe } = createStore(() => ({ value: 0 }))

    let unsubscribeSecond = () => {}
    subscribe((state) => {
      first(state.value)
      // Unsubscribe the next listener while the current batch is being
      // delivered. The snapshot taken before iteration keeps it in this batch.
      unsubscribeSecond()
    })
    unsubscribeSecond = subscribe((state) => {
      second(state.value)
    })

    setState({ value: 1 })
    setState({ value: 2 })

    expect(first).toHaveBeenCalledTimes(2)
    expect(first).toHaveBeenNthCalledWith(1, 1)
    expect(first).toHaveBeenNthCalledWith(2, 2)
    // Still delivered for the batch it unsubscribed during, then never again.
    expect(second).toHaveBeenCalledTimes(1)
    expect(second).toHaveBeenCalledWith(1)
  })

  it('should recover queue state after a listener throws', () => {
    const { setState, getState, subscribe } = createStore(() => ({ value: 0 }))

    subscribe(() => {
      throw new Error('boom')
    })

    expect(() => setState({ value: 1 })).toThrow('boom')

    // A throwing listener aborts the current notification batch (matching the
    // previous forEach behavior), but must not wedge the store: later updates
    // still apply state and run the notification loop again.
    expect(() => setState({ value: 2 })).toThrow('boom')
    expect(getState().value).toBe(2)
    expect(() => setState({ value: 3 })).toThrow('boom')
    expect(getState().value).toBe(3)
  })
})
