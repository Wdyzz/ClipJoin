export type AudioTrack = {
  index: number
  codec: string
  channels: number
  language: string
  duration: number
}
export type Clip = {
  fps: number
  local?: boolean
  id: string
  name: string
  format: string
  width: number
  height: number
  duration: number
  size: number
  codec: string
  audio?: string
  audios: AudioTrack[]
  thumbnail: boolean
}
export type Config = {
  timeline?: boolean
  version?: string
  desktop?: boolean
  smartMerge?: boolean
  deleteResult?: boolean
  nvPresets?: string[]
  storage?: string
  outputDir?: string
  limits: {
    parallelUploads?: number
    file: number
    total: number
    count: number
    hours: number
    remaining: number
    free: number
    reserve: number
    used: number
    slots: number
  }
  devices: { engine: string; scale: boolean }[]
}
export type Plan = {
  trimmed?: boolean
  duration: number
  copy: boolean
  copyVideo?: boolean
  partial?: boolean
  blocked: boolean
  width: number
  height: number
  reasons: string[]
  acceleration: string
  encoder: string
  nvPreset?: 'p2' | 'p4' | 'p6'
  codec: string
  cuda: boolean
  parallel: boolean
  decode?: 'gpu' | 'cpu'
  copyAudio: boolean
  gpuScale: boolean
  warning: string
}
export type Job = {
  savedPath?: string
  saveError?: string
  id: string
  plan: Plan
  acceleration: string
  status: 'running' | 'done' | 'failed' | 'cancelled'
  stage: string
  percent: number
  elapsed: number
  speed?: number
  eta?: number | null
  error?: string
  result?: Clip
}
export async function api<T>(path: string, body?: object, method = body ? 'POST' : 'GET'): Promise<T> {
  const res = await fetch('/api/' + path, {
    method,
    headers: { 'X-ClipJoin': '1', ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(path.startsWith('local/') ? 900000 : 15000),
  })
  if (res.status === 204) return undefined as T
  const data = await res.json().catch(() => ({ error: '服务响应异常' }))
  if (!res.ok || (data.error && !data.status)) throw new Error(data.error || '请求失败')
  return data
}
export function upload(file: File, progress: (n: number) => void): Promise<Clip> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest()
    xhr.open('POST', '/api/files?name=' + encodeURIComponent(file.name))
    xhr.setRequestHeader('Content-Type', 'application/octet-stream')
    xhr.setRequestHeader('X-ClipJoin', '1')
    xhr.responseType = 'json'
    xhr.upload.onprogress = (e) => progress(e.loaded)
    xhr.onload = () =>
      xhr.status === 201 ? resolve(xhr.response) : reject(new Error(xhr.response?.error || '上传失败'))
    xhr.onerror = () => reject(new Error('上传中断'))
    xhr.send(file)
  })
}
export function bytes(n: number) {
  if (!n) return '0 B'
  const i = Math.min(4, Math.floor(Math.log(n) / Math.log(1024)))
  return Number((n / 1024 ** i).toFixed(2)) + ' ' + ['B', 'KB', 'MB', 'GB', 'TB'][i]
}
export function clock(n: number) {
  const t = Math.floor(n || 0)
  return [Math.floor(t / 3600), Math.floor(t / 60) % 60, t % 60]
    .map((x) => String(x).padStart(2, '0'))
    .join(':')
}
export const collator = new Intl.Collator('zh-CN', { numeric: true, sensitivity: 'base' })
export const extensions = 'mp4,m4v,mkv,webm,mov,avi,ts,m2ts,mts,flv,wmv,mpg,mpeg,3gp,ogv'.split(',')
