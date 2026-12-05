// @vitest-environment node
// Verified App Links (#489): the manifest's intent filter, the landing's assetlinks.json and the
// card-link test agree on host, path and package, so Android opens https://web-of-trust.de/c#… in the
// app. The fingerprint's equality with what Play reports is a manual check (the PR documents it).
// iOS: apple-app-site-association and the Associated Domains entitlement name the same app and paths.
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { isCardLink } from '../src/platform/web'
import { isLoginLink, LOGIN_APP_LINK } from '../src/lib/login-link'

const here = (...p: string[]) => resolve(__dirname, '..', ...p)
const manifest = readFileSync(here('android/app/src/main/AndroidManifest.xml'), 'utf8')
const gradle = readFileSync(here('android/app/build.gradle'), 'utf8')
const links = JSON.parse(readFileSync(here('../landing/public/.well-known/assetlinks.json'), 'utf8')) as {
  relation: string[]
  target: { namespace: string; package_name: string; sha256_cert_fingerprints: string[] }
}[]
const deploy = readFileSync(here('../../.github/workflows/deploy.yml'), 'utf8')
const aasa = JSON.parse(readFileSync(here('../landing/public/.well-known/apple-app-site-association'), 'utf8')) as {
  applinks: { details: { appIDs: string[]; components: { '/': string; comment?: string }[] }[] }
}
const entitlements = readFileSync(here('ios/App/App/App.entitlements'), 'utf8')
const pbxproj = readFileSync(here('ios/App/App.xcodeproj/project.pbxproj'), 'utf8')

describe('verified App Links (#489)', () => {
  it('the intent filter verifies https://web-of-trust.de/c and /c/', () => {
    const filter = manifest.slice(manifest.indexOf('android:autoVerify="true"'), manifest.indexOf('</intent-filter>', manifest.indexOf('android:autoVerify="true"')))
    expect(filter).toContain('android:scheme="https"')
    expect(filter).toContain('android:host="web-of-trust.de"')
    expect(filter).toContain('android:path="/c"')
    expect(filter).toContain('android:path="/c/"')
    expect(filter).toContain('android:path="/t"')
    expect(filter).toContain('android:path="/t/"')
    expect(isCardLink('https://web-of-trust.de/c#1:ABC')).toBe(true)
    expect(isCardLink('https://web-of-trust.de/c/#1:ABC')).toBe(true)
    // the trigger link of the connection ceremony (shared-connect 0.1), on our host and on the VTI link host
    expect(isCardLink('https://web-of-trust.de/t#_from=did:peer:2.x&_id=y')).toBe(true)
    expect(isCardLink('https://link.trustoverip.org/t#_from=did:peer:2.x&_id=y')).toBe(true)
  })

  it('no filter names a host we cannot verify: on Android 11 and lower one failing host leaves every link unverified', () => {
    for (const m of manifest.matchAll(/android:host="([^"]+)"/g)) expect(m[1]).toBe('web-of-trust.de')
    // trigger links on the VTI link host still open the connection when scanned (isCardLink above)
    // the landing serves the page a browser lands on for our own links
    expect(existsSync(here('../landing/public/t/index.html'))).toBe(true)
  })

  it('assetlinks.json names the app the manifest builds, with well-formed fingerprints', () => {
    const applicationId = /applicationId\s+"([^"]+)"/.exec(gradle)?.[1]
    expect(applicationId).toBe('org.reallife.weboftrust')
    expect(links).toHaveLength(1)
    const [entry] = links
    expect(entry!.relation).toEqual(['delegate_permission/common.handle_all_urls'])
    expect(entry!.target.namespace).toBe('android_app')
    expect(entry!.target.package_name).toBe(applicationId)
    expect(entry!.target.sha256_cert_fingerprints.length).toBeGreaterThan(0)
    for (const f of entry!.target.sha256_cert_fingerprints) expect(f).toMatch(/^([0-9A-F]{2}:){31}[0-9A-F]{2}$/)
  })

  it('the Pages deploy copies the landing with its dot-directories (.well-known)', () => {
    expect(deploy).toContain('cp -r apps/landing/dist/. combined/')
    expect(deploy).not.toContain('cp -r apps/landing/dist/* combined/')
  })

  it('apple-app-site-association names the iOS app with the card-link paths, and the app claims the domain', () => {
    const bundleId = /PRODUCT_BUNDLE_IDENTIFIER = ([^;]+);/.exec(pbxproj)?.[1]
    expect(bundleId).toBe('org.reallife.weboftrust')
    expect(aasa.applinks.details).toHaveLength(1)
    const [detail] = aasa.applinks.details
    // <team id>.<bundle id>: the team that signs the release (Tillmann's account, IOS_TEAM_ID)
    expect(detail!.appIDs).toEqual([`R8QCRG95T6.${bundleId}`])
    // exactly the paths isCardLink accepts and the Android filter names; /c/<anything> is no card link
    expect(detail!.components.map((c) => c['/'])).toEqual(['/c', '/c/', '/t', '/t/', '/a', '/a/'])
    expect(isCardLink('https://web-of-trust.de/c/other#1:ABC')).toBe(false)
    expect(entitlements).toContain('<string>applinks:web-of-trust.de</string>')
  })
})

describe('login links of services (experimental)', () => {
  it('the verified intent filter takes https://web-of-trust.de/a and /a/, and the landing has a page for them', () => {
    const filter = manifest.slice(manifest.indexOf('android:autoVerify="true"'), manifest.indexOf('</intent-filter>', manifest.indexOf('android:autoVerify="true"')))
    expect(filter).toContain('android:path="/a"')
    expect(filter).toContain('android:path="/a/"')
    expect(existsSync(here('../landing/public/a/index.html'))).toBe(true)
  })
  it('the landing’s button hands on a link the wallet takes: the login address without a slash at its end, the fragment as it came (#580)', () => {
    const page = readFileSync(here('../landing/public/a/index.html'), 'utf8')
    const script = /<script>([\s\S]*?)<\/script>/.exec(page)![1]!
    const fragment = '#client_id=decentralized_identifier%3Adid%3Awebvh%3AQmScid%3Adienst.example&request_uri=https%3A%2F%2Fdienst.example%2Flogin%2Frequest%2Fabc'
    // the server redirects /a to /a/: that is the address the page runs at
    for (const at of ['https://web-of-trust.de/a/', 'https://web-of-trust.de/a']) {
      const button = { href: '#' }
      new Function('document', 'location', script)({ getElementById: (id: string) => (id === 'open' ? button : null) }, { href: at + fragment, hash: fragment, origin: 'https://web-of-trust.de', pathname: new URL(at).pathname })
      expect(button.href).toBe(`${LOGIN_APP_LINK}${fragment}`)
      expect(isLoginLink(button.href)).toBe(true)
    }
  })

  it('a login link is a deep link of the app; a path that only starts with /a is not', () => {
    expect(isCardLink('https://web-of-trust.de/a#client_id=x&request_uri=y')).toBe(true)
    expect(isCardLink('https://web-of-trust.de/a/#client_id=x&request_uri=y')).toBe(true)
    expect(isCardLink('https://web-of-trust.de/a')).toBe(false)
    expect(isCardLink('https://web-of-trust.de/about#x')).toBe(false)
  })
})
