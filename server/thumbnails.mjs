import { ffmpeg, inputFlags, run } from './media.mjs'

// Keep thumbnail decoders independent of upload slots. Requests for a given clip
// share a single render, even when two tabs display the same list.
let available = 2
const waiting = []

// A removed clip should not wait behind other clips before its files can be freed.
function waitForSlot(signal) {
  return new Promise((resolve) => {
    const start = () => {
      signal.removeEventListener('abort', cancel)
      resolve(true)
    }
    const cancel = () => {
      waiting.splice(waiting.indexOf(start), 1)
      resolve(false)
    }
    waiting.push(start)
    signal.addEventListener('abort', cancel, { once: true })
  })
}

async function render(f, signal) {
  if (available) available--
  else if (!(await waitForSlot(signal))) return false
  try {
    signal.throwIfAborted()
    await run(
      ffmpeg,
      [
        '-v',
        'error',
        '-nostdin',
        ...inputFlags,
        '-threads',
        '2',
        '-i',
        f.path,
        '-map',
        '0:' + f.v.index,
        '-frames:v',
        '1',
        '-filter_threads',
        '1',
        '-vf',
        'scale=160:90:force_original_aspect_ratio=decrease,pad=160:90:-1:-1',
        '-update',
        '1',
        f.thumb,
      ],
      { timeout: 10000, signal },
    )
    return true
  } catch {
    f.info.thumbnail = false
    return false
  } finally {
    const next = waiting.shift()
    if (next) next()
    else available++
  }
}

export function getThumbnail(file) {
  if (!file.thumbnailTask) {
    file.thumbnailController = new AbortController()
    file.thumbnailTask = render(file, file.thumbnailController.signal)
  }
  return file.thumbnailTask
}
