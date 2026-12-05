/**
 * Token-count probe gate for the single merged upload (no browser, no YouTube):
 *  - the first window to arrive becomes the probe, the others wait
 *  - when the probe's token count works, every waiting window starts
 *  - when the probe window stops being worked on (failed / re-queued), a waiting window takes over
 *  - sidecar ready time is kept per video id
 *
 * Run: DATA_DIR=$(mktemp -d) npx tsx scripts/test-merged-token-gate.ts
 * (outside the Next.js server, `server-only` may need a stub on NODE_PATH: a folder
 * server-only/ with index.js = `module.exports = {}`.)
 */
import fs from 'fs'
import os from 'os'
import path from 'path'

if (!process.env.DATA_DIR) process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'cmt-gate-'))

async function main() {
  const { StudioParallelManager } = await import('../lib/studio-parallel-manager')
  const clips = await import('../lib/studio-window-clips')

  let failures = 0
  const check = (cond: boolean, label: string) => {
    if (cond) console.log(`  ok   ${label}`)
    else {
      failures += 1
      console.log(`  FAIL ${label}`)
    }
  }

  // ---- sidecar ready time ----
  const dir = path.join(process.env.DATA_DIR!, 'media', 'gatetest', 'clips')
  fs.mkdirSync(dir, { recursive: true })
  const mergedPath = path.join(dir, 'win-0-merged-abc.mp4')
  fs.writeFileSync(mergedPath, 'x')
  fs.writeFileSync(mergedPath.replace(/\.mp4$/, '.json'), JSON.stringify({ ytUrl: 'https://youtu.be/AAAAAAAAAAA', ytVideoId: 'AAAAAAAAAAA' }))
  check(clips.readClipYtReadyAt(mergedPath, 'AAAAAAAAAAA') === null, 'no ready time before it is saved')
  clips.saveClipYtReadyAt(mergedPath, 'AAAAAAAAAAA', 1000)
  clips.saveClipYtReadyAt(mergedPath, 'AAAAAAAAAAA', 2000)
  check(clips.readClipYtReadyAt(mergedPath, 'AAAAAAAAAAA') === 1000, 'first ready time is kept')
  check(clips.readClipYtReadyAt(mergedPath, 'BBBBBBBBBBB') === null, 'other video id has no ready time')
  clips.saveClipYtReadyAt(mergedPath, 'BBBBBBBBBBB', 3000)
  check(clips.readClipYtReadyAt(mergedPath, 'BBBBBBBBBBB') === null, 'ready time is not saved for a different video id')

  // ---- gate ----
  const mgr = new StudioParallelManager('gatetest-scan')
  type W = { id: string; windowNumber: number; status: string; stage?: string; summaryText?: string }
  const m = mgr as unknown as {
    windows: W[]
    mergedTokenGate: { videoId: string; open: boolean; proberWindowId: string | null } | null
    stoppingAll: boolean
    waitForMergedTokenGate: (w: W, workerId: string, range: string) => Promise<'open' | 'probe' | 'stopped'>
    openMergedTokenGate: (w: W, workerId: string, range: string, tokens: number) => void
    persistStateToDisk: () => void
  }
  m.persistStateToDisk = () => {}
  const wins: W[] = [1, 2, 3].map((n) => ({ id: `W0${n}`, windowNumber: n, status: 'SETUP' }))
  m.windows = wins as never
  m.mergedTokenGate = { videoId: 'AAAAAAAAAAA', open: false, proberWindowId: null }

  const r1 = await m.waitForMergedTokenGate(wins[0], 'W01', 'a')
  check(r1 === 'probe', 'first window becomes the probe')
  let r2 = null as string | null
  let r3 = null as string | null
  void m.waitForMergedTokenGate(wins[1], 'W02', 'b').then((r) => (r2 = r))
  void m.waitForMergedTokenGate(wins[2], 'W03', 'c').then((r) => (r3 = r))
  await new Promise((r) => setTimeout(r, 2500))
  check(r2 === null && r3 === null, 'other windows wait while the probe runs')

  // probe window fails (no longer in flight) -> one waiting window takes over
  wins[0].status = 'FAILED'
  await new Promise((r) => setTimeout(r, 4500))
  const takers = [r2, r3].filter((x) => x === 'probe').length
  check(takers === 1, 'exactly one waiting window takes over the probe')
  const stillWaiting = [r2, r3].filter((x) => x === null).length
  check(stillWaiting === 1, 'the other one keeps waiting')

  // new probe's token count works -> gate opens -> the last one starts
  const prober = wins.find((w) => w.id === m.mergedTokenGate?.proberWindowId)!
  m.openMergedTokenGate(prober, 'W0x', 'x', 123456)
  await new Promise((r) => setTimeout(r, 2500))
  check([r2, r3].includes('open'), 'waiting window starts once the token count works')
  check((await m.waitForMergedTokenGate(wins[0], 'W01', 'a')) === 'open', 'later windows pass an open gate')

  // stop while waiting
  m.mergedTokenGate = { videoId: 'AAAAAAAAAAA', open: false, proberWindowId: 'W02' }
  wins[1].status = 'RUNNING'
  let r4 = null as string | null
  void m.waitForMergedTokenGate(wins[2], 'W03', 'c').then((r) => (r4 = r))
  await new Promise((r) => setTimeout(r, 500))
  m.stoppingAll = true
  await new Promise((r) => setTimeout(r, 2500))
  check(r4 === 'stopped', 'a waiting window returns on stop')

  if (failures > 0) {
    console.log(`\n${failures} FAILED`)
    process.exit(1)
  }
  console.log('\nALL TESTS PASSED: merged token gate + ready time sidecar')
  process.exit(0)
}

void main()
