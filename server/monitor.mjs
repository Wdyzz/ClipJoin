import { spawn } from 'node:child_process'
import { cpus } from 'node:os'
import { run } from './media.mjs'

// Sampling is on demand: the frontend polls while the widget is visible, and the
// expensive streaming probes (nvidia-smi dmon, PowerShell disk counters) stop
// themselves after a short idle period.

const clamp = (n) => Math.max(0, Math.min(100, n))
const round = (n, d = 0) => Number(n.toFixed(d))
const number = (v) => {
  const n = Number(v)
  return Number.isFinite(n) ? n : null
}

// --- CPU ---------------------------------------------------------------
// os.cpus() deltas are cheap, so a rolling 1s sampler keeps the latest value
// ready without making the request wait.
function cpuSnapshot() {
  let idle = 0,
    total = 0
  for (const core of cpus()) {
    for (const key of ['user', 'nice', 'sys', 'idle', 'irq']) total += core.times[key] || 0
    idle += core.times.idle
  }
  return { idle, total }
}
let previous = cpuSnapshot()
let cpu = { usage: 0, cores: cpus().length, model: (cpus()[0]?.model || 'CPU').trim() }
setInterval(() => {
  const now = cpuSnapshot()
  const total = now.total - previous.total
  const idle = now.idle - previous.idle
  previous = now
  if (total > 0) cpu = { ...cpu, usage: clamp(round((1 - idle / total) * 100)) }
}, 1000).unref()

// --- Streaming child processes ----------------------------------------
const live = new Set()
const lastUse = { at: 0 }

function launch(kind, command, args, onLine) {
  if (live.has(kind)) return
  let child
  try {
    child = spawn(command, args, {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
  } catch {
    return
  }
  live.add(kind)
  let buffer = ''
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (chunk) => {
    buffer += chunk
    const lines = buffer.split(/\r?\n/)
    buffer = lines.pop() || ''
    for (const line of lines) onLine(line.trim())
  })
  const close = () => {
    live.delete(kind)
    child.stdout?.destroy()
  }
  child.once('exit', close)
  child.once('error', close)
  children.set(kind, child)
}
const children = new Map()

function stop(kind) {
  const child = children.get(kind)
  children.delete(kind)
  live.delete(kind)
  try {
    child?.kill()
  } catch {
    /* already gone */
  }
}

// --- GPU: enc/dec utilization from dmon --------------------------------
// nvidia-smi dmon streams one row per second (gpu sm mem enc dec jpg ofa).
const gpuStream = new Map()
const smi = process.platform === 'win32' ? 'nvidia-smi.exe' : 'nvidia-smi'
function startGpuStream() {
  launch('gpu', smi, ['dmon', '-s', 'u'], (line) => {
    if (!line || line.startsWith('#')) return
    const parts = line.split(/\s+/)
    const index = Number(parts[0])
    if (!Number.isInteger(index) || parts.length < 5) return
    gpuStream.set(index, {
      sm: number(parts[1]),
      enc: number(parts[3]),
      dec: number(parts[4]),
    })
  })
}

async function gpuDevices() {
  let rows
  try {
    const output = await run(
      smi,
      [
        '--query-gpu=name,utilization.gpu,memory.used,memory.total,temperature.gpu,power.draw',
        '--format=csv,noheader,nounits',
      ],
      { timeout: 4000 },
    )
    rows = output
      .trim()
      .split(/\r?\n/)
      .filter(Boolean)
  } catch {
    return []
  }
  return rows.map((row, index) => {
    const parts = row.split(',').map((part) => part.trim())
    // The model name may itself contain commas; the last five fields are numeric.
    const [util, memUsed, memTotal, temp, power] = parts.slice(-5).map(number)
    const stream = gpuStream.get(index) || {}
    return {
      name: parts.slice(0, parts.length - 5).join(', ') || 'GPU ' + index,
      util: util ?? stream.sm ?? 0,
      enc: stream.enc ?? null,
      dec: stream.dec ?? null,
      memUsed: round(memUsed ?? 0),
      memTotal: round(memTotal ?? 0),
      temp: temp == null ? null : round(temp, 1),
      power: power == null ? null : round(power, 1),
    }
  })
}

// --- Disk: Windows performance counters -------------------------------
// One persistent PowerShell emits integer bytes/s so no locale decimal issue.
const diskScript = String.raw`
$ErrorActionPreference = 'SilentlyContinue'
while ($true) {
  try {
    $s = Get-Counter '\PhysicalDisk(_Total)\Disk Read Bytes/sec','\PhysicalDisk(_Total)\Disk Write Bytes/sec' -SampleInterval 1 -MaxSamples 1
    $r = ($s.CounterSamples | Where-Object { $_.Path -like '*read bytes/sec' } | Select-Object -First 1).CookedValue
    $w = ($s.CounterSamples | Where-Object { $_.Path -like '*write bytes/sec' } | Select-Object -First 1).CookedValue
    if ($null -ne $r -and $null -ne $w) { [Console]::Out.WriteLine(('{0},{1}' -f [long]$r, [long]$w)) }
  } catch { }
}
`
let disk = null
function startDisk() {
  if (process.platform !== 'win32') return
  launch(
    'disk',
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-WindowStyle',
      'Hidden',
      '-EncodedCommand',
      Buffer.from(diskScript, 'utf16le').toString('base64'),
    ],
    (line) => {
      const match = /^(\d+),(\d+)$/.exec(line)
      if (match) disk = { read: Number(match[1]), write: Number(match[2]) }
    },
  )
}

setInterval(() => {
  if (!lastUse.at || Date.now() - lastUse.at > 30000) {
    stop('gpu')
    stop('disk')
    gpuStream.clear()
    disk = null
  }
}, 5000).unref()
process.once('exit', () => {
  for (const kind of [...children.keys()]) stop(kind)
})

// --- Public API -------------------------------------------------------
let cached = null
let cachedAt = 0
let pending = null

async function collect() {
  const gpus = await gpuDevices()
  cached = { cpu, gpus, disk, ts: Date.now() }
  cachedAt = Date.now()
  return cached
}

export async function monitor() {
  lastUse.at = Date.now()
  startGpuStream()
  startDisk()
  if (cached && Date.now() - cachedAt < 700) return cached
  if (pending) return pending
  pending = collect().finally(() => {
    pending = null
  })
  return pending
}
