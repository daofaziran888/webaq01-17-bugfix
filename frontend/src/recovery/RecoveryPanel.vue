<template>
  <section class="recovery-panel" data-testid="recovery-panel" :data-active="status.active" :data-incident="status.incidentId ?? ''">
    <header class="recovery-head">
      <div class="recovery-title-row">
        <span class="recovery-icon" aria-hidden="true">⚠</span>
        <div>
          <h3>检测到上次保存中断的台账，已找回实际保存的原登记</h3>
          <p class="recovery-meta">
            事件号 {{ status.incidentId ?? '—' }}<template v-if="status.createdAt"> · 恢复时间 {{ formatTime(status.createdAt) }}</template>
            <template v-if="status.reason"> · 原因：{{ status.reason }}</template>
          </p>
        </div>
      </div>
      <div class="recovery-head-actions">
        <RouterLink class="btn" to="/recovery" data-testid="recovery-open-center">完整恢复中心</RouterLink>
        <button class="btn ghost" type="button" data-testid="recovery-refresh" @click="refresh">重新核对</button>
      </div>
    </header>

    <div class="recovery-summary" data-testid="recovery-summary">
      <span class="recovery-pill" :class="{ ok: status.unrecoveredTransferCodes.length === 0 }" data-testid="recovery-unrecovered-count">
        未恢复的已登记流转原编号：{{ status.unrecoveredTransferCodes.length }}
      </span>
      <span class="recovery-pill">找回流转原编号：{{ status.transferCodes.length ? status.transferCodes.join('、') : '无' }}</span>
      <span class="recovery-pill">标样核查原编号：{{ status.calibrationCodes.length ? status.calibrationCodes.join('、') : '无' }}</span>
    </div>

    <p class="recovery-policy">
      恢复只找回并保留原编号与原字段，<strong>不会凭中断留存生成已办结的核查结果</strong>。
      接班人可选择「恢复流转并从原流转继续补办核查」，或「先留存为可查依据，待核查关系确定后再恢复办理」。
    </p>

    <div v-if="transferItems.length" class="recovery-group" data-testid="recovery-transfer-group">
      <h4>样品流转（原编号保持不变）</h4>
      <article v-for="item in transferItems" :key="item.key" class="recovery-item" :data-testid="`recovery-item-${item.code}`" :data-state="item.state">
        <div class="recovery-item-main">
          <div class="recovery-item-codes">
            <span class="recovery-code" data-testid="recovery-transfer-code">{{ item.code }}</span>
            <span class="recovery-badge" :data-state="item.state">{{ item.stateLabel }}</span>
            <span v-if="item.sourceVerified" class="recovery-badge verified">来源已确认</span>
          </div>
          <dl class="recovery-fields">
            <div><dt>样品编号</dt><dd>{{ item.row['样品编号'] ?? '—' }}</dd></div>
            <div><dt>接收单位</dt><dd>{{ item.row['接收单位'] ?? '—' }}</dd></div>
            <div><dt>送样日期</dt><dd>{{ item.row['送样日期'] ?? '—' }}</dd></div>
            <div><dt>负责人</dt><dd>{{ item.row['负责人'] ?? '—' }}</dd></div>
            <div><dt>关联核查</dt><dd>{{ item.link || '待同步' }}</dd></div>
          </dl>
          <p class="recovery-readiness" :class="{ blocked: item.locked }">{{ item.readinessReason }}</p>
        </div>
        <div class="recovery-item-actions">
          <button class="btn primary" type="button" :data-testid="`recovery-resume-${item.code}`"
            @click="onResume(item.code)">恢复流转并继续补办核查</button>
          <button v-if="!item.sourceVerified" class="btn" type="button" :data-testid="`recovery-source-${item.code}`"
            @click="onConfirmSource(item.code)">确认来源属实</button>
          <button class="btn" type="button" :data-testid="`recovery-hold-${item.code}`"
            :disabled="item.locked" @click="onHold(item.code)">仅留存为可查依据</button>
          <button v-if="item.locked" class="btn primary" type="button" :data-testid="`recovery-relation-${item.code}`"
            @click="onConfirmRelation(item.code, item.link)">核查关系已确定，恢复办理</button>
        </div>
      </article>
    </div>

    <div v-if="calibrationItems.length" class="recovery-group" data-testid="recovery-calibration-group">
      <h4>标样核查待办（各自保留原核查编号）</h4>
      <article v-for="item in calibrationItems" :key="item.key" class="recovery-item" :data-testid="`recovery-cal-item-${item.code}`" :data-state="item.state">
        <div class="recovery-item-main">
          <div class="recovery-item-codes">
            <span class="recovery-code">{{ item.code }}</span>
            <span class="recovery-badge" :data-state="item.state">{{ item.stateLabel }}</span>
          </div>
          <dl class="recovery-fields">
            <div><dt>标样编号</dt><dd>{{ item.row['标样编号'] ?? '—' }}</dd></div>
            <div><dt>标样浓度</dt><dd>{{ item.row['标样浓度'] ?? '—' }}</dd></div>
            <div><dt>核查结果</dt><dd>{{ item.row['核查结果'] ? String(item.row['核查结果']) : '（保存中断，未取得）' }}</dd></div>
            <div><dt>负责人</dt><dd>{{ item.row['负责人'] ?? '—' }}</dd></div>
            <div><dt>关联流转</dt><dd>{{ item.link || '—' }}</dd></div>
          </dl>
          <p class="recovery-readiness" :class="{ blocked: item.locked, ready: item.canSubmit }" data-testid="recovery-cal-readiness">
            {{ item.readinessReason }}
          </p>
          <p v-if="lastNote" class="recovery-action-note" data-testid="recovery-panel-note">{{ lastNote }}</p>
          <p v-if="error" class="error-text" data-testid="recovery-panel-error">{{ error }}</p>
        </div>
        <div class="recovery-item-actions">
          <button v-if="item.needsResult && !item.locked" class="btn primary" type="button"
            :data-testid="`recovery-supplement-${item.code}`" @click="openSupplement(item)">
            补录核查结果并提交
          </button>
          <button v-if="item.locked" class="btn primary" type="button"
            :data-testid="`recovery-cal-relation-${item.code}`" @click="onConfirmRelation(item.link || relatedTransfer(item), item.code)">
            确认核查关系并恢复
          </button>
          <RouterLink v-if="!item.locked" class="btn" :to="`/calibration`" data-testid="recovery-goto-calibration">
            进入标样核查页办理
          </RouterLink>
        </div>
      </article>
    </div>

    <details class="recovery-evidence" data-testid="recovery-evidence">
      <summary>回查实际保存的原始报文（证据留存）</summary>
      <div class="recovery-evidence-body">
        <p class="recovery-meta">原始损坏报文单独保存在 <code>enviro-monitor-desk:entries:recovery-evidence</code>，未被愈合数据覆盖。</p>
        <button class="btn" type="button" data-testid="recovery-show-raw" @click="toggleRaw">
          {{ showRaw ? '收起原始报文' : '查看原始报文' }}
        </button>
        <pre v-if="showRaw" class="recovery-raw-pre" data-testid="recovery-raw-text">{{ rawEvidence ?? '（暂无证据报文）' }}</pre>
        <div v-if="status.journal?.remnants.length" class="recovery-remnants">
          <h5>尾部残片</h5>
          <pre v-for="(fragment, index) in status.journal.remnants" :key="index" class="recovery-raw-pre fragment" data-testid="recovery-fragment">
{{ fragment.module }}：{{ fragment.fragment }}
          </pre>
        </div>
      </div>
    </details>

    <SupplementCalModal
      v-if="supplementTarget"
      :row="supplementTarget.row"
      :busy="submitting"
      :error="supplementError"
      @submit="onSupplementSubmit"
      @cancel="supplementTarget = null"
    />
  </section>
