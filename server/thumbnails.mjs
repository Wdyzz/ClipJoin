import { ffmpeg, inputFlags, run } from './media.mjs'

let thumbAvailable = 2
const thumbWaiting = []
function waitForThumbSlot(signal) {
  return new Promise((resolve) => {
    const start = () => {
      signal.removeEventListener('abort', cancel)
      resolve(true)
    }
    const cancel = () => {
      thumbWaiting.splice(thumbWaiting.indexOf(start), 1)
      resolve(false)
    }
    thumbWaiting.push(start)
    signal.addEventListener('abort', cancel, { once: true })
  })
}

async function renderThumb(f, signal) {
  if (thumbAvailable) thumbAvailable--
  else if (!(await waitForThumbSlot(signal))) return false
  try {
    signal.throwIfAborted()
    await run(
      ffmpeg,
      [
        '-v', 'error', '-nostdin', ...inputFlags,
        '-threads', '2', '-i', f.path, '-map', '0:' + f.v.index,
        '-frames:v', '1', '-filter_threads', '1',
        '-vf', 'scale=160:90:force_original_aspect_ratio=decrease,pad=160:90:-1:-1',
        '-update', '1', f.thumb,
      ],
      { timeout: 10000, signal },
    )
    return true
  } catch {
    f.info.thumbnail = false
    return false
  } finally {
    const next = thumbWaiting.shift()
    if (next) {
      next()
    } else {
      thumbAvailable++
    }
  }
}

export function getThumbnail(file) {
  if (!file.thumbnailTask) {
    file.thumbnailController = new AbortController()
    file.thumbnailTask = renderThumb(file, file.thumbnailController.signal)
  }
  return file.thumbnailTask
}
