// AES-256-GCM sealing of JSON values under the DEK (architecture §3.1 "Speicher"): holder state and
// app-db records are stored only sealed. AAD binds a record to its database and key, so a sealed
// blob cannot be moved to another namespace or slot unnoticed.

export interface SealedBlob {
  readonly iv: Uint8Array<ArrayBuffer>
  readonly ct: Uint8Array<ArrayBuffer>
}

const enc = new TextEncoder()
const dec = new TextDecoder()

function copy(view: Uint8Array): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(view.byteLength)
  out.set(view)
  return out
}

/** One DEK as a non-extractable AES-GCM key, imported once per session. */
export interface Sealer {
  seal(aad: string, value: unknown): Promise<SealedBlob>
  /** throws when the blob does not open under this key and AAD */
  open<T>(aad: string, blob: SealedBlob): Promise<T>
  /** the JSON text as it is sealed: a store that keeps the plain text of what it wrote seals that text */
  sealText(aad: string, text: string): Promise<SealedBlob>
  /** the sealed JSON text, unparsed; throws as `open` */
  openText(aad: string, blob: SealedBlob): Promise<string>
  /** as sealText and openText, of bytes */
  sealBytes(aad: string, bytes: Uint8Array<ArrayBuffer>): Promise<SealedBlob>
  openBytes(aad: string, blob: SealedBlob): Promise<Uint8Array<ArrayBuffer>>
}

export async function createSealer(dek: Uint8Array, opts: { subtle?: SubtleCrypto; random?: (n: number) => Uint8Array } = {}): Promise<Sealer> {
  if (dek.length !== 32) throw new RangeError('DEK must be 32 bytes')
  const subtle = opts.subtle ?? globalThis.crypto.subtle
  const random = opts.random ?? ((n: number) => globalThis.crypto.getRandomValues(new Uint8Array(n)))
  const key = await subtle.importKey('raw', copy(dek), 'AES-GCM', false, ['encrypt', 'decrypt'])
  const sealBytes = async (aad: string, bytes: Uint8Array<ArrayBuffer>): Promise<SealedBlob> => {
    const iv = copy(random(12))
    const ct = await subtle.encrypt({ name: 'AES-GCM', iv, additionalData: enc.encode(aad) }, key, bytes)
    return { iv, ct: new Uint8Array(ct) }
  }
  const openBytes = async (aad: string, blob: SealedBlob): Promise<Uint8Array<ArrayBuffer>> =>
    new Uint8Array(await subtle.decrypt({ name: 'AES-GCM', iv: copy(blob.iv), additionalData: enc.encode(aad) }, key, copy(blob.ct)))
  const sealText = (aad: string, text: string): Promise<SealedBlob> => sealBytes(aad, enc.encode(text))
  const openText = async (aad: string, blob: SealedBlob): Promise<string> => dec.decode(await openBytes(aad, blob))
  return {
    seal: (aad, value) => sealText(aad, JSON.stringify(value)),
    async open<T>(aad: string, blob: SealedBlob): Promise<T> {
      return JSON.parse(await openText(aad, blob)) as T
    },
    sealText,
    openText,
    sealBytes,
    openBytes,
  }
}