</template>

<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import {
  confirmCalibrationRelation,
  confirmRecoverySource,
  getRecoveryStatus,
  holdRecoveryRegistration,
  resumeTransferFromOriginal,
  submitCalibrationSupplement,
  type RecoveryItemView,
  type RecoveryStatus,
} from '@/recovery/recovery-service'
import { getLatestEvidenceRaw } from '@/recovery/recovery-store'
import SupplementCalModal from './SupplementCalModal.vue'

const props = defineProps<{ moduleKey?: string }>()
const emit = defineEmits<{ (event: 'changed'): void }>()

const status = ref<RecoveryStatus>(getRecoveryStatus())
const lastNote = ref('')
const error = ref('')
const showRaw = ref(false)
const rawEvidence = ref<string | null>(null)
const submitting = ref(false)
const supplementTarget = ref<RecoveryItemView | null>(null)
const supplementError = ref('')

const transferItems = computed(() =>
  status.value.items.filter((item) => item.module === 'transfer' && (!props.moduleKey || props.moduleKey === 'transfer' || props.moduleKey === 'recovery')))
const calibrationItems = computed(() =>
  status.value.items.filter((item) => item.module === 'calibration' && (!props.moduleKey || props.moduleKey === 'calibration' || props.moduleKey === 'recovery')))

