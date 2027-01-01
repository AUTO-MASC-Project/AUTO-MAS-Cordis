import { adapterFeature } from '@auto-mas/plugin-sdk/server/adapters'
import { runProcess } from '@auto-mas/plugin-sdk/server/execution'

export default adapterFeature({
  id: 'example-game',
  title: '示例游戏',
  description: '运行示例脚本的每日任务。',
  isolation: { mode: 'arguments' },
  scriptFields: [
    { key: 'program', label: '脚本程序', kind: 'hostpath', required: true },
  ],
  accountFields: [
    { key: 'stage', label: '关卡', hint: '留空使用脚本自己的设置。', level: 2, plannable: true },
  ],

  async run(script, options) {
    const { program } = script.adapterConfig as { program: string }
    const { stage } = (script.accountConfig ?? {}) as { stage?: string }
    await runProcess({ ...script, command: program, args: stage ? ['--stage', stage] : [] }, options)
  },

  // “[开始] 领取邮件” 和 “[完成] 领取邮件” 变成时间线上的步骤。
  parseTaskLog(line) {
    const match = /^\[(开始|完成)\] (.+)$/u.exec(line)
    if (match) return { label: match[2]!, status: match[1] === '开始' ? 'started' : 'completed' }
  },

  // 每次运行新建一个，边读边数，结束时交出总结。
  observeLog() {
    let done = 0
    return {
      line(text) { if (text.startsWith('[完成] ')) done++ },
      finish: outcome => outcome === 'success' ? { outcome: 'completed', summary: `完成了 ${done} 项任务` } : undefined,
    }
  },
}).component
