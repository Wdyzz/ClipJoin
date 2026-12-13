import { check } from './plan.mjs'

export function series(name) {
  const stem = name
    .normalize('NFKC')
    .replace(/\.[^.]+$/, '')
    .trim()
  const sep = /[\s._\-–—·]+$/u
  // Strip quality tags only when a real sequence marker precedes them.
  const clean = stem.replace(/[\s._\-–—·]*[[(【]?(?:480p|720p|1080[pi]|1440p|2160p|4k|8k)[\])】]?$/iu,'')
  const parts = clean.replace(
    /[\s._\-–—·]*(?:第\s*[\d零〇一二三四五六七八九十百两]+\s*(?:集|期|话|段|部分|章|节)|(?<![a-z])(?:ep?|part|pt|cd|disc|vol|片段)[\s._-]*\d+|[(【\[]?(?:上|中|下)(?:集|篇|部|段)?[)】\]]?|\(\d+\)|\d+)\s*$/iu,
    '',
  )
  if (parts === clean) return
  if (!parts) return ''
  return parts.replace(sep, '')
}

export function groupClips(clips, mode = 'smart', size = 2) {
  check(['smart', 'folder', 'fixed'].includes(mode), '未知分组方式')
  if (mode === 'fixed') check(Number.isInteger(size) && size >= 2 && size <= 512, '每组至少 2 个素材')
  const folders = new Set(clips.map((c) => c.folder || ''))
  const groups = new Map()
  const names = new Set()
  // Keep unrelated folders separate, even when their filenames match.
  const prefixes = clips.map((c) => series(c.name))
  const counts = new Map()
  const key = (folder, prefix) => JSON.stringify([folder, prefix?.toLowerCase()])
  for (const [i, c] of clips.entries()) {
    const k = key(c.folder, prefixes[i])
    counts.set(k, (counts.get(k) || 0) + 1)
  }
  const skipped = []
  for (const [i, c] of clips.entries()) {
    const folder = c.folder
    const prefix = prefixes[i]
    const leaf = folder?.split('/').at(-1)
    let id, title
    if (mode === 'fixed') {
      id = Math.floor(i / size)
      title = '合并_' + String(id + 1).padStart(2, '0')
    } else if (mode === 'smart' && prefix !== undefined && counts.get(key(folder, prefix)) >= 2) {
      id = key(folder, prefix)
      title = prefix || leaf || '数字序列'
    } else if (folder && (mode === 'folder' || folders.size > 1)) {
      id = key(folder, null)
      title = leaf
    } else {
      skipped.push(c.id)
      continue
    }
    if (!groups.has(id)) {
      const base =
        [...title.replace(/[\\/:*?"<>|]/g, '_').replace(/^\.+|[. ]+$/g, '')].slice(0, 42).join('') || '合并'
      let name = base,
        n = 2
      while (names.has(name.toLowerCase())) name = base + '_' + n++
      names.add(name.toLowerCase())
      groups.set(id, { name, ids: [] })
    }
    groups.get(id).ids.push(c.id)
  }
  return { groups: [...groups.values()], skipped }
}