function formatTime(iso: string): string {
  try {
    return new Date(iso).toLocaleString('zh-CN', { hour12: false })
  } catch {
    return iso
  }
}

function relatedTransfer(calItem: RecoveryItemView): string {
  return calItem.link && /^TRANS|^TRAN/.test(calItem.link) ? calItem.link : status.value.transferCodes[0] ?? ''
}

function refresh() {
  status.value = getRecoveryStatus()
  emit('changed')
}

async function toggleRaw() {
  showRaw.value = !showRaw.value
  if (showRaw.value && rawEvidence.value === null) {
    rawEvidence.value = getLatestEvidenceRaw()
  }
}

async function run(action: () => Promise<{ ok: boolean; message: string }>, success?: string) {
  error.value = ''
  lastNote.value = ''
  try {
    const result = await action()
    if (!result.ok) {
      error.value = result.message
      return
    }
    lastNote.value = result.message || success || '操作完成'
    refresh()
  } catch (err) {
    error.value = err instanceof Error ? err.message : '恢复操作失败'
  }
}

function onConfirmSource(code: string) {
  void run(() => confirmRecoverySource(code))
}

function onResume(code: string) {
  void run(() => resumeTransferFromOriginal(code))
}

function onHold(code: string) {
  void run(() => holdRecoveryRegistration(code))
}

function onConfirmRelation(transferCode: string, calibrationCode?: string) {
  if (!transferCode) {
    error.value = '缺少流转原编号，无法确认核查关系'
    return
  }
  void run(() => confirmCalibrationRelation(transferCode, calibrationCode))
}

function openSupplement(item: RecoveryItemView) {
  supplementError.value = ''
  supplementTarget.value = item
}

async function onSupplementSubmit(values: { 标样浓度: string; 核查结果: string }) {
  if (!supplementTarget.value) return
  submitting.value = true
  supplementError.value = ''
  try {
    const result = await submitCalibrationSupplement(
      { id: supplementTarget.value.id, code: supplementTarget.value.code },
      values,
    )
    if (!result.ok) {
      supplementError.value = result.message
      return
    }
    supplementTarget.value = null
    lastNote.value = result.message
    refresh()
  } catch (err) {
    supplementError.value = err instanceof Error ? err.message : '提交失败'
  } finally {
    submitting.value = false
  }
}

onMounted(() => {
  status.value = getRecoveryStatus()
})
</script>

