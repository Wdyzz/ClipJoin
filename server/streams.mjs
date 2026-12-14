import path from 'node:path'
import { writeFile } from 'node:fs/promises'
import { inputFlags } from './media.mjs'
import { nativeAvc } from './plan.mjs'

export function concatInput(name = 'list.txt', native = false) {
  return [
    '-f',
    'concat',
    '-safe',
    '0',
    '-protocol_whitelist',
    'file',
    ...(native ? ['-auto_convert', '0'] : []),
    '-i',
    name,
  ]
}

export async function writeList(cwd, name, files, durations = false) {
  const rows = files.map((f) => {
    const relative = (f.local ? 'file:' + f.path : path.relative(cwd, f.path))
      .split(path.sep)
      .join('/')
      .replaceAll("'", "'\\''")
    return "file '" + relative + "'" + (durations ? '\nduration ' + f.info.duration.toFixed(6) : '')
  })
  await writeFile(path.join(cwd, name), rows.join('\n') + '\n')
}

export function audioFilter(file, index, label = index) {
  const source = file.a
    ? '[' + index + ':' + file.a.index + ']aresample=48000:async=1:first_pts=0'
    : 'anullsrc=r=48000:cl=stereo'
  return (
    source +
    ',aformat=sample_fmts=fltp:channel_layouts=stereo,apad,atrim=duration=' +
    file.info.duration.toFixed(6) +
    ',asetpts=PTS-STARTPTS[a' +
    label +
    ']'
  )
}

// One continuous audio timeline avoids inserting AAC encoder delay at every join.
export function audioOnly(files, format, videoMap = []) {
  const inputs = [],
    filters = [],
    labels = []
  let index = videoMap.length ? 1 : 0
  for (const [i, file] of files.entries()) {
    filters.push(audioFilter(file, index, i))
    labels.push('[a' + i + ']')
    if (file.a) {
      if (file.trimmed) inputs.push('-ss', String(file.seek || 0), '-t', String(file.info.duration))
      inputs.push(...inputFlags, '-vn', '-i', file.path)
      index++
    }
  }
  filters.push(labels.join('') + 'concat=n=' + files.length + ':v=0:a=1[a]')
  return [
    ...inputs,
    '-filter_complex',
    filters.join(';'),
    ...videoMap,
    '-map',
    '[a]',
    '-c:a',
    format === 'webm' ? 'libopus' : 'aac',
    '-b:a',
    '256k',
  ]
}

export function direct(files, p, native = true) {
  const video = concatInput('list.txt', native && nativeAvc(files, p.format))
  const map = ['-map', '0:' + files[0].v.index]
  if (p.copyVideo) {
    if (p.copyAudio) {
      // 视频直拷 + 音频也完全一致 → 直接 concat demuxer + 两路 stream copy
      // 跳过 audioOnly 的 aresample+重编码，真正零成本
      return [...video, ...map, ...(p.hasAudio ? ['-map', '0:' + files[0].a.index] : []), '-c:v', 'copy', '-c:a', 'copy']
    }
    return [...video, ...audioOnly(files, p.format, map), '-c:v', 'copy']
  }
  return [...video, ...map, ...(p.hasAudio ? ['-map', '0:' + files[0].a.index] : []), '-c', 'copy']
}
