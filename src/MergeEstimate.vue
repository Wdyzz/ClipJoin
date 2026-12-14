<script setup lang="ts">
import { Timer, HardDrive } from 'lucide-vue-next'
import type { Estimate } from './api'
import { timeRange, sizeRange } from './estimate'

defineProps<{ estimate: Estimate; compact?: boolean; batch?: boolean }>()
</script>

<template>
  <div v-if="compact" class="estimate-line">
    预计耗时 {{ timeRange(estimate.seconds) }} · 成品 {{ sizeRange(estimate.bytes) }}
  </div>
  <div v-else class="forecast" aria-live="polite">
    <div class="metrics">
      <div>
        <span><Timer />{{ batch ? '整批预计耗时' : '预计耗时' }}</span>
        <strong>{{ timeRange(estimate.seconds) }}</strong>
      </div>
      <div>
        <span><HardDrive />{{ batch ? '成品总大小' : '预计成品大小' }}</span>
        <strong>{{ sizeRange(estimate.bytes) }}</strong>
      </div>
    </div>
    <small v-if="batch">按当前并发数估算，资源争用可能延长耗时。</small>
    <small v-else>
      {{
        estimate.samples
          ? '参考本次会话中 ' + estimate.samples + ' 个同类任务的速度'
          : '按素材和输出设置估算'
      }}，不含排队和另存时间。
    </small>
  </div>
</template>

<style scoped>
.forecast {
  border: 1px solid var(--line);
  border-radius: 10px;
  padding: 12px 14px;
  text-align: left;
  background: #fafbff;
}
.metrics {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 12px;
}
.metrics > div + div {
  border-left: 1px solid var(--line);
  padding-left: 12px;
}
.metrics span {
  display: flex;
  gap: 6px;
  align-items: center;
  font-size: 12px;
  color: #58647e;
}
.metrics svg {
  width: 15px;
  height: 15px;
  color: var(--accent);
}
.metrics strong {
  display: block;
  font-size: 16px;
  font-weight: 600;
  margin-top: 5px;
  color: var(--ink);
  font-variant-numeric: tabular-nums;
  overflow-wrap: anywhere;
}
.forecast small {
  display: block;
  color: var(--muted);
  font-size: 12px;
  margin-top: 8px;
  line-height: 1.5;
}
.estimate-line {
  margin-top: 4px;
  color: #465475;
}
@media (max-width: 460px) {
  .forecast {
    padding: 10px;
  }
  .metrics strong {
    font-size: 14px;
  }
}
</style>
