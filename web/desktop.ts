interface DesktopBridge {
  pickFile?(options: { title?: string; directory?: boolean }): Promise<string | null>
  saveFile?(options: { title?: string; suggestedName: string; contents: string }): Promise<string | null>
  /** Runs the handler with the console path of a clicked desktop notification. Returns a function that stops it. */
  onNavigate?(handler: (path: string) => void): () => void
}

declare global {
  interface Window {
    masDesktop?: DesktopBridge
  }
}

export const desktop = window.masDesktop
