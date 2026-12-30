import { ElMessageBox } from 'element-plus'
import 'element-plus/es/components/message-box/style/css'

export async function promptName(title: string, value = '', limit = 80, optional = false, message = '输入名称') {
  try {
    const result = await ElMessageBox.prompt(message, title, {
      inputValue: value, confirmButtonText: '确定', cancelButtonText: '取消',
      inputValidator: (input: string) => {
        if (!optional && !input.trim()) return '请输入名称'
        if (input.trim().length > limit) return `名称最多 ${limit} 个字符`
        return true
      },
    })
    return result.value.trim()
  } catch { return undefined }
}

export async function confirmAction(message: string, title: string, confirmButtonText = '确定') {
  try {
    await ElMessageBox.confirm(message, title, { type: 'warning', confirmButtonText, cancelButtonText: '取消' })
    return true
  } catch { return false }
}
