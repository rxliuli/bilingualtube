import { expect, it } from 'vitest'
import {
  findMatchingSubtitle,
  getCuesToTranslate,
  shouldTriggerTranslation,
} from './cues-utils'
import type { TranslationToken } from '../store'

// Correctly handle
it('getCuesToTranslate filters cues correctly', () => {
  const r = getCuesToTranslate(
    [
      {
        start: 2.11,
        end: 13.36,
        text: "[Music] What's wrong, Twilight? It doesn't seem that my new role as a princess equates",
      },
      {
        start: 8.16,
        end: 19.039,
        text: 'to all that much. I am Lord Derek, and I will take what should have been mine',
      },
    ],
    5.913815,
  )
  expect(r).length(2)
})

it('defers non-active lookahead cues straddling an in-progress restoration frontier without blocking the active cue', () => {
  const cues: TranslationToken[] = [
    { start: 10, end: 15, text: 'Active restored cue.' },
    { start: 15, end: 18, text: 'Another restored cue.' },
    { start: 18, end: 21, text: 'It would seem the theatrics' }, // straddles frontier at 20.5s
    { start: 23, end: 27, text: 'Later tail cue.' },
  ]

  const batch = getCuesToTranslate(cues, 12, { restorationFrontierTime: 20.5 })
  expect(batch.map((c) => c.text)).toEqual([
    'Active restored cue.',
    'Another restored cue.',
    'Later tail cue.',
  ])

  // Once the active cue itself straddles the frontier, still translate it immediately.
  const activeBatch = getCuesToTranslate(cues, 19, {
    restorationFrontierTime: 20.5,
  })
  expect(activeBatch.map((c) => c.text)).toEqual([
    'It would seem the theatrics',
    'Later tail cue.',
  ])

  // Once restoration completes (frontier === null), all cues are eligible.
  expect(shouldTriggerTranslation(cues, 18, { restorationFrontierTime: null })).toBe(
    true,
  )
})

// Correctly handle findMatchingSubtitle
it('findMatchingSubtitle finds the correct cue', () => {
  const cues: TranslationToken[] = [
    {
      start: 2.11,
      end: 13.36,
      text: "[Music] What's wrong, Twilight? It doesn't seem that my new role as a princess equates",
    },
    {
      start: 8.16,
      end: 19.039,
      text: 'to all that much. I am Lord Derek, and I will take what should have been mine',
    },
  ]
  const r = findMatchingSubtitle(cues, 10)
  expect(r).toEqual(cues[0])
})
