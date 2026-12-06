// Login at a service (EXPERIMENTAL): the address a login link starts with. A service shows
// `https://web-of-trust.de/a#client_id=…&request_uri=…` as a QR code or as a link; the operating
// system hands that address to the app (AndroidManifest, AASA), and the app's own scanner reads it.
//
// Pure, no imports. Whether such a link is a request the app answers, the library says when the login
// page opens it (`openLogin`): it reads the link, fetches the service's log and its request and checks
// them. Here only the address decides which page takes the text, and the page gets the text as it is.

/** the wallet's address, without query and fragment: what the library's link reader is given */
export const LOGIN_APP_LINK = 'https://web-of-trust.de/a'

/** Whether a text read or received goes to the login page: the app's login address with a fragment.
 *  The address with a slash at its end reaches the app as well (AndroidManifest); the login page takes
 *  it too, and the library says that it is no login link. */
export function isLoginLink(raw: unknown): raw is string {
  if (typeof raw !== 'string') return false
  const rest = raw.startsWith(`${LOGIN_APP_LINK}/#`) ? raw.slice(LOGIN_APP_LINK.length + 2) : raw.startsWith(`${LOGIN_APP_LINK}#`) ? raw.slice(LOGIN_APP_LINK.length + 1) : ''
  return rest !== ''
}
