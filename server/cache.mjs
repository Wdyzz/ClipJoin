import { stat, rm } from 'node:fs/promises'
import { check } from './plan.mjs'

// Return only session-owned IDs. The client never supplies a filesystem path.
export function cacheRoutes(app, { files, jobs, forget, deleteJob }) {
  app.get('/api/cache', async (req, res) => {
    const items = []
    let protectedBytes = 0
    for (const f of [...files.values()]) {
      if (f.owner !== req.owner) continue
      if (!f.info || f.refs) {
        if (!f.local) protectedBytes += f.info ? f.size : f.writer?.bytesWritten || 0
        continue
      }
      const thumbnail = (await stat(f.thumb).catch(() => null))?.size || 0
      if (!f.local) items.push({ id: f.id, kind: 'uploads', size: f.size + thumbnail })
      else if (thumbnail) items.push({ id: f.id, kind: 'previews', size: thumbnail })
    }
    for (const j of jobs.values()) {
      if (j.owner !== req.owner) continue
      if (j.state.status === 'running') protectedBytes += j.written || 0
      if (j.state.status !== 'done') continue
      const size = j.state.result.size
      if (j.downloads || j.deleting || !j.state.ended) protectedBytes += size
      else items.push({ id: j.state.id, kind: 'results', size, linked: !!j.state.linked })
    }
    res.json({ items, protectedBytes })
  })
  app.post('/api/cache/clear', async (req, res) => {
    const items = req.body?.items
    check(Array.isArray(items) && items.length > 0 && items.length <= 1024, '请选择要清理的缓存')
    const removed = [],
      failed = []
    for (const item of items) {
      const { id, kind } = item || {}
      try {
        if (kind === 'results') {
          const j = jobs.get(id)
          if (
            !j ||
            j.owner !== req.owner ||
            j.state.status !== 'done' ||
            !j.state.ended ||
            j.downloads ||
            j.deleting
          )
            continue
          await deleteJob(j)
        } else {
          const f = files.get(id)
          if (!f || f.owner !== req.owner || !f.info || f.refs) continue
          if (kind === 'uploads' && !f.local) await forget(f)
          else if (kind === 'previews' && f.local && !f.clearing) {
            f.clearing = true
            try {
              if (f.thumbnailTask) await f.thumbnailTask
              await rm(f.thumb, { force: true })
              delete f.thumbnailTask
              delete f.thumbnailController
            } finally {
              f.clearing = false
            }
          } else continue
        }
        removed.push(id)
      } catch {
        failed.push(id)
      }
    }
    res.json({ removed, failed })
  })
}
