import { createApp } from 'vue'
import {
  ElAlert, ElButton, ElForm, ElFormItem, ElInput, ElInputNumber, ElOption, ElOptionGroup, ElSelect,
  ElSwitch, ElTable, ElTableColumn, ElTag,
} from 'element-plus'
import 'element-plus/es/components/base/style/css'
import 'element-plus/es/components/alert/style/css'
import 'element-plus/es/components/button/style/css'
import 'element-plus/es/components/form/style/css'
import 'element-plus/es/components/form-item/style/css'
import 'element-plus/es/components/input/style/css'
import 'element-plus/es/components/input-number/style/css'
import 'element-plus/es/components/message/style/css'
import 'element-plus/es/components/select/style/css'
import 'element-plus/es/components/option-group/style/css'
import 'element-plus/es/components/switch/style/css'
import 'element-plus/es/components/table/style/css'
import 'element-plus/es/components/tag/style/css'
import 'element-plus/theme-chalk/dark/css-vars.css'
import App from './App.vue'
import './style.css'

const app = createApp(App)

for (const component of [
  ElAlert, ElButton, ElForm, ElFormItem, ElInput, ElInputNumber, ElOption, ElOptionGroup, ElSelect,
  ElSwitch, ElTable, ElTableColumn, ElTag,
]) {
  app.component(component.name!, component)
}

app.mount('#app')
