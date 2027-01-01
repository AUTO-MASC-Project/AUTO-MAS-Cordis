import { Schema } from '@auto-mas/plugin-sdk/server/schema'
import { channelFeature, jsonObject, notificationJson, postJson } from '@auto-mas/plugin-sdk/server/notifications/channel'
import { NotificationError } from '@auto-mas/plugin-sdk/server/notifications/service'

const Config = Schema.object({
  server: Schema.string().role('link').default('https://api.day.app').description('服务器地址'),
  deviceKey: Schema.string().role('secret').required().description('设备密钥'),
})

export default channelFeature({
  id: 'bark',
  name: 'Bark 通知',
  description: '推送到 iPhone 上的 Bark',
  config: Config,
  capabilities: { format: 'text', maxTitle: 100, maxBody: 2000 },
  recipient: { label: '设备密钥', placeholder: '留空使用渠道配置的密钥', secret: true },
  async send(config, message, { signal, recipient, network }) {
    const response = await postJson(network.fetch, new URL('/push', config.server), {
      device_key: recipient || config.deviceKey,
      title: message.title,
      body: message.text,
    }, signal)
    if (jsonObject(await notificationJson(response)).code !== 200) {
      throw new NotificationError('Bark 拒绝了此通知，请检查设备密钥')
    }
    return 'submitted'
  },
}).component
