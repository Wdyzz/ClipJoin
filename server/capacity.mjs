export const MiB = 1024 ** 2
const GiB = 1024 * MiB

// Leave space for the OS and other apps even on a nearly full working volume.
export function diskSpace({ bavail, blocks, bsize }) {
  const free = Math.max(0, bavail * bsize)
  const reserve = Math.min(20 * GiB, Math.max(GiB, Math.ceil(blocks * bsize * 0.05)))
  return { free, reserve }
}

export function outputBudget(bytes, copy) {
  return Math.ceil(bytes * (copy ? 1.02 : 2))
}

// Disk free space already reflects written bytes. Subtract only future writes there.
// An explicit storage quota, in contrast, must cover both existing and future files.
export function capacity(disk, files, jobs, owner, caps = {}) {
  const { free, reserve } = diskSpace(disk)
  let used = 0,
    localSize = 0,
    count = 0,
    idle = 0,
    outstanding = 0,
    committed = 0
  for (const file of files.values()) {
    if (file.owner === owner) {
      if (!file.local) used += file.size
      else localSize += file.size
      count++
    }
    if (file.local) continue
    if (!file.refs) idle += file.size
    committed += file.size
    if (!file.info) outstanding += Math.max(0, file.size - (file.writer?.bytesWritten ?? 0))
  }
  for (const job of jobs.values()) {
    if (job.state.status === 'running' || job.state.status === 'queued') {
      const written = job.written ?? 0
      outstanding += Math.max(0, job.budget - written)
      committed += Math.max(job.budget, written)
    } else {
      committed += job.state.result?.size ?? 0
    }
  }
  const headroom = Math.max(
    0,
    Math.min(free - reserve - outstanding, (caps.storage ?? Infinity) - committed),
  )
  // Each new input needs its own copy and twice its size for a possible transcode.
  const additional = Math.max(0, Math.floor((headroom - outputBudget(idle, false)) / 3))
  const total = Math.min(used + additional, Math.max(0, (caps.total ?? Infinity) - localSize))
  const remaining = Math.max(0, total - used)
  const file = Math.min(Math.floor(total * 0.8), remaining, caps.file ?? Infinity)
  return { free, reserve, file, total, remaining, used, count, headroom }
}
