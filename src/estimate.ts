import { bytes, type Estimate, type Plan } from './api'

export function timeRange([low, high]: Estimate['seconds']) {
  const [unit, label] = low >= 3600 ? [3600, '小时'] : low >= 60 ? [60, '分钟'] : [1, '秒']
  const precision = unit > 1 && high < unit * 10 ? 10 : 1
  const first = Math.floor((low / unit) * precision) / precision
  const last = Math.ceil((high / unit) * precision) / precision
  return (first === last ? '约 ' + first : first + '–' + last) + ' ' + label
}

export function sizeRange([low, high]: Estimate['bytes']) {
  const first = bytes(low)
  const last = bytes(high)
  if (first === last) return '约 ' + first
  const [value, unit] = first.split(' ')
  return (last.endsWith(' ' + unit) ? value : first) + '–' + last
}

// Model the queue in submission order, assigning each task to the next free slot.
export function batchEstimate(plans: Plan[], concurrency: number): Estimate | undefined {
  if (!plans.length || plans.some((p) => !p.estimate || p.blocked)) return
  const estimates = plans.map((p) => p.estimate!)
  function elapsed(bound: 0 | 1) {
    const lanes = Array<number>(Math.max(1, Math.min(concurrency, plans.length))).fill(0)
    for (const item of estimates) {
      const next = lanes.indexOf(Math.min(...lanes))
      lanes[next] += item.seconds[bound]
    }
    return Math.max(...lanes)
  }
  const total = (bound: 0 | 1) => estimates.reduce((sum, e) => sum + e.bytes[bound], 0)
  return {
    seconds: [elapsed(0), elapsed(1)],
    bytes: [total(0), total(1)],
    samples: 0,
  }
}
