import path from 'node:path'
import { writeFile } from 'node:fs/promises'

// A chapter represents a source, even when several non-adjacent cuts are kept.
export function chapterList(clips) {
  const chapters = []
  let previous,
    elapsed = 0
  for (const { id, info } of clips) {
    if (previous !== id || !chapters.length) {
      const title = info.name
        .replace(/\.[^.]+$/, '')
        .replace(/[\x00-\x1f]/g, ' ')
        .trim()
      chapters.push({
        title: [...title].slice(0, 120).join('') || '章节 ' + (chapters.length + 1),
        start: Math.round(elapsed * 1000),
      })
    }
    elapsed += info.duration
    chapters.at(-1).end = Math.round(elapsed * 1000)
    previous = id
  }
  return chapters
}

export async function writeChapters(cwd, chapters) {
  const lines = [';FFMETADATA1']
  for (const { title, start, end } of chapters) {
    lines.push(
      '[CHAPTER]',
      'TIMEBASE=1/1000',
      'START=' + start,
      'END=' + end,
      'title=' + title.replace(/[\\=;#]/g, '\\$&'),
    )
  }
  await writeFile(path.join(cwd, 'chapters.ffmeta'), lines.join('\n') + '\n')
}

// Insert one metadata input after all media inputs. Existing stream indices stay valid.
export function withChapters(args, chapters) {
  if (!chapters?.length) return [...args, '-map_chapters', '-1']
  const at = args.lastIndexOf('-i') + 2
  const index = args.filter((a) => a === '-i').length
  return [
    ...args.slice(0, at),
    '-f',
    'ffmetadata',
    '-i',
    'chapters.ffmeta',
    ...args.slice(at),
    '-map_chapters',
    String(index),
  ]
}
