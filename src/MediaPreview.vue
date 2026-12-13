<script setup lang="ts">
import { computed, ref, watch, onBeforeUnmount } from 'vue'
import { AlertCircle, LoaderCircle, Volume2, VolumeX } from 'lucide-vue-next'
import type { Clip } from './api'

const props = defineProps<{
  clip: Clip
  track: number
  request: { time: number; play: boolean }
  end: number
}>()
const emit = defineEmits<{ point: [time: number]; finish: []; pause: []; toggle: [] }>()
const video = ref<HTMLVideoElement>()
const muted = defineModel<boolean>('muted', { default: false })
const base = computed(() => '/api/files/' + props.clip.id)
const fallback = ref(false)
const proxy = computed(
  () =>
    fallback.value ||
    props.track !== 0 ||
    props.clip.audios?.length > 1 ||
    !['MP4', 'M4V', 'WEBM', 'MOV', 'OGV'].includes(props.clip.format) ||
    (!!props.clip.audio && !['aac', 'mp3', 'opus', 'vorbis'].includes(props.clip.audio)),
)
const offset = ref(0)
const generation = ref(0)
const url = computed(
  () => base.value + (proxy.value ? '/proxy?track=' + props.track + '&start=' + offset.value : '/preview'),
)
const problem = ref(false),
  loading = ref(true)
let frame = 0,
  advancing = false
function pause() {
  cancelAnimationFrame(frame)
  video.value?.pause()
}
function finish() {
  if (advancing || !props.request.play) return
  advancing = true
  pause()
  emit('finish')
}
function ended() {
  if (!props.request.play || advancing) return
  if (proxy.value && offset.value + 45 < props.end - 0.01 && (video.value?.currentTime || 0) > 44) {
    pause()
    loading.value = true
    offset.value += 45
    return
  }
  finish()
}
function tick() {
  const player = video.value
  if (!player || player.paused || player.seeking || advancing) return
  const at = offset.value + player.currentTime
  if (at >= props.end - 0.005) {
    finish()
    return
  }
  emit('point', at)
}
function startTick() {
  loading.value = false
  cancelAnimationFrame(frame)
  const update = () => {
    tick()
    if (!video.value?.paused) frame = requestAnimationFrame(update)
  }
  frame = requestAnimationFrame(update)
}
async function apply() {
  const player = video.value
  if (!player || player.readyState < 1) return
  const t = Math.max(0, props.request.time - offset.value)
  if (!proxy.value && Math.abs(player.currentTime - t) > 0.002) player.currentTime = t
  if (props.request.play) {
    try {
      await player.play()
    } catch (e) {
      if ((e as Error).name !== 'AbortError' && video.value === player) emit('pause')
    }
  }
}
watch(
  () => props.request,
  () => {
    pause()
    advancing = false
    if (
      proxy.value &&
      (Math.abs(offset.value + (video.value?.currentTime || 0) - props.request.time) > 0.015 ||
        (problem.value && props.request.play))
    ) {
      offset.value = Math.min(props.request.time, Math.max(0, props.clip.duration - 0.05))
      problem.value = false
      generation.value++
      loading.value = true
    } else void apply()
  },
)
function fail() {
  if (!proxy.value) {
    offset.value = props.request.time
    fallback.value = true
    loading.value = true
  } else {
    problem.value = true
    loading.value = false
    emit('pause')
  }
}
function release(el: HTMLVideoElement) {
  el.pause()
  el.removeAttribute('src')
  el.load()
}
watch([url, generation], () => {
  if (video.value) release(video.value)
})
onBeforeUnmount(() => {
  cancelAnimationFrame(frame)
  if (video.value) release(video.value)
})
if (proxy.value) offset.value = props.request.time
</script>
<template>
  <div class="monitor">
    <video
      ref="video"
      :key="url + ':' + generation"
      :src="url"
      preload="auto"
      playsinline
      :muted="muted"
      @click="emit('toggle')"
      @loadedmetadata="apply"
      @playing="startTick"
      @timeupdate="tick"
      @ended="ended"
      @waiting="loading = true"
      @canplay="loading = false"
      @error="fail"
    />
    <span class="quality">{{ proxy ? '兼容预览 · 540p' : '原片预览' }}</span>
    <button v-if="clip.audio" class="mute" :title="muted ? '开启声音' : '静音'" @click="muted = !muted">
      <component :is="muted ? VolumeX : Volume2" />
    </button>
    <div v-if="problem" class="video-error"><AlertCircle />预览不可用，请检查文件或重新打开。</div>
    <LoaderCircle v-else-if="loading" class="loading-icon" />
  </div>
</template>
<style scoped>
.monitor {
  position: relative;
  display: grid;
  place-items: center;
  background: #111525;
  overflow: hidden;
  min-height: 220px;
  border-radius: 12px;
}
video {
  position: absolute;
  inset: 0;
  object-fit: contain;
  width: 100%;
  height: 100%;
  cursor: pointer;
}
.quality,
.mute {
  position: absolute;
  color: white;
  background: rgba(13, 17, 35, 0.72);
  padding: 6px 10px;
  left: 12px;
  top: 12px;
  font-size: 11px;
  border-radius: 6px;
}
.mute {
  left: auto;
  right: 12px;
  top: auto;
  bottom: 12px;
}
.video-error,
.loading-icon {
  position: relative;
  color: white;
  display: flex;
  gap: 7px;
  align-items: center;
  pointer-events: none;
}
.loading-icon {
  animation: turn 1s linear infinite;
  width: 28px;
  height: 28px;
}
@keyframes turn {
  to {
    transform: rotate(360deg);
  }
}
</style>
