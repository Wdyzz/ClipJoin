import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { check } from './plan.mjs'
import { execute } from './jobs.mjs'
import { outputBudget } from './capacity.mjs'

export function statusOf({ state }) {
  return { ...state, elapsed: state.started ? ((state.ended || Date.now()) - state.started) / 1000 : 0 }
}

// Reserve all inputs and disk estimates before starting any job in a batch.
export function createQueue({ jobs, limits, dir }) {
  const waiting = []
  let running = 0

  function release(job) {
    job.touched = Date.now()
    for (const f of job.originals) {
      f.refs--
      f.touched = job.touched
    }
    delete job.originals
    delete job.clips
  }
  function dispatch() {
    while (running < limits.jobs && waiting.length) {
      const job = waiting.shift()
      running++
      Object.assign(job.state, { status: 'running', stage: '准备合并', started: Date.now() })
      execute(job, job.clips, dir)
        .catch((err) => {
          job.log += String(err)
          Object.assign(job.state, {
            status: 'failed',
            stage: '合并失败',
            error: '任务执行异常',
            ended: Date.now(),
          })
        })
        .finally(() => {
          release(job)
          running--
          dispatch()
        })
    }
  }
  function submit(items, owner, destination, headroom, batch) {
    check(
      jobs.size + items.length <= 512 &&
        (batch
          ? waiting.length + running + items.length <= limits.jobs + limits.queue
          : running < limits.jobs),
      '任务已满，请稍后重试',
      429,
    )
    let bytes = 0
    for (const item of items) {
      item.budget = outputBudget(
        item.originals.reduce((n, f) => n + f.size, 0),
        item.preview.copy,
      )
      bytes += item.budget
    }
    const mb = (n) => (n / 1024 ** 2).toFixed(1) + ' MB'
    check(
      bytes <= headroom,
      '合并预计需要 ' + mb(bytes) + '，可用空间为 ' + mb(headroom) + '。请先释放空间',
      507,
    )
    const batchId = batch ? randomUUID() : undefined
    const pending = items.map(({ originals, clips, preview, name, budget, chapters, request }) => {
      if (preview.parallel) {
        if (bytes + budget <= headroom) {
          bytes += budget
          budget *= 2
        } else preview.parallel = preview.partial = false
      }
      const id = randomUUID()
      const state = {
        id,
        batchId,
        name,
        chapters,
        count: originals.length,
        created: Date.now(),
        plan: preview,
        acceleration: preview.acceleration,
        status: 'queued',
        stage: '等待合并',
        percent: 0,
      }
      return {
        state,
        budget,
        destination,
        name,
        path: path.join(dir, id + '.' + preview.format),
        owner,
        log: '',
        controller: new AbortController(),
        originals,
        clips,
        request,
      }
    })
    for (const job of pending) {
      for (const f of job.originals) f.refs++
      jobs.set(job.state.id, job)
      waiting.push(job)
    }
    dispatch()
    return pending.map(statusOf)
  }
  function cancel(job) {
    if (job.state.status === 'queued') {
      waiting.splice(waiting.indexOf(job), 1)
      Object.assign(job.state, { status: 'cancelled', stage: '已取消', ended: Date.now() })
      release(job)
    } else if (job.state.status === 'running') {
      job.state.stage = '正在取消'
      job.controller.abort()
    }
  }
  return { submit, cancel }
}
