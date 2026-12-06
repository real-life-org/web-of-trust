// Every state of the login machine has a screen catalog entry (architecture §7.2), and every entry renders.
import { describe, expect, it } from 'vitest'
import { render, screen } from '@testing-library/react'
import { LOGIN_CATALOG, LOGIN_CATALOG_STATES } from '../harness/catalog-login'
import { composeScenario } from '../harness/boot'
import { iiw } from '../harness/scenarios'
import { App } from '../src/app/App'
import { LOGIN_STATES } from '../src/flows/login'

describe('login screen catalog', () => {
  it('has an entry for every state but exit', () => {
    expect(LOGIN_STATES.filter((s) => s !== 'exit' && !LOGIN_CATALOG_STATES.includes(s))).toEqual([])
  })

  it.each(LOGIN_CATALOG.map((e) => [e.id, e] as const))('%s renders', async (_id, entry) => {
    render(<App composition={{ ...composeScenario(iiw), flowOverride: entry.override }} />)
    expect(await screen.findByRole('heading', { level: 1, name: 'Log in' })).toBeInTheDocument()
  })
})
