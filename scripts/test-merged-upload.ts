/**
 * Single merged upload: merged-clock detection + shifting movie times back to the clip clock.
 * Run: npx tsx scripts/test-merged-upload.ts
 */
import assert from 'node:assert/strict'
import { movieRangesSecInHissa2, shiftMovieTimestampsInHissa2 } from '../lib/studio-clip-offset'
import { looksLikeMergedClock } from '../lib/studio-merged-upload'

// Window sits at 10:00-14:30 inside the merged video
const range = { startSec: 600, endSec: 870 }
const mergedAns = [
  'HISSA 1',
  'foo',
  'HISSA 2',
  'Short 00:00.000 - 00:05.000 --> Movie 10:05.000 - 10:10.000 (14520-14640 frames)',
  'Short 00:05.000 - 00:09.000 --> Movie 12:00.500 - 12:04.500',
  'Short 00:09.000 - 00:12.000 --> NOT FOUND',
].join('\n')

const ranges = movieRangesSecInHissa2(mergedAns)
assert.deepEqual(ranges, [
  { start: 605, end: 610 },
  { start: 720.5, end: 724.5 },
])
assert.equal(looksLikeMergedClock(ranges, range), true, 'merged-clock answer detected')

const fixed = shiftMovieTimestampsInHissa2(mergedAns, -Math.round(range.startSec * 24))
assert.match(fixed, /Movie 00:05\.000 - 00:10\.000 \(120-240 frames\)/)
assert.match(fixed, /Movie 02:00\.500 - 02:04\.500/)
assert.match(fixed, /HISSA 1\nfoo/, 'HISSA 1 untouched')
assert.match(fixed, /NOT FOUND/)

// Clip-clock answers and the first window (offset 0) are never shifted
const clipAns = 'HISSA 2\nShort 00:00.000 - 00:05.000 --> Movie 00:05.000 - 00:10.000'
assert.equal(looksLikeMergedClock(movieRangesSecInHissa2(clipAns), range), false)
assert.equal(looksLikeMergedClock(ranges, { startSec: 0, endSec: 270 }), false)

// Negative results are clamped at 0 (frames never below 0)
assert.match(shiftMovieTimestampsInHissa2('HISSA 2\nShort 00:00.000 - 00:01.000 --> Movie 00:01.000 - 00:02.000', -48), /Movie 00:00\.000 - 00:00\.000 \(0-0 frames\)/)

console.log('ALL TESTS PASSED: merged upload clock detection + shift')
