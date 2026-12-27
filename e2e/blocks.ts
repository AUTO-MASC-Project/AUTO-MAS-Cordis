import { expect, type Page } from '@playwright/test'

// The flyout keeps its own block canvas in the page, so only the main workspace is searched.
const placed = 'svg:not(.blocklyFlyout) > .blocklyWorkspace > .blocklyBlockCanvas g[data-id]'
export const blockIds = (page: Page) => page.evaluate(selector =>
  [...document.querySelectorAll(selector)].map(group => group.getAttribute('data-id')!), placed)

// Block IDs contain characters that CSS selectors cannot carry, so blocks are found by their position in the list.
export async function block(page: Page, id: string) {
  return page.locator(placed).nth((await blockIds(page)).indexOf(id))
}

type Spot = { below: string } | { inside: string } | { socket: string } | { x: number; y: number }

/** Drags a block out of the toolbox and drops its top-left corner on the spot. Returns the new block's ID. */
export async function place(page: Page, category: string, text: string, spot: Spot) {
  const before = await blockIds(page)
  let corner: { x: number; y: number }
  if ('x' in spot) corner = spot
  else {
    const anchor = (await (await block(page, 'below' in spot ? spot.below : 'inside' in spot ? spot.inside : spot.socket)).locator('> path.blocklyPath').first().boundingBox())!
    // A value socket of the first row sits on the block's right edge.
    corner = 'below' in spot ? { x: anchor.x, y: anchor.y + anchor.height } : 'inside' in spot ? { x: anchor.x + 26, y: anchor.y + 36 }
      : { x: anchor.x + anchor.width - 6, y: anchor.y + 2 }
  }
  await page.locator('.blocklyToolboxCategory', { hasText: new RegExp(`^${category}$`, 'u') }).click()
  const source = (await page.locator('.blocklyFlyout g.blocklyDraggable', { hasText: text }).first().locator('> path.blocklyPath').first().boundingBox())!
  // The left edge at mid height is block body on every shape, clear of rounded corners and editable fields.
  const grip = { x: 8, y: source.height / 2 }
  await page.mouse.move(source.x + grip.x, source.y + grip.y)
  await page.mouse.down()
  await page.mouse.move(source.x + grip.x + 15, source.y + grip.y + 15, { steps: 4 })
  await page.mouse.move(corner.x + grip.x, corner.y + grip.y, { steps: 14 })
  await page.mouse.move(corner.x + grip.x + 2, corner.y + grip.y + 2, { steps: 2 })
  await page.mouse.up()
  await expect.poll(async () => (await blockIds(page)).filter(id => !before.includes(id)).length).toBeGreaterThan(0)
  return (await blockIds(page)).filter(id => !before.includes(id))[0]
}
