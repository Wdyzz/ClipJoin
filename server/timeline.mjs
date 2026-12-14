import { check } from './plan.mjs'

// Intervals are half-open, measured in seconds on the original source timeline.
// Adjacent splits can be rejoined without changing the original stream.
export function segments(files, ranges, maxSegments) {
  if (ranges === undefined) return files
  check(
    ranges &&
      typeof ranges === 'object' &&
      !Array.isArray(ranges) &&
      Object.keys(ranges).every((id) => files.some((f) => f.id === id)),
    '剪辑素材无效',
  )
  let count = 0
  return files.flatMap((file) => {
    if (!Object.hasOwn(ranges, file.id)) return [file]
    const input = ranges[file.id]
    const duration = file.info.duration
    check(Array.isArray(input) && input.length > 0, '每个视频至少保留一个区间')
    const output = []
    for (const cut of input) {
      check(++count <= maxSegments, '剪辑片段过多')
      const { start, end } = cut || {}
      const last = output.at(-1)
      check(
        Number.isFinite(start) &&
          Number.isFinite(end) &&
          start >= 0 &&
          end <= duration &&
          end - start + 1e-8 >= Math.min(duration, Math.max(0.1, 1 / file.info.fps)) &&
          (!last || start >= last.end),
        '剪辑区间越界、重叠或过短',
      )
      if (last && last.end === start) last.end = end
      else output.push({ start, end })
    }
    return output.map(({ start, end }) => {
      if (start === 0 && end === duration) return file
      return {
        ...file,
        seek: start,
        trimmed: true,
        sourceDuration: duration,
        info: { ...file.info, duration: end - start },
      }
    })
  })
}
