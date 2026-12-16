// The workbench (architecture §7.4): the real app in floating windows on the graph, the wire below.
// Three people, Jonas met Noah and Noah met Lea before the page opened: God's eye shows three
// people and two meetings; as Jonas, Lea does not exist; the wire lists the encounter's documents;
// a phone taken offline says so.
import { expect, test, type Page } from '@playwright/test'

async function bench(page: Page) {
  await page.setViewportSize({ width: 1400, height: 900 })
  await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' })
  await page.goto(`/?${new URLSearchParams({ scenario: 'workbench', theme: 'light' }).toString()}`)
  await expect(page.getByRole('heading', { name: /Workbench/ })).toBeVisible({ timeout: 60_000 })
  const jonas = page.frameLocator('iframe[name=jonas]')
  await expect(jonas.getByRole('heading', { name: 'Contacts' })).toBeVisible({ timeout: 30_000 })
  return { jonas }
}

test('God’s eye: three people, two meetings; the wire carries the encounter documents', async ({ page }) => {
  await bench(page)
  await expect(page.locator('[data-node]')).toHaveCount(3)
  await expect(page.locator('[data-edge^="e:"]')).toHaveCount(2)
  await expect(page.locator('[data-note]')).toContainText('No device holds this view')
  // the two meetings left documents on the wire, every one taken by its recipient
  await expect(page.locator('[data-wire]').first()).toBeVisible()
  const dispositions = await page.locator('[data-wire] td:nth-child(4)').allTextContents()
  expect(dispositions.length).toBeGreaterThanOrEqual(4)
  expect(dispositions.every((d) => d === 'taken')).toBe(true)
})

test('as Jonas: only Noah exists; the Noah–Lea meeting is not his to see', async ({ page }) => {
  await bench(page)
  await page.getByRole('group', { name: 'Camera' }).getByRole('button', { name: 'Jonas' }).click()
  await expect(page.locator('[data-node]')).toHaveCount(2)
  await expect(page.locator('[data-edge^="e:"]')).toHaveCount(1)
  await expect(page.locator('[data-note]')).toContainText('Jonas Weber')
  await expect(page).toHaveScreenshot('workbench-as-jonas.png', { mask: [page.locator('iframe')] })
})

test('a phone taken offline says so; the window can be docked and opened again from the node', async ({ page }) => {
  await bench(page)
  const noah = page.locator('[data-window=noah]')
  await noah.getByRole('button', { name: 'online', exact: true }).click()
  await expect(noah.getByRole('button', { name: 'offline', exact: true })).toHaveAttribute('aria-pressed', 'true')
  await noah.getByRole('button', { name: 'collapse Noah Lindqvist' }).click()
  await expect(page.locator('[data-window=noah]')).toHaveCount(0)
  await page.locator('.wb-dock').getByRole('button', { name: 'Noah' }).click()
  await expect(page.locator('[data-window=noah]')).toHaveCount(1)
})

test('two berths: opening Lea from her node closes the phone longest untouched, and Lea takes its place', async ({ page }) => {
  await bench(page)
  const jonasAt = await page.locator('[data-window=jonas]').boundingBox()
  await page.locator('[data-window=noah]').click()
  await page.locator('[data-node=lea]').click()
  await expect(page.locator('[data-window=jonas]')).toHaveCount(0)
  await expect(page.locator('[data-window=lea]')).toHaveCount(1)
  const leaAt = await page.locator('[data-window=lea]').boundingBox()
  expect(leaAt?.x).toBe(jonasAt?.x)
  expect(leaAt?.y).toBe(jonasAt?.y)
  // four at once: the gear
  await page.getByRole('button', { name: 'settings' }).click()
  await page.getByRole('group', { name: 'Devices open at once' }).getByRole('button', { name: '4' }).click()
  await page.locator('[data-node=jonas]').click()
  await expect(page.locator('[data-window]')).toHaveCount(3)
})

