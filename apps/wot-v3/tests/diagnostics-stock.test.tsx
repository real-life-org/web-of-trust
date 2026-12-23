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
  return { texts }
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
