// The diagnostics screen shows the stock in numbers and shares it with the entries; without an open
// identity (no stock) the section is absent and the shared text has none.
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { createNavStore } from '../src/app/nav'
import { DiagnosticsScreen, installDiagnostics } from '../src/app/error-report'
import { AppContextProvider } from '../src/hooks'
import { LanguageProvider } from '../src/i18n'
import { en } from '../src/i18n/en'
import { ToastProvider } from '../src/ui/primitives'
import { composeScenario } from '../harness/boot'
import { iiw } from '../harness/scenarios'

afterEach(() => {
  cleanup()
  installDiagnostics(null)
})

const LINES = ['library 0.52.0 · codec 16 (library writes 16) · recognition active', 'violations: none']

async function shared(stock: (() => Promise<readonly string[] | null>) | undefined) {
  const comp = composeScenario(iiw)
  const texts: string[] = []
  const platform = { ...comp.platform, share: { ...comp.platform.share, shareFile: async (f: { text: string }) => (texts.push(f.text), 'shared' as const) } }
  installDiagnostics({ list: () => [], clear: () => undefined, ...(stock ? { stock } : {}) })
  render(
    <LanguageProvider lang="en">
      <ToastProvider>
        <AppContextProvider value={{ port: comp.port, platform, nav: createNavStore() }}>
          <DiagnosticsScreen onBack={() => undefined} />
        </AppContextProvider>
      </ToastProvider>
    </LanguageProvider>,
  )
  return { texts, platform }
}

it('the stock is listed and is part of the shared text', async () => {
  const { texts } = await shared(async () => LINES)
  await screen.findByText(en.diagnostics.stock)
  expect([...(document.querySelector('[data-testid="diagnostics-stock"]')?.querySelectorAll('li') ?? [])].map((l) => l.textContent)).toEqual(LINES)
  fireEvent.click(screen.getByRole('button', { name: en.diagnostics.share }))
  await vi.waitFor(() => expect(texts).toHaveLength(1))
  expect(texts[0]!.split('\n').slice(2, 6)).toEqual(['', 'stock', ...LINES])
})

it.each([
  ['no identity is open', async () => null],
  ['the reader has no stock', undefined],
] as const)('%s: no stock section, none in the shared text', async (_, stock) => {
  const { texts } = await shared(stock)
  await screen.findByText(en.diagnostics.empty)
  expect(screen.queryByText(en.diagnostics.stock)).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: en.diagnostics.share }))
  await vi.waitFor(() => expect(texts).toHaveLength(1))
  expect(texts[0]).not.toContain('stock')
})

it.each([
  ['answers none', async (): Promise<readonly string[] | null> => null],
  ['fails', async (): Promise<readonly string[] | null> => Promise.reject(new Error('read failed'))],
] as const)('a stock shown earlier is not shared when the read at the share %s: the section goes, the text has none', async (_, later) => {
  let calls = 0
  const { texts } = await shared(async (): Promise<readonly string[] | null> => (calls++ === 0 ? LINES : later()))
  await screen.findByText(en.diagnostics.stock)
  fireEvent.click(screen.getByRole('button', { name: en.diagnostics.share }))
  await vi.waitFor(() => expect(texts).toHaveLength(1))
  expect(texts[0]).not.toContain('stock')
  expect(texts[0]).not.toContain('violations')
  await vi.waitFor(() => expect(screen.queryByText(en.diagnostics.stock)).toBeNull())
})

it('a share still reading the stock when the screen goes hands nothing to the platform', async () => {
  let release!: () => void
  const held = new Promise<void>((r) => (release = r))
  let calls = 0
  const { texts } = await shared(async (): Promise<readonly string[] | null> => (calls++ === 0 ? LINES : (await held, LINES)))
  await screen.findByText(en.diagnostics.stock)
  fireEvent.click(screen.getByRole('button', { name: en.diagnostics.share }))
  cleanup()
  release()
  await new Promise((r) => setTimeout(r, 20))
  expect(texts).toEqual([])
})

it('a share whose file hand-over ends after the screen went offers no text share and copies nothing', async () => {
  let release!: () => void
  const held = new Promise<void>((r) => (release = r))
  const later: string[] = []
  const comp = composeScenario(iiw)
  const platform = {
    ...comp.platform,
    share: { shareFile: async () => (later.push('file'), await held, 'unsupported' as const), share: async () => (later.push('text'), 'unsupported' as const) },
    clipboard: { ...comp.platform.clipboard, copy: async () => (later.push('copy'), true) },
  }
  installDiagnostics({ list: () => [], clear: () => undefined, stock: async () => LINES })
  render(
    <LanguageProvider lang="en">
      <ToastProvider>
        <AppContextProvider value={{ port: comp.port, platform: platform as unknown as typeof comp.platform, nav: createNavStore() }}>
          <DiagnosticsScreen onBack={() => undefined} />
        </AppContextProvider>
      </ToastProvider>
    </LanguageProvider>,
  )
  await screen.findByText(en.diagnostics.stock)
  fireEvent.click(screen.getByRole('button', { name: en.diagnostics.share }))
  await vi.waitFor(() => expect(later).toEqual(['file']))
  cleanup()
  release()
  await new Promise((r) => setTimeout(r, 20))
  expect(later).toEqual(['file'])
})