test('the ceremony: Noah shows his code, Jonas scans it; while the camera is open the stage says so, then the question, the confirmation, the edge', async ({ page }) => {
  await page.setViewportSize({ width: 1400, height: 900 })
  await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' })
  await page.goto(`/?${new URLSearchParams({ scenario: 'workbench', theme: 'light', met: 'none' }).toString()}`)
  const jonas = page.frameLocator('iframe[name=jonas]')
  const noah = page.frameLocator('iframe[name=noah]')
  await expect(jonas.getByRole('heading', { name: 'Contacts' })).toBeVisible({ timeout: 60_000 })
  await expect(noah.getByRole('heading', { name: 'Contacts' })).toBeVisible({ timeout: 30_000 })
  await expect(page.locator('[data-edge^="e:"]')).toHaveCount(0)
  await noah.getByRole('button', { name: 'Verify in person' }).click()
  await expect(noah.getByRole('img', { name: 'Your verification code' })).toBeVisible()
  await jonas.getByRole('button', { name: 'Verify in person' }).click()
  await jonas.getByRole('button', { name: 'Scan code' }).click()
  // the camera is open: the stage names the scanner and the code it is pointed at
  await expect(page.locator('[data-ceremony="jonas>noah"]')).toHaveCount(1)
  await expect(jonas.getByRole('heading', { name: 'Is this the person in front of you?' })).toBeVisible({ timeout: 10_000 })
  await expect(page.locator('[data-ceremony]')).toHaveCount(0)
  await jonas.getByRole('button', { name: 'Confirm', exact: true }).click()
  await expect(jonas.getByRole('heading', { name: 'Noah Lindqvist verified' })).toBeVisible()
  await expect(page.locator('[data-edge^="e:"]')).toHaveCount(1)
  // over the mediator Noah's code screen asks for Jonas by itself (E9); Noah confirms there
  await expect(noah.getByRole('button', { name: 'Confirm', exact: true })).toBeVisible({ timeout: 15_000 })
  await noah.getByRole('button', { name: 'Confirm', exact: true }).click()
  await expect(noah.getByRole('heading', { name: /^You and Jonas are now connected\.$/ })).toBeVisible({ timeout: 15_000 })
  // the graph's own lines: the legend draws a one-way line of its own
  await expect(page.getByRole('group', { name: 'the trust graph' }).locator('.wb-edge.one')).toHaveCount(0)
})

test('a second meeting of Noah and Lea: one entry again on both phones, by itself as the clock runs', async ({ page }) => {
  await page.setViewportSize({ width: 1400, height: 900 })
  await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' })
  await page.goto(`/?${new URLSearchParams({ scenario: 'workbench', theme: 'light', people: 'jonas,noah,lea', met: 'noah-lea' }).toString()}`)
  const noah = page.frameLocator('iframe[name=noah]')
  await expect(noah.getByRole('heading', { name: 'Contacts' })).toBeVisible({ timeout: 60_000 })
  await page.locator('[data-node=lea]').click()
  const lea = page.frameLocator('iframe[name=lea]')
  await expect(lea.getByRole('heading', { name: 'Contacts' })).toBeVisible({ timeout: 30_000 })
  await noah.getByRole('button', { name: 'Verify in person' }).click()
  await lea.getByRole('button', { name: 'Verify in person' }).click()
  await lea.getByRole('button', { name: 'Scan code' }).click()
  await lea.getByRole('button', { name: 'Confirm', exact: true }).click()
  await noah.getByRole('button', { name: 'Confirm', exact: true }).click({ timeout: 15_000 })
  const count = (at: string) => page.evaluate(async (id) => {
    const w = await (window as unknown as { __wotWorkbench: Promise<{ devices: Map<string, { port: { stores: { contacts: { get(): { status: string; value?: unknown[] } } } } }> }> }).__wotWorkbench
    const v = w.devices.get(id)!.port.stores.contacts.get()
    return v.status === 'ready' ? (v.value ?? []).length : -1
  }, at)
  await expect.poll(() => count('lea'), { timeout: 20_000 }).toBe(1)
  await expect.poll(() => count('noah'), { timeout: 20_000 }).toBe(1)
})

