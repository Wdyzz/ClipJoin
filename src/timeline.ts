import type { Clip } from './api'
export type Cut = { start: number; end: number }
export type Ranges = Record<string, Cut[]>
export const full = (clip: Clip): Cut[] => [{ start: 0, end: clip.duration }]
export const lengthOf = (cut: Cut) => cut.end - cut.start
export const kept = (clip: Clip, ranges: Ranges) =>
  ranges[clip.id]?.reduce((n, c) => n + lengthOf(c), 0) ?? clip.duration
export const minSpan = (clip: Clip) => Math.min(clip.duration, Math.max(0.1, 1 / (clip.fps || 25)))
export const edited = (clip: Clip, ranges: Ranges) => kept(clip, ranges) < clip.duration - 1e-8

export function stamp(seconds: number) {
  const ms = Math.round(seconds * 1000)
  const two = (n: number) => String(Math.floor(n)).padStart(2, '0')
  return (
    two(ms / 3600000) +
    ':' +
    two((ms / 60000) % 60) +
    ':' +
    two((ms / 1000) % 60) +
    '.' +
    String(ms % 1000).padStart(3, '0')
  )
}
export function readTime(value: string) {
  const fields = value.trim().split(':')
  if (
    fields.length > 3 ||
    fields.some(
      (n, i) =>
        !/^\d+(\.\d+)?$/.test(n) || (i > 0 && +n >= 60) || (i < fields.length - 1 && n.includes('.')),
    )
  )
    return NaN
  return fields.reduce((sum, n) => sum * 60 + Number(n), 0)
}
export function compact(clips: Clip[], ranges: Ranges) {
  const out: Ranges = {}
  for (const c of clips) {
    const cuts = ranges?.[c.id]
    if (!Array.isArray(cuts) || !cuts.length) continue
    if (
      cuts.every(
        (r, i) =>
          r &&
          Number.isFinite(r.start) &&
          Number.isFinite(r.end) &&
          r.start >= 0 &&
          r.end <= c.duration &&
          lengthOf(r) + 1e-8 >= minSpan(c) &&
          (!i || r.start >= cuts[i - 1].end),
      ) &&
      (cuts.length > 1 || cuts[0].start !== 0 || cuts[0].end !== c.duration)
    )
      out[c.id] = cuts.map(({ start, end }) => ({ start, end }))
  }
  return out
}
// Subtract suggested cut intervals from the current selection. Only narrows:
// existing user cuts are intersected, never widened.
export function applyCuts(clip: Clip, ranges: Ranges, cuts: Cut[]) {
  const spans = ranges[clip.id]?.length ? ranges[clip.id] : full(clip)
  const result: Cut[] = []
  for (const span of spans) {
    let pieces = [{ ...span }]
    for (const cut of cuts) {
      const from = Math.max(0, cut.start)
      const to = Math.min(clip.duration, cut.end)
      if (!(to > from)) continue
      pieces = pieces.flatMap((piece) => {
        const left = { start: piece.start, end: Math.min(piece.end, from) }
        const right = { start: Math.max(piece.start, to), end: piece.end }
        return [left, right].filter((part) => part.end - part.start > 1e-8)
      })
    }
    result.push(...pieces)
  }
  const keptSpans = result.filter((part) => lengthOf(part) + 1e-8 >= minSpan(clip))
  return keptSpans.length ? keptSpans : undefined
}
