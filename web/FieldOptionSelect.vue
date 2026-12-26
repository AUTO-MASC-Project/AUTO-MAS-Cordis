<script setup lang="ts">
import { computed } from 'vue'
import type { FieldOption, FieldScalar, OptionResult } from './api'
import { displayOptions, optionGroups, optionHints, optionText, searchable, type OptionField } from './field-options'
import { tr } from './locale'

const props = defineProps<{
  field: OptionField; modelValue: unknown; result?: OptionResult; loading?: boolean; clearable?: boolean; disabled?: boolean
  /** The saved value, kept on save even when it is no longer offered. */
  stored?: unknown
  /** Shown while nothing is chosen; defaults to 请选择. */
  placeholder?: string
}>()
const emit = defineEmits<{ 'update:modelValue': [value: FieldScalar | FieldScalar[] | undefined] }>()
const multiple = computed(() => props.field.kind === 'multiselect')
const options = computed(() => displayOptions(props.field, props.result, props.modelValue))
const groups = computed(() => optionGroups(options.value))
const hints = computed(() => optionHints(props.field, props.result, props.modelValue, props.stored))
const value = computed(() => multiple.value ? Array.isArray(props.modelValue) ? props.modelValue : []
  : ['string', 'number', 'boolean'].includes(typeof props.modelValue) ? props.modelValue : undefined)
/**
 * A disabled option that is selected in a multiselect stays removable: Element Plus locks the tag and the dropdown entry of
 * disabled options, so it is only greyed (docs/contracts/options.md §2.8 lets a source mark a stored value disabled).
 */
const locked = (option: FieldOption) => option.disabled === true && !(multiple.value && Array.isArray(value.value) && value.value.includes(option.value))
</script>

<template>
  <el-select :model-value="value" :multiple="multiple" :placeholder="tr(placeholder ?? '请选择')" :clearable="clearable" :disabled="disabled"
    :value-on-clear="multiple ? undefined : ''" :loading="loading" :filterable="searchable(field, options)"
    :allow-create="field.allowCustom === true" :default-first-option="field.allowCustom === true" popper-class="field-option-popper"
    @update:model-value="emit('update:modelValue', $event)">
    <template v-for="group in groups" :key="group.label ?? ''">
      <el-option-group v-if="group.label" :label="group.label">
        <el-option v-for="option in group.options" :key="`${typeof option.value}:${option.value}`" :label="optionText(option, 'label')"
          :value="option.value" :disabled="locked(option)" :class="{ 'field-option-described': option.description, 'field-option-unavailable': option.disabled }">
          <span class="field-option-label">{{ optionText(option, 'label') }}</span>
          <small v-if="option.description" class="field-option-description">{{ optionText(option, 'description') }}</small>
        </el-option>
      </el-option-group>
      <template v-else>
        <el-option v-for="option in group.options" :key="`${typeof option.value}:${option.value}`" :label="optionText(option, 'label')"
          :value="option.value" :disabled="locked(option)" :class="{ 'field-option-described': option.description, 'field-option-unavailable': option.disabled }">
          <span class="field-option-label">{{ optionText(option, 'label') }}</span>
          <small v-if="option.description" class="field-option-description">{{ optionText(option, 'description') }}</small>
        </el-option>
      </template>
    </template>
  </el-select>
  <p v-for="hint in hints" :key="hint" class="field-hint field-option-hint" role="status">{{ hint }}</p>
</template>
