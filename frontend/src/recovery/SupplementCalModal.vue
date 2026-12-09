<template>
  <div class="modal-backdrop recovery-modal-backdrop" data-testid="supplement-modal" @click.self="onCancel">
    <form class="modal supplement-modal" @submit.prevent="onSubmit">
      <h3>补录标样核查结果 · {{ row['登记编号'] || row['标样编号'] }}</h3>
      <p class="supplement-hint">
        该原核查来自上次保存中断的台账，原编号
        <strong>{{ row['登记编号'] || '—' }}</strong>
        与标样编号 <strong>{{ row['标样编号'] || '—' }}</strong> 保持不变。
        请按实际测定补全浓度与核查结果；提交后才会办结并按真实结果触发报警，系统不会用残缺留存自动生成已办结结果。
      </p>
      <label class="create-field">
        <span>标样编号（原编号，不可改）</span>
        <input :value="String(row['标样编号'] ?? '')" disabled data-testid="supplement-cal-code" />
      </label>
      <label class="create-field">
        <span>标样浓度 *</span>
        <input v-model="concentration" data-testid="supplement-concentration" placeholder="例如 100mg/L" />
      </label>
      <label class="create-field">
        <span>核查结果 *</span>
        <input v-model="result" data-testid="supplement-result" placeholder="例如 合格 / 异常-偏差超限，实测108mg/L" />
      </label>
      <p v-if="error" class="error-text" data-testid="supplement-error">{{ error }}</p>
      <div class="page-actions">
        <button class="btn" type="button" data-testid="supplement-cancel" @click="onCancel">取消</button>
        <button class="btn primary" type="submit" data-testid="supplement-submit" :disabled="busy">
          {{ busy ? '提交中…' : '补录并提交核查' }}
        </button>
      </div>
    </form>
  </div>
</template>

<script setup lang="ts">
import { ref } from 'vue'
import type { EntryRow } from '@/data/types'

const props = defineProps<{ row: EntryRow; busy?: boolean; error?: string }>()
const emit = defineEmits<{
  (event: 'submit', values: { 标样浓度: string; 核查结果: string }): void
  (event: 'cancel'): void
}>()

const initialConcentration = String(props.row['标样浓度'] ?? '')
const concentration = ref(initialConcentration === '待测定' ? '' : initialConcentration)
const initialResult = String(props.row['核查结果'] ?? '')
const result = ref(initialResult === '未核查' ? '' : initialResult)

function onSubmit() {
  emit('submit', { 标样浓度: concentration.value.trim(), 核查结果: result.value.trim() })
}

function onCancel() {
  emit('cancel')
}
</script>

<style scoped>
.recovery-modal-backdrop {
  z-index: 40;
}
.supplement-modal {
  width: min(620px, 100%);
}
.supplement-hint {
  font-size: 13px;
  line-height: 1.7;
  color: #50665e;
  background: #f2f7f4;
  border: 1px solid #cfdbd5;
  border-radius: 8px;
  padding: 10px 12px;
  margin: 0 0 14px;
}
.supplement-modal input:disabled {
  background: #eef2f0;
  color: #344e40;
}
</style>
