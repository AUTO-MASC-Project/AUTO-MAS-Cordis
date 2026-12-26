export type DesktopPreferences = { tray: boolean; closeToTray: boolean; openAtLogin: boolean }
export type DesktopTrayItem = { id: string; label: string }
export type DesktopNativeAction = { kind: 'open-folder' | 'open-node-terminal'; directory: string }
  | { kind: 'show-message'; title: string; message: string; detail?: string }

export type DesktopStatus = {
  platform: string
  tray: boolean
  closeToTray: boolean
  login: 'enabled' | 'disabled' | 'requires-approval' | 'unsupported' | 'error'
  trayError: boolean
  trayActions?: boolean
}

export interface DesktopHost {
  apply(owner: string, preferences: DesktopPreferences): Promise<DesktopStatus>
  release(owner: string): Promise<void>
  status(): Promise<DesktopStatus>
  /** `path` is the console page shown when the user clicks the notification, such as `/notification-center?id=…`. */
  notify?(content: { title: string; body: string; path?: string }): Promise<boolean>
  setTrayActions?(owner: string, items: readonly DesktopTrayItem[]): Promise<void>
  onTrayAction?(owner: string, handler: (id: string) => void): () => void
  performNative?(owner: string, operation: DesktopNativeAction): Promise<void>
}

const requestType = 'mas-desktop-request'
const responseType = 'mas-desktop-response'
type Message = { type?: string; id?: number; status?: DesktopStatus; shown?: boolean; accepted?: boolean; error?: string }

export function processDesktopHost(): DesktopHost | undefined {
  const managed = process.env.MAS_MANAGED_DESKTOP === '1'
  delete process.env.MAS_MANAGED_DESKTOP
  if (!managed || !process.versions.electron || !process.connected || !process.send) return
  let sequence = 0

  function request<T>(input: Record<string, unknown>, read: (message: Message) => T | undefined) {
    return new Promise<T>((resolve, reject) => {
      const id = ++sequence
      const disconnect = () => finish(new Error('桌面客户端连接已关闭'))
      const response = (message: Message | null) => {
        if (message?.type !== responseType || message.id !== id) return
        finish(message.error ? new Error(message.error) : undefined, read(message))
      }
      const timer = setTimeout(() => finish(new Error('桌面客户端未响应')), 4000)
      timer.unref()
      function finish(error?: Error, result?: T) {
        clearTimeout(timer)
        process.removeListener('message', response)
        process.removeListener('disconnect', disconnect)
        if (result !== undefined) resolve(result)
        else reject(error ?? new Error('桌面客户端未接受此操作'))
      }
      if (!process.connected || !process.send) {
        disconnect()
        return
      }
      process.on('message', response)
      process.once('disconnect', disconnect)
      try {
        process.send({ type: requestType, id, ...input }, error => {
          if (error) disconnect()
        })
      } catch { disconnect() }
    })
  }

  return {
    apply: (owner, preferences) => request({ action: 'apply', owner, preferences }, reply => reply.status),
    release: async owner => { if (process.connected) await request({ action: 'release', owner }, reply => reply.status) },
    status: () => request({ action: 'status' }, reply => reply.status),
    notify: content => request({ action: 'notify', content }, reply => reply.shown),
    setTrayActions: async (owner, items) => {
      await request({ action: 'tray-actions', owner, items }, reply => reply.accepted || undefined)
    },
    onTrayAction(owner, handler) {
      const listener = (message: { type?: unknown; owner?: unknown; id?: unknown } | null) => {
        if (message?.type === 'mas-desktop-tray-action' && message.owner === owner && typeof message.id === 'string') handler(message.id)
      }
      process.on('message', listener)
      return () => { process.off('message', listener) }
    },
    performNative: async (owner, operation) => {
      await request({ action: 'native', owner, operation }, reply => reply.accepted || undefined)
    },
  }
}
