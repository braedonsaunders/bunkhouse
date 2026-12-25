import 'server-only'
import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto'

/**
 * The key pair a NetSuite connection signs in with, and the self-signed
 * certificate NetSuite is given to check it by.
 *
 * Node makes keys but not certificates, so the certificate is written out here
 * in DER. It is one fixed shape — version 3, P-256, ECDSA with SHA-256, the
 * same three extensions `openssl req -x509` adds — which is the shape in
 * Oracle's own ES256 instructions.
 */

const DAY_MS = 24 * 60 * 60 * 1000

/**
 * NetSuite allows two years and silently shortens anything longer, so the
 * certificate stays just inside it and the date stored here is the date NetSuite
 * goes by.
 */
const LIFETIME_DAYS = 729

export type NetsuiteKeyPair = {
  /** PKCS#8 PEM. Sealed before it is stored and never shown. */
  privateKeyPem: string
  certificatePem: string
  /** What NetSuite will call this certificate; see `netsuiteCertificateId`. */
  certificateId: string
  validFrom: number
  validUntil: number
}

const der = (tag: number, ...parts: Buffer[]): Buffer => {
  const body = Buffer.concat(parts)
  if (body.length < 0x80) return Buffer.concat([Buffer.from([tag, body.length]), body])
  const length = body.length < 0x100 ? [0x81, body.length] : [0x82, body.length >> 8, body.length & 0xff]
  return Buffer.concat([Buffer.from([tag, ...length]), body])
}
const sequence = (...parts: Buffer[]) => der(0x30, ...parts)
const octets = (value: Buffer) => der(0x04, value)
const oid = (hex: string) => der(0x06, Buffer.from(hex, 'hex'))

const ECDSA_WITH_SHA256 = sequence(oid('2a8648ce3d040302'))
const COMMON_NAME = oid('550403')
const SUBJECT_KEY_ID = oid('551d0e')
const AUTHORITY_KEY_ID = oid('551d23')
const BASIC_CONSTRAINTS = oid('551d13')
const TRUE = Buffer.from([0x01, 0x01, 0xff])

const pem = (label: string, body: Buffer): string =>
  `-----BEGIN ${label}-----\n${body.toString('base64').replace(/(.{64})(?!$)/g, '$1\n')}\n-----END ${label}-----\n`

/** `YYMMDDhhmmssZ`, the form X.509 requires for every date before 2050. */
const utcTime = (at: number) =>
  der(0x17, Buffer.from(`${new Date(at).toISOString().replace(/[-:T]/g, '').slice(2, 14)}Z`, 'ascii'))

/**
 * NetSuite's Certificate ID is the SHA-256 of the certificate itself, in
 * base64url. Oracle does not say so, but the certificate and ID printed in its
 * help (POST Request to Set Up a New Certificate) are exactly that. It is used
 * only to fill in the field and to recognise a certificate already uploaded —
 * NetSuite's own answer always wins, so nothing breaks if this ever changes.
 */
export function netsuiteCertificateId(certificatePem: string): string {
  const body = certificatePem.replace(/-----[^-]+-----|\s+/g, '')
  return createHash('sha256').update(Buffer.from(body, 'base64')).digest('base64url')
}

export function createNetsuiteKeyPair(commonName: string, now: number = Date.now()): NetsuiteKeyPair {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const publicKeyInfo = publicKey.export({ type: 'spki', format: 'der' })
  // An uncompressed P-256 point is the last 65 bytes of its SubjectPublicKeyInfo.
  const keyId = createHash('sha1').update(publicKeyInfo.subarray(-65)).digest()

  // A day back, because NetSuite reckons validity in whole days in its own time
  // zone and a certificate that starts "tomorrow" is refused today.
  const validFrom = Math.floor((now - DAY_MS) / 1000) * 1000
  const validUntil = validFrom + LIFETIME_DAYS * DAY_MS

  const serial = randomBytes(16)
  // Positive, and never led by a zero byte DER would call redundant.
  serial[0] = (serial[0]! & 0x7f) | 0x40
  const name = sequence(der(0x31, sequence(COMMON_NAME, der(0x0c, Buffer.from(commonName.slice(0, 64), 'utf8')))))

  const body = sequence(
    der(0xa0, der(0x02, Buffer.from([2]))),
    der(0x02, serial),
    ECDSA_WITH_SHA256,
    name,
    sequence(utcTime(validFrom), utcTime(validUntil)),
    name,
    publicKeyInfo,
    der(
      0xa3,
      sequence(
        sequence(SUBJECT_KEY_ID, octets(octets(keyId))),
        sequence(AUTHORITY_KEY_ID, octets(sequence(der(0x80, keyId)))),
        sequence(BASIC_CONSTRAINTS, TRUE, octets(sequence(TRUE))),
      ),
    ),
  )
  const signature = sign('sha256', body, privateKey)
  const certificatePem = pem('CERTIFICATE', sequence(body, ECDSA_WITH_SHA256, der(0x03, Buffer.from([0]), signature)))

  return {
    privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    certificatePem,
    certificateId: netsuiteCertificateId(certificatePem),
    validFrom,
    validUntil,
  }
}
