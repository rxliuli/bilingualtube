import type { TranslationToken } from '../store'

const MAX_CUES_TO_TRANSLATE = 10
const FRONTIER_GUARD_MARGIN_SEC = 1

export interface CueTranslationOptions {
  /**
   * End timestamp (seconds) of the in-progress punctuation restoration prefix.
   * Non-active lookahead cues straddling this seam are deferred until the next
   * restoration window completes them so half-cut sentences aren't sent to the
   * translation API.
   */
  restorationFrontierTime?: number | null
}

function isUnsettledFrontierCue(
  cue: TranslationToken,
  activeCue: TranslationToken | null,
  restorationFrontierTime: number | null | undefined,
): boolean {
  if (restorationFrontierTime == null) return false
  if (cue === activeCue) return false
  return (
    cue.start <= restorationFrontierTime + FRONTIER_GUARD_MARGIN_SEC &&
    cue.end >= restorationFrontierTime - FRONTIER_GUARD_MARGIN_SEC
  )
}

export function shouldTriggerTranslation(
  cues: TranslationToken[],
  currentTime: number,
  options?: CueTranslationOptions,
): boolean {
  const frontier = options?.restorationFrontierTime
  const activeCue =
    frontier != null ? findMatchingSubtitle(cues, currentTime) : null
  // Check if there are any untranslated cues in the next MAX_CUES_TO_TRANSLATE cues
  const futureCues = cues.filter((cue) => cue.end >= currentTime)
  const nextCues = futureCues.slice(0, MAX_CUES_TO_TRANSLATE)
  return nextCues.some(
    (cue) =>
      !cue.translated && !isUnsettledFrontierCue(cue, activeCue, frontier),
  )
}

export function getCuesToTranslate(
  cues: TranslationToken[],
  currentTime: number,
  options?: CueTranslationOptions,
): TranslationToken[] {
  const frontier = options?.restorationFrontierTime
  const activeCue =
    frontier != null ? findMatchingSubtitle(cues, currentTime) : null
  // Get the next MAX_CUES_TO_TRANSLATE untranslated cues from current time
  return cues
    .filter(
      (cue) =>
        cue.end >= currentTime &&
        !cue.translated &&
        !isUnsettledFrontierCue(cue, activeCue, frontier),
    )
    .slice(0, MAX_CUES_TO_TRANSLATE)
}

// Find matching subtitle based on current time
export function findMatchingSubtitle(
  cues: TranslationToken[],
  currentTime: number,
) {
  for (const cue of cues) {
    if (currentTime >= cue.start - 0.1 && currentTime <= cue.end - 0.1) {
      return cue
    }
  }
  return null
}
