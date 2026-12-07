export interface ReconcileContext {
  epoch: number
  isStale: () => boolean
}

export interface ReconcilingRunnerOptions<T> {
  /**
   * Perform one pass for the latest argument.
   * Return `true` when the caller made progress and wants the runner to check
   * for another immediate pass (e.g. cues changed mid-flight and more work
   * remains); return `false` when idle, gated, or aborted.
   */
  run: (arg: T, context: ReconcileContext) => Promise<boolean>
  /** Safety bound on back-to-back passes per scheduled drain cycle. */
  maxConsecutivePasses?: number
}

export interface ReconcilingRunner<T> {
  /**
   * Schedule a pass with `arg`. If a pass for the current epoch is already in
   * flight, records `arg` and marks the epoch dirty so a follow-up pass runs
   * immediately once the in-flight pass settles (instead of dropping the call).
   */
  schedule: (arg: T) => Promise<void>
  /**
   * Advance the epoch and release the active slot immediately. Any still-in-flight
   * pass from a prior epoch sees `context.isStale() === true` and can never
   * block or mutate work scheduled in the new epoch.
   */
  invalidate: () => number
  /** Current monotonic epoch number. */
  getEpoch: () => number
}

const DEFAULT_MAX_CONSECUTIVE_PASSES = 6

export function createReconcilingRunner<T>(
  options: ReconcilingRunnerOptions<T>,
): ReconcilingRunner<T> {
  const maxConsecutivePasses =
    options.maxConsecutivePasses ?? DEFAULT_MAX_CONSECUTIVE_PASSES
  let epoch = 0
  let runningEpoch: number | null = null
  let pending = false
  let hasLatestArg = false
  let latestArg: T | undefined

  return {
    getEpoch() {
      return epoch
    },

    invalidate() {
      epoch++
      runningEpoch = null
      pending = false
      hasLatestArg = false
      latestArg = undefined
      return epoch
    },

    async schedule(arg: T) {
      latestArg = arg
      hasLatestArg = true

      if (runningEpoch === epoch) {
        pending = true
        return
      }

      const myEpoch = epoch
      runningEpoch = myEpoch
      let passes = 0

      try {
        while (myEpoch === epoch && hasLatestArg) {
          pending = false
          const currentArg = latestArg as T
          const shouldContinue = await options.run(currentArg, {
            epoch: myEpoch,
            isStale: () => myEpoch !== epoch,
          })
          if (myEpoch !== epoch) {
            break
          }
          passes++
          if (!pending && !shouldContinue) {
            break
          }
          if (passes >= maxConsecutivePasses) {
            pending = false
            break
          }
        }
      } finally {
        if (runningEpoch === myEpoch) {
          runningEpoch = null
        }
      }
    },
  }
}

/**
 * Race a promise against a timeout, clearing the timer as soon as the promise
 * settles so hung extension messages or stalled network calls cannot lock a
 * runner indefinitely.
 */
export function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  createError: () => Error = () =>
    new Error(`Request timed out after ${timeoutMs}ms`),
): Promise<T> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return promise
  }
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(createError())
    }, timeoutMs)

    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (error) => {
        clearTimeout(timer)
        reject(error)
      },
    )
  })
}
