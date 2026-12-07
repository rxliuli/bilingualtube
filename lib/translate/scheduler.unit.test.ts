import { afterEach, describe, expect, it, vi } from 'vitest'
import { createReconcilingRunner, withTimeout } from './scheduler'

describe('createReconcilingRunner', () => {
  it('coalesces overlapping calls and runs one follow-up pass with the latest argument', async () => {
    const seen: number[] = []
    let releaseFirst!: () => void
    const firstGate = new Promise<void>((r) => {
      releaseFirst = r
    })

    const runner = createReconcilingRunner<number>({
      async run(time) {
        seen.push(time)
        if (seen.length === 1) {
          await firstGate
        }
        return false
      },
    })

    const p1 = runner.schedule(10)
    await runner.schedule(12)
    await runner.schedule(15)
    expect(seen).toEqual([10])

    releaseFirst()
    await p1
    expect(seen).toEqual([10, 15])
  })

  it('re-runs immediately when the pass reports remaining work even without a concurrent trigger', async () => {
    let passes = 0
    const runner = createReconcilingRunner<number>({
      async run() {
        passes++
        return passes < 3
      },
    })

    await runner.schedule(42)
    expect(passes).toBe(3)
  })

  it('caps consecutive passes to prevent infinite spin when no progress is made', async () => {
    let passes = 0
    const runner = createReconcilingRunner<number>({
      maxConsecutivePasses: 3,
      async run() {
        passes++
        return true
      },
    })

    await runner.schedule(0)
    expect(passes).toBe(3)
  })

  it('does not block a new epoch when an older epoch hangs indefinitely', async () => {
    const events: string[] = []
    const stalenessByEpoch = new Map<number, () => boolean>()

    const runner = createReconcilingRunner<string>({
      async run(label, ctx) {
        events.push(`start:${label}@${ctx.epoch}`)
        stalenessByEpoch.set(ctx.epoch, ctx.isStale)
        if (label === 'videoA') {
          // Intentionally never settles
          await new Promise<void>(() => {})
        }
        events.push(`done:${label}@${ctx.epoch}`)
        return false
      },
    })

    void runner.schedule('videoA')
    expect(events).toEqual(['start:videoA@0'])

    const nextEpoch = runner.invalidate()
    expect(nextEpoch).toBe(1)
    expect(stalenessByEpoch.get(0)?.()).toBe(true)

    await runner.schedule('videoB')
    expect(events).toEqual(['start:videoA@0', 'start:videoB@1', 'done:videoB@1'])
    expect(stalenessByEpoch.get(1)?.()).toBe(false)
  })

  it('releases the slot cleanly when run rejects', async () => {
    let attempts = 0
    const runner = createReconcilingRunner<number>({
      async run() {
        attempts++
        if (attempts === 1) {
          throw new Error('boom')
        }
        return false
      },
    })

    await expect(runner.schedule(1)).rejects.toThrow('boom')
    await runner.schedule(2)
    expect(attempts).toBe(2)
  })
})

describe('withTimeout', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('resolves when the promise settles before timeout', async () => {
    const result = await withTimeout(Promise.resolve('ok'), 1000)
    expect(result).toBe('ok')
  })

  it('propagates rejection from the underlying promise', async () => {
    await expect(
      withTimeout(Promise.reject(new Error('upstream')), 1000),
    ).rejects.toThrow('upstream')
  })

  it('rejects with the custom error when the deadline elapses', async () => {
    vi.useFakeTimers()
    const hung = new Promise<string>(() => {})
    const raced = withTimeout(hung, 5_000, () => new Error('timed out'))

    const expectation = expect(raced).rejects.toThrow('timed out')
    await vi.advanceTimersByTimeAsync(5_000)
    await expectation
  })
})
