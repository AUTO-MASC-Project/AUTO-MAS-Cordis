<script setup lang="ts">
/** The two workspaces of the workflow plugin, as a small switch in the toolbar of either one. */
const props = defineProps<{ active: 'node' | 'workflow' }>()
</script>

<template>
  <nav class="blockly-switch" aria-label="工作区">
    <span v-if="props.active === 'workflow'" aria-current="page">工作流</span>
    <a v-else href="/workflows/edit/new" title="工作流工作区：编排托管、节点、等待和触发">工作流</a>
    <span v-if="props.active === 'node'" aria-current="page">节点</span>
    <a v-else href="/workflows/nodes" title="节点工作区：编写只做计算的自定义节点，供工作流调用">节点</a>
  </nav>
</template>
