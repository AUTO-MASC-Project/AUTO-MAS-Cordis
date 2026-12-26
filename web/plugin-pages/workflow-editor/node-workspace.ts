import * as Blockly from 'blockly'
import * as zhHans from 'blockly/msg/zh-hans'

import { nodeBlocks as blocks, nodeToolbox as toolbox } from '../../../server/blockly-toolbox'
export { exampleState } from '../../../server/blockly-toolbox'

export type WorkspaceState = Record<string, unknown>

/** Also used by the workflow workspace, which shares the data blocks. */
export function defineNodeBlocks() {
  Blockly.common.defineBlocksWithJsonArray(blocks.filter(block => !Blockly.Blocks[block.type]))
}

function themeColors() {
  const style = getComputedStyle(document.documentElement)
  const token = (key: string, fallback: string) => style.getPropertyValue(`--mas-${key}`).trim() || fallback
  return {
    workspaceBackgroundColour: token('background', '#f4f6fb'),
    toolboxBackgroundColour: token('surface', '#ffffff'),
    toolboxForegroundColour: token('text', '#17233c'),
    flyoutBackgroundColour: token('surface', '#ffffff'),
    flyoutForegroundColour: token('text', '#17233c'),
    scrollbarColour: token('muted', '#5e6c84'),
    insertionMarkerColour: token('focus', '#7885fc'),
    cursorColour: token('focus', '#7885fc'),
  }
}

export function createBlocklyWorkspace(host: HTMLElement, onChange: () => void) {
  Blockly.setLocale(Object.fromEntries(Object.entries(zhHans).filter((entry): entry is [string, string] => typeof entry[1] === 'string')))
  defineNodeBlocks()
  let colours = themeColors()
  const theme = () => Blockly.Theme.defineTheme('masc-workspace', { name: 'masc-workspace',
    base: Blockly.Themes.Classic, componentStyles: colours })
  const workspace = Blockly.inject(host, {
    toolbox,
    theme: theme(),
    media: import.meta.url.includes('/api/ui/v1/views/') ? new URL(/* @vite-ignore */ 'media/', import.meta.url).href : '/blockly-media/',
    sounds: false,
    trashcan: false,
    maxBlocks: 300,
    zoom: { controls: false, wheel: false, pinch: true, minScale: 0.45, maxScale: 1.6, startScale: 0.85 },
    move: { scrollbars: true, drag: true, wheel: true },
    grid: { spacing: 24, length: 2, colour: colours.scrollbarColour, snap: false },
  })
  const change: Parameters<Blockly.WorkspaceSvg['addChangeListener']>[0] = event => {
    if (!event.isUiEvent) onChange()
  }
  workspace.addChangeListener(change)
  const resized = new ResizeObserver(() => Blockly.svgResize(workspace))
  resized.observe(host)
  const appearance = new MutationObserver(() => {
    const next = themeColors()
    if (JSON.stringify(colours) !== JSON.stringify(next)) {
      colours = next
      workspace.setTheme(theme())
    }
  })
  appearance.observe(document.documentElement, { attributes: true, attributeFilter: ['style', 'data-mas-mode'] })
  return {
    state: () => Blockly.serialization.workspaces.save(workspace) as WorkspaceState,
    size: () => workspace.getAllBlocks(false).length,
    zoom: (direction: number) => workspace.zoomCenter(direction),
    fit: () => workspace.zoomToFit(),
    load(state: WorkspaceState, recordUndo = false) {
      Blockly.serialization.workspaces.load(state, workspace, { recordUndo })
      if (!recordUndo) workspace.clearUndo()
      workspace.scrollCenter()
    },
    dispose() {
      appearance.disconnect()
      resized.disconnect()
      workspace.removeChangeListener(change)
      workspace.dispose()
    },
  }
}