test('a person’s camera shows only its own device: Noah trusts Jonas while Jonas is offline, Jonas’s camera shows it only after delivery (#512)', async ({ page }) => {
  await page.setViewportSize({ width: 1400, height: 900 })
  await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' })
  await page.goto(`/?${new URLSearchParams({ scenario: 'workbench', theme: 'light', people: 'jonas,noah', met: 'jonas-noah' }).toString()}`)
  await expect(page.frameLocator('iframe[name=jonas]').getByRole('heading', { name: 'Contacts' })).toBeVisible({ timeout: 60_000 })
  await page.locator('[data-window=jonas]').getByRole('button', { name: 'online', exact: true }).click()
  await page.evaluate(async () => {
    type W = { devices: Map<string, { port: { stores: { contacts: { get(): { status: string; value?: { id: string; name: string | null }[] } } }; trust: { giveTrust(id: string): { done: Promise<unknown> } } } }> }
    const w = (await (window as unknown as { __wotWorkbench: Promise<W> }).__wotWorkbench)
    const noah = w.devices.get('noah')!
    const v = noah.port.stores.contacts.get()
    const jonas = (v.value ?? []).find((c) => c.name === 'Jonas Weber')!
    await noah.port.trust.giveTrust(jonas.id).done
  })
  await page.getByRole('group', { name: 'Camera' }).getByRole('button', { name: 'Noah' }).click()
  await expect(page.locator('[data-edge="t:jonas|noah"]')).toHaveCount(1, { timeout: 15_000 })
  await page.getByRole('group', { name: 'Camera' }).getByRole('button', { name: 'Jonas' }).click()
  await page.waitForTimeout(2500)
  await expect(page.locator('[data-edge="t:jonas|noah"]')).toHaveCount(0)
  await page.locator('[data-window=jonas]').getByRole('button', { name: 'offline', exact: true }).click()
  await expect(page.locator('[data-edge="t:jonas|noah"]')).toHaveCount(1, { timeout: 20_000 })
})

test('a person’s camera shows names and pictures as its own device holds them: Noah renames while Jonas is offline (#517)', async ({ page }) => {
  await page.setViewportSize({ width: 1400, height: 900 })
  await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' })
  await page.goto(`/?${new URLSearchParams({ scenario: 'workbench', theme: 'light', people: 'jonas,noah', met: 'jonas-noah' }).toString()}`)
  await expect(page.frameLocator('iframe[name=jonas]').getByRole('heading', { name: 'Contacts' })).toBeVisible({ timeout: 60_000 })
  type W = {
    devices: Map<string, { port: { stores: { contacts: { get(): { status: string; value?: { id: string; name: string | null }[] } } }; trust: { giveTrust(id: string): { done: Promise<unknown> }; setProfile(p: { name: string }): { done: Promise<unknown> } } } }>
  }
  // Noah's profile reaches the people he trusts: he trusts Jonas first, while both are online
  await page.evaluate(async () => {
    const w = await (window as unknown as { __wotWorkbench: Promise<W> }).__wotWorkbench
    const noah = w.devices.get('noah')!
    const jonas = (noah.port.stores.contacts.get().value ?? []).find((c) => c.name === 'Jonas Weber')!
    await noah.port.trust.giveTrust(jonas.id).done
  })
  await page.getByRole('group', { name: 'Camera' }).getByRole('button', { name: 'Jonas' }).click()
  await expect(page.locator('[data-edge="t:jonas|noah"]')).toHaveCount(1, { timeout: 20_000 })
  await expect(page.locator('[data-node=noah]')).toContainText('Noah')

  // Jonas offline; Noah renames himself
  await page.locator('[data-window=jonas]').getByRole('button', { name: 'online', exact: true }).click()
  await page.evaluate(async () => {
    const w = await (window as unknown as { __wotWorkbench: Promise<W> }).__wotWorkbench
    await w.devices.get('noah')!.port.trust.setProfile({ name: 'Secret Rename' }).done
  })
  // God's eye knows it at once; Jonas's camera does not, his device has not received it
  await page.getByRole('group', { name: 'Camera' }).getByRole('button', { name: "God's eye" }).click()
  await expect(page.locator('[data-node=noah]')).toContainText('Secret', { timeout: 10_000 })
  await page.getByRole('group', { name: 'Camera' }).getByRole('button', { name: 'Jonas' }).click()
  await page.waitForTimeout(2500)
  await expect(page.locator('[data-node=noah]')).toContainText('Noah')
  await expect(page.locator('[data-node=noah]')).not.toContainText('Secret')

  // back online: once delivered, Jonas's camera shows the new name
  await page.locator('[data-window=jonas]').getByRole('button', { name: 'offline', exact: true }).click()
  await expect(page.locator('[data-node=noah]')).toContainText('Secret', { timeout: 30_000 })
})

