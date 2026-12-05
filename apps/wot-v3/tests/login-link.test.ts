// @vitest-environment node
// Which texts go to the login page (lib/login-link.ts): the app's login address with a fragment, and
// nothing else. What the fragment says is the library's to read when the page opens it.
import { describe, expect, it } from 'vitest'
import { isLoginLink, LOGIN_APP_LINK } from '../src/lib/login-link'

describe('isLoginLink', () => {
  it('the login address with a fragment, also with a slash at its end', () => {
    expect(LOGIN_APP_LINK).toBe('https://web-of-trust.de/a')
    expect(isLoginLink('https://web-of-trust.de/a#client_id=x&request_uri=y')).toBe(true)
    expect(isLoginLink('https://web-of-trust.de/a/#client_id=x&request_uri=y')).toBe(true)
    // the fragment is not judged here
    expect(isLoginLink('https://web-of-trust.de/a#anything')).toBe(true)
  })

  it('everything else is not: no fragment, another path, another host, another scheme, a card, no text', () => {
    for (const raw of [
      'https://web-of-trust.de/a',
      'https://web-of-trust.de/a#',
      'https://web-of-trust.de/a/#',
      'https://web-of-trust.de/about#x',
      'https://web-of-trust.de/a/b#x',
      'https://web-of-trust.de/c#card',
      'https://web-of-trust.de/t#trigger',
      'https://web-of-trust.de.example/a#x',
      'https://example.org/a#x',
      'http://web-of-trust.de/a#x',
      ' https://web-of-trust.de/a#x',
      'openid://?client_id=x',
      '',
    ]) {
      expect(isLoginLink(raw), raw).toBe(false)
    }
    for (const raw of [null, undefined, 1, {}, ['https://web-of-trust.de/a#x']]) expect(isLoginLink(raw)).toBe(false)
  })
})
