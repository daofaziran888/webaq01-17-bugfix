<template>
  <section class="page recovery-center-page" data-testid="recovery-center-page">
    <header class="page-head">
      <div>
        <h2>异常台账恢复中心</h2>
        <p class="page-desc">
          浏览器上次保存的标样核查数据末尾不完整时，主台账的整段 JSON 可能解析失败。
          本中心展示从实际保存报文中抢救出的原流转与原核查编号，支持按原编号恢复办理、
          留存证据或确认核查关系后补办。
        </p>
      </div>
      <div class="page-actions">
        <RouterLink class="btn" to="/transfer">进入样品流转</RouterLink>
        <RouterLink class="btn primary" to="/calibration">进入标样核查</RouterLink>
      </div>
    </header>

    <RecoveryPanel v-if="hasIncident" @changed="onChanged" />

    <div v-if="!hasIncident" class="recovery-healthy" data-testid="recovery-healthy">
      <h3>当前没有待恢复的异常台账</h3>
      <p>
        主台账读取正常，所有模块按现有方式直接办理即可。恢复页面资源只在检测到保存中断时才会加载，
        打开完整台账不会先拉取本恢复中心的资源。
      </p>
      <RouterLink class="btn primary" to="/">返回运营概览</RouterLink>
    </div>
  </section>
</template>

<script setup lang="ts">
import { ref } from 'vue'
import RecoveryPanel from '@/recovery/RecoveryPanel.vue'
import { getRecoveryStatus } from '@/recovery/recovery-service'

// 同步初值：无异常时不挂载恢复面板（其懒加载 chunk 也不会被请求）。
const hasIncident = ref(getRecoveryStatus().active)

function refresh() {
  hasIncident.value = getRecoveryStatus().active
}

function onChanged() {
  refresh()
}
</script>

<style scoped>
.recovery-healthy {
  background: #fff;
  border: 1px solid var(--border, #cfdbd5);
  border-radius: 12px;
  padding: 28px;
  text-align: center;
}
.recovery-healthy h3 { margin-top: 0; color: #173c32; }
.recovery-healthy p { color: #50665e; font-size: 13px; line-height: 1.8; max-width: 720px; margin: 0 auto 18px; }
</style>
