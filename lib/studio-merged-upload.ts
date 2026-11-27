/**
 * Single merged YouTube upload for a parallel window scan.
 *
 * Instead of uploading every window clip separately, all window clips of the scan are joined
 * (ffmpeg concat, stream copy — every clip is encoded the same way) into ONE video, which is
 * uploaded once. Each window then attaches that one link in AI Studio and sets its own
 * Start / End time = where its clip sits inside the merged video.
 *
 * The merged file lives next to the window clips as `win-0-merged-<key>.mp4` so the normal
 * clip sidecar (`win-0-merged-<key>.json`) keeps its YouTube link, exactly like a window clip.
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { probeDuration } from './ffmpeg'
import { runFfmpeg, type CancelToken } from './ffmpeg-pool'
import { getScanWindowClipsDir } from './studio-window-clips'

/** Window number used for the merged video (title cmt-<scan>-w0, sidecar win-0-*.json). */
export const MERGED_WINDOW_NUMBER = 0

export interface MergedWindowEntry {
  windowNumber: number
  clipPath: string
  /** Where this window's clip starts inside the merged video (seconds). */
  offsetSec: number
  durationSec: number
}

export interface MergedWindowsVideo {
  mergedPath: string
  key: string
  totalSec: number
  sizeBytes: number
  entries: MergedWindowEntry[]
}

interface MergedManifest extends MergedWindowsVideo {
  version: 1
  createdAt: number
}

function manifestPathFor(clipsDir: string, key: string): string {
  return path.join(clipsDir, `merged-${key}.manifest.json`)
}

function mergedKey(clips: { windowNumber: number; clipPath: string }[]): string {
  const h = crypto.createHash('sha1')
  for (const c of clips) {
    let size = 0
    let mtime = 0
    try {
      const st = fs.statSync(c.clipPath)
      size = st.size
      mtime = Math.round(st.mtimeMs)
    } catch {
      /* missing clip -> different key */
    }
    h.update(`${c.windowNumber}|${path.basename(c.clipPath)}|${size}|${mtime}\n`)
  }
  return h.digest('hex').slice(0, 10)
}

function readManifest(file: string, key: string): MergedWindowsVideo | null {
  try {
    if (!fs.existsSync(file)) return null
    const m = JSON.parse(fs.readFileSync(file, 'utf8')) as MergedManifest
    if (m.version !== 1 || m.key !== key || !fs.existsSync(m.mergedPath)) return null
    if (fs.statSync(m.mergedPath).size !== m.sizeBytes) return null
    return { mergedPath: m.mergedPath, key: m.key, totalSec: m.totalSec, sizeBytes: m.sizeBytes, entries: m.entries }
  } catch {
    return null
  }
}

/** Remove merged videos / manifests of an older window set (their YouTube sidecars go too). */
function removeOldMergedFiles(clipsDir: string, keepKey: string): void {
  let files: string[] = []
  try {
    files = fs.readdirSync(clipsDir)
  } catch {
    return
  }
  for (const f of files) {
    const isMerged = /^win-0-merged-([0-9a-f]+)\.(mp4|json|tmp\.mp4)$/i.exec(f)
    const isManifest = /^merged-([0-9a-f]+)\.manifest\.json$/i.exec(f)
    const key = (isMerged || isManifest)?.[1]
    if (key && key !== keepKey) {
      try {
        fs.rmSync(path.join(clipsDir, f), { force: true })
      } catch {
        /* ignore */
      }
    }
  }
}

/**
 * Join the given window clips (sorted by window number) into one MP4 and return where each
 * window sits inside it. Cached: the same clips give the same merged file and offsets.
 */
export async function buildMergedWindowsVideo(
  scanId: string,
  clipsIn: { windowNumber: number; clipPath: string }[],
  opts?: { token?: CancelToken },
): Promise<MergedWindowsVideo> {
  const clips = [...clipsIn].sort((a, b) => a.windowNumber - b.windowNumber)
  if (clips.length === 0) throw new Error('No window clips to merge')
  const clipsDir = getScanWindowClipsDir(scanId)
  fs.mkdirSync(clipsDir, { recursive: true })

  const key = mergedKey(clips)
  const manifestPath = manifestPathFor(clipsDir, key)
  const cached = readManifest(manifestPath, key)
  if (cached) return cached
  removeOldMergedFiles(clipsDir, key)

  // Offsets = running sum of each clip's real file duration. The concat demuxer places every
  // next file exactly at the previous file's duration, so these are the merged-video times.
  const entries: MergedWindowEntry[] = []
  let offset = 0
  for (const c of clips) {
    const dur = await probeDuration(c.clipPath)
    entries.push({ windowNumber: c.windowNumber, clipPath: c.clipPath, offsetSec: offset, durationSec: dur })
    offset += dur
  }

  const mergedPath = path.join(clipsDir, `win-0-merged-${key}.mp4`)
  const tmpPath = path.join(clipsDir, `win-0-merged-${key}.tmp.mp4`)
  const listPath = path.join(clipsDir, `merged-${key}.concat.txt`)
  fs.writeFileSync(
    listPath,
    clips.map((c) => `file '${path.resolve(c.clipPath).replace(/'/g, "'\\''")}'`).join('\n') + '\n',
    'utf8',
  )
  try {
    fs.rmSync(tmpPath, { force: true })
    await runFfmpeg(
      ['-y', '-f', 'concat', '-safe', '0', '-i', listPath, '-c', 'copy', '-movflags', '+faststart', '-f', 'mp4', tmpPath],
      { label: `merge ${clips.length} window clips`, token: opts?.token },
    )
    const mergedDur = await probeDuration(tmpPath)
    if (Math.abs(mergedDur - offset) > 2) {
      throw new Error(
        `Merged video length ${mergedDur.toFixed(2)}s does not match the clips (${offset.toFixed(2)}s)`,
      )
    }
    fs.renameSync(tmpPath, mergedPath)
  } catch (err) {
    try {
      fs.rmSync(tmpPath, { force: true })
    } catch {
      /* ignore */
    }
    throw err
  } finally {
    try {
      fs.rmSync(listPath, { force: true })
    } catch {
      /* ignore */
    }
  }

  const result: MergedWindowsVideo = {
    mergedPath,
    key,
    totalSec: offset,
    sizeBytes: fs.statSync(mergedPath).size,
    entries,
  }
  const manifest: MergedManifest = { version: 1, createdAt: Date.now(), ...result }
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8')
  return result
}

/**
 * The model may report movie times on the merged video's clock (offset..offset+duration)
 * instead of the clip's own clock (0..duration). Returns true when every movie time fits the
 * merged clock and at least one is clearly past the clip's own length.
 */
export function looksLikeMergedClock(
  movieTimesSec: { start: number; end: number }[],
  range: { startSec: number; endSec: number },
): boolean {
  if (movieTimesSec.length === 0 || range.startSec < 1) return false
  const dur = range.endSec - range.startSec
  const allInMerged = movieTimesSec.every((t) => t.start >= range.startSec - 5 && t.end <= range.endSec + 10)
  const someBeyondClip = movieTimesSec.some((t) => t.end > dur + 10 || t.start > dur + 5)
  return allInMerged && someBeyondClip
}