<style scoped>
.recovery-panel {
  background: #fff8ec;
  border: 1px solid #e3c98f;
  border-left: 5px solid #b7791f;
  border-radius: 12px;
  padding: 16px 18px;
  margin: 14px 0 18px;
}
.recovery-head {
  display: flex;
  justify-content: space-between;
  gap: 12px;
  align-items: flex-start;
  flex-wrap: wrap;
}
.recovery-title-row { display: flex; gap: 10px; align-items: flex-start; }
.recovery-icon { font-size: 22px; line-height: 1.2; }
.recovery-head h3 { margin: 0; font-size: 17px; color: #7c4a03; }
.recovery-meta { margin: 4px 0 0; font-size: 12px; color: #8a6d3b; word-break: break-all; }
.recovery-head-actions { display: flex; gap: 8px; flex-wrap: wrap; }
.recovery-summary { display: flex; flex-wrap: wrap; gap: 8px; margin: 12px 0 8px; }
.recovery-pill {
  font-size: 12px;
  background: #fdf3e0;
  border: 1px solid #e3c98f;
  border-radius: 999px;
  padding: 4px 12px;
  color: #7c4a03;
}
.recovery-pill.ok { background: #e9f6ee; border-color: #9cc7ab; color: #166534; }
.recovery-policy { font-size: 13px; line-height: 1.7; color: #5b4a2f; margin: 6px 0 12px; }
.recovery-group { margin-top: 14px; }
.recovery-group h4 { margin: 0 0 8px; font-size: 14px; color: #344e40; }
.recovery-item {
  background: #fff;
  border: 1px solid #e3d9c2;
  border-radius: 10px;
  padding: 12px 14px;
  margin-bottom: 10px;
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  gap: 12px;
}
.recovery-item[data-state='evidence-hold'] { border-style: dashed; border-color: #c08a2e; background: #fffdf6; }
.recovery-item[data-state='completed'] { border-color: #9cc7ab; }
.recovery-item-codes { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin-bottom: 8px; }
.recovery-code {
  font-family: 'IBM Plex Mono', ui-monospace, monospace;
  font-weight: 700;
  font-size: 15px;
  color: #173c32;
  background: #e6ede7;
  border-radius: 6px;
  padding: 2px 8px;
}
.recovery-badge {
  font-size: 12px;
  border-radius: 999px;
  padding: 2px 10px;
  background: #fdeecd;
  color: #8a5a00;
  border: 1px solid #e3c98f;
}
.recovery-badge.verified,
.recovery-badge[data-state='completed'],
.recovery-badge[data-state='relation-confirmed'] { background: #e9f6ee; color: #166534; border-color: #9cc7ab; }
.recovery-badge[data-state='evidence-hold'] { background: #fbe9e7; color: #b42318; border-color: #e0a39c; }
.recovery-badge[data-state='partial'],
.recovery-badge[data-state='todo'] { background: #e8f0fe; color: #1f4fb0; border-color: #b6cbf5; }
.recovery-fields {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(150px, 1fr));
  gap: 6px 16px;
  margin: 0;
}
.recovery-fields dt { font-size: 12px; color: #50665e; }
.recovery-fields dd { margin: 0; font-size: 13px; color: #192e27; word-break: break-all; }
.recovery-readiness { margin: 8px 0 0; font-size: 12.5px; color: #8a5a00; }
.recovery-readiness.blocked { color: #b42318; font-weight: 600; }
.recovery-readiness.ready { color: #166534; }
.recovery-action-note { margin: 6px 0 0; font-size: 13px; color: #166534; }
.recovery-item-actions { display: flex; flex-direction: column; gap: 8px; align-items: stretch; min-width: 190px; }
.recovery-item-actions .btn { white-space: nowrap; }
.recovery-evidence { margin-top: 14px; background: #fff; border: 1px solid #e3d9c2; border-radius: 10px; padding: 10px 14px; }
.recovery-evidence summary { cursor: pointer; font-size: 13px; font-weight: 600; color: #344e40; }
.recovery-evidence-body { margin-top: 10px; }
.recovery-raw-pre {
  background: #1e293b;
  color: #d7e3dd;
  border-radius: 8px;
  padding: 12px;
  font-size: 11.5px;
  line-height: 1.6;
  overflow-x: auto;
  max-height: 320px;
  white-space: pre-wrap;
  word-break: break-all;
}
.recovery-raw-pre.fragment { background: #3a2f1c; color: #f3e2bd; }
.recovery-remnants h5 { margin: 10px 0 6px; font-size: 13px; }
@media (max-width: 760px) {
  .recovery-item { grid-template-columns: 1fr; }
  .recovery-item-actions { min-width: 0; flex-direction: row; flex-wrap: wrap; }
}
</style>