test('the wire can be dragged taller and shorter by its handle', async ({ page }) => {
  await page.setViewportSize({ width: 1400, height: 900 })
  await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' })
  await page.goto(`/?${new URLSearchParams({ scenario: 'workbench', theme: 'light' }).toString()}`)
  await expect(page.frameLocator('iframe[name=jonas]').getByRole('heading', { name: 'Contacts' })).toBeVisible({ timeout: 60_000 })
  const wire = page.getByRole('region', { name: 'On the wire' })
  const before = (await wire.boundingBox())!.height
  const phone = page.locator('[data-window=jonas] .wb-win-screen')
  const phoneBefore = (await phone.boundingBox())!.height
  const handle = (await page.getByRole('separator', { name: 'Resize the wire' }).boundingBox())!
  await page.mouse.move(handle.x + handle.width / 2, handle.y + 4)
  await page.mouse.down()
  await page.mouse.move(handle.x + handle.width / 2, handle.y - 200, { steps: 5 })
  await page.mouse.up()
  await expect.poll(async () => (await wire.boundingBox())!.height).toBeGreaterThan(before + 150)
  // the wire moves over the stage: no phone changes its size
  expect((await phone.boundingBox())!.height).toBe(phoneBefore)
  await page.getByRole('separator', { name: 'Resize the wire' }).focus()
  await page.keyboard.press('ArrowDown')
  await expect.poll(async () => (await wire.boundingBox())!.height).toBeLessThan(before + 200)
})

test('a rename in the phone shows on its frame: the name, and the colour of the new name', async ({ page }) => {
  const { jonas } = await bench(page)
  const win = page.locator('[data-window=jonas]')
  const colour = () => win.evaluate((el) => getComputedStyle(el).getPropertyValue('--wb-person'))
  const before = await colour()
  await jonas.getByRole('navigation').first().getByRole('button', { name: /^Profile/ }).click()
  await jonas.getByRole('button', { name: 'Edit profile' }).click()
  // a name in another slot of the avatar palette than "Jonas Weber"
  await jonas.getByRole('textbox', { name: 'Name', exact: true }).fill('Mia Weber')
  await jonas.getByRole('button', { name: 'Save' }).click()
  await expect(win.locator('.wb-win-head .name')).toHaveText('Mia Weber')
  await expect(page.locator('.wb-chip', { hasText: 'Mia' })).toBeVisible()
  expect(await colour()).not.toBe(before)
})

test('the wire is filterable by task type: hiding the acknowledgements leaves the rest, all brings them back', async ({ page }) => {
  await bench(page)
  await expect(page.locator('[data-wire]').first()).toBeVisible()
  const types = page.getByRole('group', { name: 'Task types shown' })
  const ack = types.locator('[data-wire-type="delivery-ack/0.1"]')
  await expect(ack).toHaveAttribute('aria-pressed', 'true')
  const all = await page.locator('[data-wire]').count()
  await ack.click()
  await expect(ack).toHaveAttribute('aria-pressed', 'false')
  await expect(page.locator('[data-wire] td.type', { hasText: 'delivery-ack/0.1' })).toHaveCount(0)
  const rest = await page.locator('[data-wire]').count()
  expect(rest).toBeGreaterThan(0)
  expect(rest).toBeLessThan(all)
  await expect(page.locator('.wb-wire-head .sub')).toContainText(`${rest} of ${all} entries`)
  await types.getByRole('button', { name: 'none', exact: true }).click()
  await expect(page.locator('[data-wire]')).toHaveCount(0)
  await expect(page.getByText('every task type on the wire is hidden')).toBeVisible()
  await types.getByRole('button', { name: 'all', exact: true }).click()
  await expect(page.locator('[data-wire]')).toHaveCount(all)
})
