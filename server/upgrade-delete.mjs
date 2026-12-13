// Local rolling upgrade only. Old servers keep their task registry in memory.
// Pass the PIDs of this installation's two pre-upgrade servers on ports 3000 and 3001.
import express from 'express'
import { rm } from 'node:fs/promises'
import path from 'node:path'
import { root } from './media.mjs'

const app = express()
const instances = new Map()
for (const [i, arg] of process.argv.slice(2, 4).entries()) {
  const pid = Number(arg)
  if (!Number.isSafeInteger(pid) || pid <= 0) continue
  const origin = 'http://127.0.0.1:' + (3000 + i)
  const info = await fetch(origin + '/api/config', { redirect: 'error' }).then((r) => r.json())
  if (info.limits?.jobs && !info.deleteResult) {
    instances.set(origin, { pid, dir: path.join(root, i ? '.data-3001' : '.data') })
  }
}
function checkInstances() {
  for (const [origin, instance] of instances) {
    try {
      process.kill(instance.pid, 0)
    } catch {
      instances.delete(origin)
    }
  }
  if (!instances.size) process.exit(0)
}
checkInstances()
setInterval(checkInstances, 15000).unref()
app.all('/api/jobs/:id', async (req, res) => {
  checkInstances()
  const origin = req.headers.origin
  const instance = instances.get(origin)
  const { id } = req.params
  if (
    !instance ||
    req.headers.host !== '127.0.0.1:3129' ||
    !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(id)
  )
    return res.sendStatus(403)
  res.set({
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Credentials': 'true',
    'Access-Control-Allow-Methods': 'DELETE',
    'Access-Control-Allow-Headers': 'X-ClipJoin',
    'Cache-Control': 'no-store',
    Vary: 'Origin',
  })
  if (req.method === 'OPTIONS') return res.sendStatus(204)
  if (req.method !== 'DELETE' || req.headers['x-clipjoin'] !== '1') return res.sendStatus(403)
  try {
    // The owning ClipJoin service alone can authenticate its in-memory session.
    const response = await fetch(origin + '/api/jobs/' + id, {
      headers: { cookie: req.headers.cookie || '' },
      redirect: 'error',
      signal: AbortSignal.timeout(3000),
    })
    if (!response.ok) return res.sendStatus(404)
    const task = await response.json()
    const format = task.result?.format
    if (task.id !== id || task.status !== 'done' || !['mp4', 'mkv', 'mov', 'webm'].includes(format))
      return res.sendStatus(409)
    await rm(path.join(instance.dir, id + '.' + format), { force: true })
    res.sendStatus(204)
  } catch {
    res.sendStatus(409)
  }
})
app.listen(3129, '127.0.0.1')
