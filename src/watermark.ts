import type { Clip } from './api'

export type Mark = {
  mode: 'fixed' | 'track' | 'linear'
  mask: 'box' | 'light' | 'dark' | 'ai'
  bevel?: number
  ink?: 'solid' | 'light' | 'dark'
  threshold?: number
  x: number
  y: number
  w: number
  h: number
  tx: number
  ty: number
  expand: number
  confidence: number
  start: number
  end: number | null
  sample: number
}
export type MarkMap = Record<string, Mark[]>
export const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v))
export const clamp = (v: number, low: number, high: number) => Math.min(high, Math.max(low, v))
export function validate(m: Mark, c: Clip) {
  if (
    !m ||
    !['fixed', 'track', 'linear'].includes(m.mode) ||
    !['box', 'light', 'dark', 'ai'].includes(m.mask) ||
    !['solid', 'light', 'dark'].includes(m.ink ?? 'solid') ||
    !Number.isInteger(m.threshold ?? 12) ||
    (m.threshold ?? 12) < 5 ||
    (m.threshold ?? 12) > 60 ||
    ![m.x, m.y, m.w, m.h, m.tx, m.ty, m.expand, m.confidence, m.start, m.sample, m.end ?? c.duration].every(
      Number.isFinite,
    )
  )
    return '请填写有效参数'
  if (
    m.w * c.width < 6 ||
    m.h * c.height < 6 ||
    m.w * m.h > 0.35 ||
    m.w > 0.95 ||
    m.h > 0.95 ||
    m.x < 0 ||
    m.y < 0 ||
    m.x + m.w > 1.000001 ||
    m.y + m.h > 1.000001 ||
    (m.mode === 'linear' && (m.tx < 0 || m.ty < 0 || m.tx + m.w > 1.000001 || m.ty + m.h > 1.000001))
  )
    return '框选范围需在画面内，至少 6×6 像素，最多占画面 35%'
  if (
    m.start < 0 ||
    m.start >= (m.end ?? c.duration) ||
    (m.end ?? 0) > c.duration ||
    m.sample < 0 ||
    m.sample >= c.duration
  )
    return '时间区间或取样点超出视频时长'
  if (
    m.confidence < 0.3 ||
    m.confidence > 0.95 ||
    !Number.isInteger(m.expand) ||
    m.expand < 0 ||
    m.expand > 10 ||
    !Number.isInteger(m.bevel ?? 0) ||
    (m.bevel ?? 0) < 0 ||
    (m.bevel ?? 0) > 25
  )
    return '请检查匹配阈值和扩展范围'
  return ''
}
export function currentMarks(clips: Clip[], marks: MarkMap) {
  const out: MarkMap = {}
  for (const c of clips) {
    const list = marks?.[c.id]
    if (Array.isArray(list) && list.length > 0 && list.length <= 8 && list.every((m) => !validate(m, c)))
      out[c.id] = list
  }
  return out
}
