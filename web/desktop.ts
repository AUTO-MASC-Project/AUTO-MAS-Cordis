interface DesktopBridge {
  pickFile?(options: { title?: string; directory?: boolean }): Promise<string | null>
  saveFile?(options: { title?: string; suggestedName: string; contents: string }): Promise<string | null>
}

declare global {
  interface Window {
    masDesktop?: DesktopBridge
  }
}

export const desktop = window.masDesktop
