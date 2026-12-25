import 'server-only'
import { randomUUID } from 'node:crypto'
import { and, eq, inArray, sql } from 'drizzle-orm'
import { sealSecret, unsealSecret } from '@braedonsaunders/appkit-crypto'
import { schema as identity } from '@braedonsaunders/appkit-db'
import { secureFetch } from '@braedonsaunders/appkit-egress-proxy/secure-fetch'
import {
  createNetsuiteClient,
  inspectNetsuite,
  listNetsuiteCertificates,
  mintNetsuiteToken,
  netsuiteAbilities,
  netsuiteAccount,
  NetsuiteError,
  pingNetsuite,
  revokeNetsuiteCertificate,
  uploadNetsuiteCertificate,
  type Ability,
  type ActionCategory,
  type NetsuiteCertificateRecord,
  type NetsuiteClient,
  type NetsuiteReach,
  type NetsuiteTransport,
} from '@bunkhouse/runtime'
import {
  netsuiteCredentialKey,
  netsuiteSetupKey,
  tenantSettings,
  type McpIntegrationEntry,
  type NetsuiteCertificate,
  type NetsuiteCredential,
  type NetsuiteSetup,
} from '../db/schema'
import { db } from '../db/client'
import { listMcpIntegrations, lockConnectionCredential, recordMcpHealth, updateMcpIntegrations } from './mcp-integrations'
import { createNetsuiteKeyPair } from './netsuite-certificate'

/**
 * The built-in NetSuite connection: signs in as itself with a certificate, and
 * replaces that certificate long before it runs out.
 *
 * Nothing about it depends on being used. There is no refresh token to spend or
 * to let lapse; every access token is made from the private key when it is
 * wanted. The one thing with a date on it is the certificate, which NetSuite
 * limits to two years, and NetSuite lets a connection upload its own successor
 * (OAuth 2.0 Client Credentials Certificate Rotation Endpoint). So the only
 * thing a person has to do, they do once.
 */

const HOUR_MS = 60 * 60 * 1000
const DAY_MS = 24 * HOUR_MS

/** Replace the certificate this long before it runs out: two months of retries before anyone is told. */
export const RENEW_AHEAD_MS = 120 * DAY_MS

/** Tell people this long before it runs out, if it still has not been replaced. */
export const WARN_AHEAD_MS = 60 * DAY_MS

/** Wait this long after a failed renewal before trying again. */
const RENEW_RETRY_MS = 6 * HOUR_MS

/** How often to confirm the connection could renew itself if it had to. */
const READINESS_INTERVAL_MS = DAY_MS

/** Longer than any renewal takes, so a live one is never taken over. */
const RENEW_LEASE_MS = 10 * 60 * 1000

/** Access tokens last an hour; a day leaves nothing signed in with the old certificate. */
const RETIRE_AFTER_MS = DAY_MS

/** Stop using an access token this long before it ends, so a slow query cannot outlive it. */
const TOKEN_SLACK_MS = 5 * 60 * 1000

const REQUEST_TIMEOUT_MS = 120_000
const MAX_RESPONSE_BYTES = 32 * 1024 * 1024

const overHttps: NetsuiteTransport = async (request) => {
  const response = await secureFetch(request.url, {
    method: request.method,
    headers: request.headers,
    ...(request.body === undefined ? {} : { body: request.body }),
    ...(request.signal ? { signal: request.signal } : {}),
    timeoutMs: REQUEST_TIMEOUT_MS,
    maxResponseBytes: MAX_RESPONSE_BYTES,
    // These requests carry a credential, and NetSuite has no reason to redirect one.
    maxRedirects: 0,
  })
  return { status: response.status, headers: response.headers, text: await response.text() }
}

let transport: NetsuiteTransport = overHttps

/** Point every request at a stand-in for NetSuite. For tests only; there is no other way to set it. */
export function __useNetsuiteTransportForTests(stand: NetsuiteTransport | null): void {
  transport = stand ?? overHttps
  minted.clear()
  minting.clear()
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error))

const dateLabel = (at: number): string =>
  new Date(at).toLocaleDateString('en-US', { timeZone: 'UTC', year: 'numeric', month: 'long', day: 'numeric' })

// --- Stored state ---------------------------------------------------------------------

async function readSetting<T>(tenantId: string, key: string): Promise<T | null> {
  const [row] = await db()
    .db.select({ value: tenantSettings.value })
    .from(tenantSettings)
    .where(and(eq(tenantSettings.tenantId, tenantId), eq(tenantSettings.key, key)))
  return (row?.value as T | undefined) ?? null
}

async function writeSetting(tenantId: string, key: string, value: unknown): Promise<void> {
  await db()
    .db.insert(tenantSettings)
    .values({ tenantId, key, value })
    .onConflictDoUpdate({
      target: [tenantSettings.tenantId, tenantSettings.key],
      set: { value, updatedAt: new Date() },
    })
}

const readCredential = (tenantId: string, slug: string) =>
  db().withTenantContext(tenantId, () => readSetting<NetsuiteCredential>(tenantId, netsuiteCredentialKey(slug)))

/**
 * Change a credential under a lock every copy of the app respects. `change`
 * sees what is stored now, and returns null to leave it alone.
 */
async function changeCredential<T>(
  tenantId: string,
  slug: string,
  change: (credential: NetsuiteCredential | null) => Promise<{ next: NetsuiteCredential | null; result: T }>,
): Promise<T> {
  return db().withTenant(tenantId, async () => {
    await lockConnectionCredential(tenantId, slug)
    const { next, result } = await change(await readSetting<NetsuiteCredential>(tenantId, netsuiteCredentialKey(slug)))
    if (next) await writeSetting(tenantId, netsuiteCredentialKey(slug), next)
    return result
  })
}

/**
 * Delete a connection's credential and any unfinished setup. Call inside
 * `withTenant`, and before touching the list of connections: everything takes
 * this lock first and that one second, so no two of them can wait on each other.
 */
export async function forgetNetsuiteCredential(tenantId: string, slug: string): Promise<void> {
  await lockConnectionCredential(tenantId, slug)
  await db()
    .db.delete(tenantSettings)
    .where(
      and(
        eq(tenantSettings.tenantId, tenantId),
        inArray(tenantSettings.key, [netsuiteCredentialKey(slug), netsuiteSetupKey(slug)]),
      ),
    )
}

export const NETSUITE_AUDIT_ENTITY = 'netsuite_connection'

/** Record a change to a connection. Call inside `withTenant`; carries no secret. */
async function audit(args: {
  tenantId: string
  slug: string
  action: string
  summary: string
  actorUserId?: string
  before?: Record<string, unknown>
  after?: Record<string, unknown>
}): Promise<void> {
  await db()
    .db.insert(identity.auditLog)
    .values({
      tenantId: args.tenantId,
      ...(args.actorUserId ? { actorUserId: args.actorUserId } : {}),
      entityType: NETSUITE_AUDIT_ENTITY,
      entityId: args.slug,
      action: args.action,
      summary: args.summary,
      before: args.before ?? null,
      after: args.after ?? null,
    })
}

// --- Signing in -------------------------------------------------------------------------

function privateKeyOf(certificate: Pick<NetsuiteCertificate, 'sealedPrivateKey'>): string {
  const key = unsealSecret(certificate.sealedPrivateKey)
  if (key === null) {
    throw new Error('its private key can no longer be unsealed (APPKIT_SECRET changed?) — set NetSuite up again under Resources → Systems.')
  }
  return key
}

function accountOf(accountId: string) {
  const account = netsuiteAccount(accountId)
  if (!account) throw new Error(`“${accountId}” is not a NetSuite account ID.`)
  return account
}

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

/** Sign in, riding out the kinds of failure that pass by themselves. */
async function signIn(
  credential: Pick<NetsuiteCredential, 'accountId' | 'clientId'>,
  certificate: Pick<NetsuiteCertificate, 'certificateId' | 'sealedPrivateKey'>,
): Promise<{ authorization: string; expiresAt: number }> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      const token = await mintNetsuiteToken(
        {
          account: accountOf(credential.accountId),
          clientId: credential.clientId,
          certificateId: certificate.certificateId,
          privateKey: privateKeyOf(certificate),
        },
        transport,
      )
      return { authorization: `Bearer ${token.accessToken}`, expiresAt: token.expiresAt }
    } catch (error) {
      const passing =
        error instanceof NetsuiteError && (error.kind === 'busy' || error.kind === 'unreachable' || error.kind === 'upstream')
      if (!passing || attempt >= 2) throw error
      await pause(500 * 2 ** attempt)
    }
  }
}

/** A client for one certificate that is not (or not yet) the connection's own. */
function clientFor(
  credential: Pick<NetsuiteCredential, 'accountId' | 'clientId'>,
  certificate: Pick<NetsuiteCertificate, 'certificateId' | 'sealedPrivateKey'>,
): NetsuiteClient {
  let held: string | null = null
  return createNetsuiteClient({
    account: accountOf(credential.accountId),
    transport: (request) => transport(request),
    authorization: async (rejected) => {
      if (held === null || held === rejected) held = (await signIn(credential, certificate)).authorization
      return held
    },
  })
}

/**
 * Access tokens, in memory only.
 *
 * A token made from a certificate costs one request and takes nothing away from
 * any other token, so each copy of the app keeps its own and there is nothing
 * for them to coordinate. That is the difference from a rotating refresh token,
 * where a second copy asking at the same moment destroys the first one's.
 *
 * Keyed by the certificate as well as the connection: once a certificate is
 * replaced, tokens made from the old one stop being found.
 */
const minted = new Map<string, { authorization: string; expiresAt: number }>()
const minting = new Map<string, Promise<string>>()

async function currentAuthorization(tenantId: string, slug: string, rejected?: string): Promise<string> {
  // Read every time rather than trusted from whoever is asking: another copy of
  // the app may have replaced the certificate since they looked.
  const credential = await readCredential(tenantId, slug)
  if (!credential) throw new Error('this NetSuite connection has no certificate — set it up again under Resources → Systems.')
  const connection = `${tenantId}:${slug}:`
  const key = `${connection}${credential.accountId}:${credential.clientId}:${credential.current.certificateId}`

  const held = minted.get(key)
  if (held && held.authorization !== rejected && held.expiresAt - Date.now() > TOKEN_SLACK_MS) return held.authorization

  const underway = minting.get(key)
  if (underway) return underway
  const work = signIn(credential, credential.current).then((token) => {
    for (const other of minted.keys()) if (other.startsWith(connection)) minted.delete(other)
    minted.set(key, token)
    return token.authorization
  })
  minting.set(key, work)
  try {
    return await work
  } finally {
    minting.delete(key)
  }
}

function connectionClient(tenantId: string, entry: McpIntegrationEntry): NetsuiteClient {
  if (!entry.netsuite) throw new Error('this is not a built-in NetSuite connection.')
  return createNetsuiteClient({
    account: accountOf(entry.netsuite.accountId),
    transport: (request) => transport(request),
    authorization: (rejected) => currentAuthorization(tenantId, entry.slug, rejected),
  })
}

/** The toolbox an agent is given. Signs in first, so a connection that cannot is left out and reported. */
export async function connectNetsuiteAbilities(
  tenantId: string,
  entry: McpIntegrationEntry,
): Promise<{ abilities: Ability[]; authorization: string }> {
  const authorization = await currentAuthorization(tenantId, entry.slug)
  return {
    abilities: netsuiteAbilities({
      slug: entry.slug,
      category: entry.category as ActionCategory,
      client: connectionClient(tenantId, entry),
    }),
    authorization,
  }
}

// --- Setting up -----------------------------------------------------------------------------

export type NetsuiteSetupView = { certificatePem: string; certificateId: string; validUntil: number }

/**
 * The certificate to upload for a connection being set up. The same one comes
 * back until the setup is finished, however often the screen is opened;
 * `fresh` throws it away and makes another.
 */
export async function prepareNetsuiteSetup(tenantId: string, slug: string, fresh = false): Promise<NetsuiteSetupView> {
  return db().withTenant(tenantId, async () => {
    await lockConnectionCredential(tenantId, slug)
    const existing = fresh ? null : await readSetting<NetsuiteSetup>(tenantId, netsuiteSetupKey(slug))
    // One left unfinished for a month is replaced rather than put to use with
    // part of its two years already gone.
    const usable = existing && Date.now() - existing.createdAt < 30 * DAY_MS ? existing : null
    const setup = usable ?? { ...issueCertificate(), createdAt: Date.now() }
    if (!usable) await writeSetting(tenantId, netsuiteSetupKey(slug), setup)
    return { certificatePem: setup.certificatePem, certificateId: setup.certificateId, validUntil: setup.validUntil }
  })
}

function issueCertificate(): NetsuiteCertificate {
  const pair = createNetsuiteKeyPair('Bunkhouse NetSuite connection')
  return {
    certificateId: pair.certificateId,
    sealedPrivateKey: sealSecret(pair.privateKeyPem),
    certificatePem: pair.certificatePem,
    validUntil: pair.validUntil,
  }
}

export type NetsuiteConnected = { toolCount: number; reach: NetsuiteReach; renews: boolean; problem?: string }

/**
 * Prove a connection from end to end, then save it.
 *
 * Nothing is stored until NetSuite has accepted the certificate, answered a
 * query and answered for its records. It is also asked for its certificate
 * list, which is what says whether the connection will be able to renew itself;
 * that one is allowed to fail, because the connection works without it — but
 * the operator is told, while they still have NetSuite open.
 */
export async function connectNetsuite(args: {
  tenantId: string
  actorUserId: string
  slug: string
  label: string
  category: string
  accountId: string
  clientId: string
  certificateId: string
}): Promise<NetsuiteConnected> {
  const { tenantId, slug } = args
  const app = db()
  const account = netsuiteAccount(args.accountId)
  if (!account) {
    throw new Error('That is not a NetSuite account ID. It is on Setup → Company → Company Information, and looks like 1234567 or 1234567_SB1.')
  }
  const [issued, previous] = await app.withTenantContext(tenantId, async () => [
    await readSetting<NetsuiteSetup>(tenantId, netsuiteSetupKey(slug)),
    await readSetting<NetsuiteCredential>(tenantId, netsuiteCredentialKey(slug)),
  ] as const)
  if (!issued) throw new Error('There is no certificate for this connection yet. Close this window and start again.')

  const clientId = args.clientId.trim()
  const certificate: NetsuiteCertificate = {
    certificateId: args.certificateId.trim() || issued.certificateId,
    sealedPrivateKey: issued.sealedPrivateKey,
    certificatePem: issued.certificatePem,
    validUntil: issued.validUntil,
  }
  const target = { accountId: account.accountId, clientId }
  const client = clientFor(target, certificate)

  let reach: NetsuiteReach
  try {
    reach = await inspectNetsuite(client)
  } catch (error) {
    if (error instanceof NetsuiteError && error.kind === 'sign_in' && certificate.certificateId !== issued.certificateId) {
      throw new Error(
        `${error.message} The Certificate ID entered is also not the one expected for the certificate on this screen (${issued.certificateId}), so a different file may have been uploaded.`,
      )
    }
    throw error
  }
  const readiness = await checkReadiness(client, target, certificate)

  const credential: NetsuiteCredential = {
    ...target,
    current: { ...certificate, validUntil: readiness.validUntil },
    ...(readiness.signsInAs ? { signsInAs: readiness.signsInAs } : {}),
    renewal: { ...readiness.renewal, ...(previous?.renewal.renewedAt ? { renewedAt: previous.renewal.renewedAt } : {}) },
  }
  const toolCount = netsuiteAbilities({ slug, category: args.category as ActionCategory, client }).length

  await app.withTenant(tenantId, async () => {
    await lockConnectionCredential(tenantId, slug)
    const replaced = (await listMcpIntegrations(tenantId)).find((entry) => entry.slug === slug)
    await writeSetting(tenantId, netsuiteCredentialKey(slug), credential)
    await updateMcpIntegrations(tenantId, (entries) => [
      ...entries.filter((entry) => entry.slug !== slug),
      {
        slug,
        label: args.label,
        url: `${account.apiOrigin}/services/rest`,
        netsuite: { accountId: account.accountId, clientId },
        category: args.category,
        // Replacing a connection keeps who it was given to; a first one starts
        // in every agent's toolbox, as any other system does.
        assignment: entries.find((entry) => entry.slug === slug)?.assignment ?? { everyone: true },
      },
    ])
    await app.db
      .delete(tenantSettings)
      .where(and(eq(tenantSettings.tenantId, tenantId), eq(tenantSettings.key, netsuiteSetupKey(slug))))
    const warning = certificateWarning(credential)
    await recordMcpHealth(tenantId, slug, { status: 'ok', checkedAt: Date.now(), toolCount, ...(warning ? { warning } : {}) })
    await audit({
      tenantId,
      slug,
      actorUserId: args.actorUserId,
      action: previous ? 'reconnected' : 'connected',
      summary: `Connected to NetSuite account ${account.accountId}${credential.signsInAs ? ` as ${credential.signsInAs.entityName}, role ${credential.signsInAs.roleName}` : ''}`,
      ...(replaced
        ? { before: { url: replaced.url, category: replaced.category, signIn: replaced.netsuite ? 'certificate' : replaced.oauth ? 'person' : 'other', ...(previous ? { certificateId: previous.current.certificateId } : {}) } }
        : {}),
      after: { accountId: account.accountId, clientId, certificateId: certificate.certificateId, category: args.category },
    })
  })
  return {
    toolCount,
    reach,
    renews: credential.renewal.status === 'ready',
    ...(credential.renewal.problem ? { problem: credential.renewal.problem } : {}),
  }
}

/** Rename a connection or change what its tools are governed as. The certificate is untouched. */
export async function updateNetsuiteConnection(args: {
  tenantId: string
  actorUserId: string
  slug: string
  label: string
  category: string
}): Promise<void> {
  await db().withTenant(args.tenantId, async () => {
    const before = (await listMcpIntegrations(args.tenantId)).find((entry) => entry.slug === args.slug)
    if (!before?.netsuite) throw new Error('That NetSuite connection no longer exists.')
    if (before.label === args.label && before.category === args.category) return
    await updateMcpIntegrations(args.tenantId, (entries) =>
      entries.map((entry) => (entry.slug === args.slug ? { ...entry, label: args.label, category: args.category } : entry)),
    )
    await audit({
      tenantId: args.tenantId,
      slug: args.slug,
      actorUserId: args.actorUserId,
      action: 'changed',
      summary: `${args.label} settings changed`,
      before: { label: before.label, category: before.category },
      after: { label: args.label, category: args.category },
    })
  })
}

/** Record that a connection was removed. Call inside `withTenant`, alongside `forgetNetsuiteCredential`. */
export async function auditNetsuiteRemoval(tenantId: string, entry: McpIntegrationEntry, actorUserId: string): Promise<void> {
  await audit({
    tenantId,
    slug: entry.slug,
    actorUserId,
    action: 'disconnected',
    summary: `${entry.label} disconnected`,
    before: { accountId: entry.netsuite?.accountId, clientId: entry.netsuite?.clientId, category: entry.category },
  })
}

// --- Renewing ---------------------------------------------------------------------------------

const RENEWAL_PERMISSION =
  'The NetSuite role this connection signs in with cannot replace its own certificate. In NetSuite, edit that role and add Permissions → Setup → Manage Own OAuth 2.0 Client Credentials Certificates.'

/** Whether a failure says nothing about the connection, only about this moment. */
const isPassing = (error: unknown): boolean =>
  !(error instanceof NetsuiteError) || error.kind === 'busy' || error.kind === 'unreachable' || error.kind === 'upstream'

/** The end of the day NetSuite reports, or null when it does not read as a date. */
function endOfDay(date: string): number | null {
  if (!/^\d{4}-\d{2}-\d{2}/.test(date)) return null
  const at = Date.parse(`${date.slice(0, 10)}T00:00:00Z`)
  return Number.isFinite(at) ? at + DAY_MS : null
}

type Readiness = Pick<NetsuiteCredential, 'renewal' | 'signsInAs'> & { validUntil: number; listed?: NetsuiteCertificateRecord[] }

/**
 * Ask NetSuite for the certificates it holds. The answer settles three things:
 * that the role is allowed to ask, which user and role a new certificate has to
 * name, and the date NetSuite itself has for this one.
 */
async function checkReadiness(
  client: NetsuiteClient,
  credential: Pick<NetsuiteCredential, 'clientId'>,
  certificate: Pick<NetsuiteCertificate, 'certificateId' | 'validUntil'>,
): Promise<Readiness> {
  const checkedAt = Date.now()
  try {
    const listed = await listNetsuiteCertificates(client, credential.clientId)
    const own = listed.find((record) => record.certificateId === certificate.certificateId)
    if (!own || !own.entityId || !own.roleId) {
      return {
        validUntil: certificate.validUntil,
        listed,
        renewal: { status: 'failed', checkedAt, problem: 'NetSuite did not list this connection’s own certificate, so it does not say which user and role a new one is for.' },
      }
    }
    const reported = endOfDay(own.validUntil)
    return {
      // NetSuite's date is the one that counts, and it may be earlier.
      validUntil: reported === null ? certificate.validUntil : Math.min(reported, certificate.validUntil),
      listed,
      signsInAs: { entityId: own.entityId, entityName: own.entityName, roleId: own.roleId, roleName: own.roleName },
      renewal: { status: 'ready', checkedAt },
    }
  } catch (error) {
    return {
      validUntil: certificate.validUntil,
      // Dated as never checked when the moment was to blame, so the next pass
      // asks again rather than a day later.
      renewal: isPassing(error)
        ? { status: 'failed', checkedAt: 0, problem: `NetSuite’s certificate service did not answer: ${messageOf(error)}` }
        : { status: 'unavailable', checkedAt, problem: `${RENEWAL_PERMISSION} (NetSuite said: ${messageOf(error)})` },
    }
  }
}

export type NetsuiteRenewal =
  | { outcome: 'renewed'; validUntil: number }
  /** Nothing to do, or another copy of the app is doing it. */
  | { outcome: 'not_due' | 'underway' | 'gone' }
  | { outcome: 'failed'; problem: string }

/**
 * Replace a connection's certificate with a new one.
 *
 * Order is what makes this safe to interrupt at any point, and safe with any
 * number of copies of the app running:
 *
 *  1. Claim it. The new key is made and stored before NetSuite hears of it, so
 *     there is never a certificate at NetSuite whose key was lost. The claim is
 *     a lease in the database; everyone else sees it and leaves.
 *  2. Upload it, signed in with the certificate still in use. An attempt that
 *     died after this step is recognised by its Certificate ID and not repeated.
 *  3. Prove it: sign in with the new one and ask a question.
 *  4. Only then switch, in one write. The old certificate keeps working
 *     throughout and for a day afterwards, so nothing in progress is cut off.
 *
 * Every failure leaves the connection on the certificate it already had.
 */
export async function renewNetsuiteCertificate(
  tenantId: string,
  slug: string,
  options: { force?: boolean; actorUserId?: string } = {},
): Promise<NetsuiteRenewal> {
  const claim = randomUUID()
  const claimed = await changeCredential<NetsuiteCredential | 'not_due' | 'underway' | 'gone'>(tenantId, slug, async (stored) => {
    if (!stored) return { next: null, result: 'gone' }
    if (stored.pending && stored.pending.leaseUntil > Date.now()) return { next: null, result: 'underway' }
    if (!options.force) {
      // One already begun is finished whether or not it is due yet: NetSuite
      // may be holding the certificate.
      if (!stored.pending && stored.current.validUntil - Date.now() > RENEW_AHEAD_MS) return { next: null, result: 'not_due' }
      if (Date.now() - (stored.renewal.attemptedAt ?? 0) < RENEW_RETRY_MS) return { next: null, result: 'not_due' }
    }
    const next: NetsuiteCredential = {
      ...stored,
      pending: { ...(stored.pending ?? issueCertificate()), claim, leaseUntil: Date.now() + RENEW_LEASE_MS },
      renewal: { ...stored.renewal, attemptedAt: Date.now() },
    }
    return { next, result: next }
  })
  if (typeof claimed === 'string') return { outcome: claimed }

  const pending = claimed.pending!
  const outgoing = clientFor(claimed, claimed.current)
  let uploaded: string | null = null
  try {
    const readiness = await checkReadiness(outgoing, claimed, claimed.current)
    const signsInAs = readiness.signsInAs ?? claimed.signsInAs
    if (readiness.renewal.status === 'unavailable' || !signsInAs) throw new NotRenewable(readiness.renewal.problem ?? RENEWAL_PERMISSION, readiness.renewal.status)

    const already = readiness.listed?.some((record) => record.certificateId === pending.certificateId && !record.revoked)
    uploaded = already
      ? pending.certificateId
      : await uploadNetsuiteCertificate(outgoing, {
          clientId: claimed.clientId,
          certificatePem: pending.certificatePem,
          entityId: signsInAs.entityId,
          roleId: signsInAs.roleId,
        })
    const incoming: NetsuiteCertificate = {
      certificateId: uploaded,
      sealedPrivateKey: pending.sealedPrivateKey,
      certificatePem: pending.certificatePem,
      validUntil: pending.validUntil,
    }
    await proveCertificate(claimed, incoming)

    return await changeCredential<NetsuiteRenewal>(tenantId, slug, async (stored) => {
      // Disconnected or set up afresh while this ran: theirs stands.
      if (!stored || stored.pending?.claim !== claim) return { next: null, result: { outcome: 'gone' } }
      const rest = { ...stored }
      delete rest.pending
      await audit({
        tenantId,
        slug,
        ...(options.actorUserId ? { actorUserId: options.actorUserId } : {}),
        action: 'certificate_renewed',
        summary: `Certificate renewed; the new one is good until ${dateLabel(incoming.validUntil)}`,
        before: { certificateId: stored.current.certificateId, validUntil: new Date(stored.current.validUntil).toISOString() },
        after: { certificateId: incoming.certificateId, validUntil: new Date(incoming.validUntil).toISOString() },
      })
      return {
        next: {
          ...rest,
          current: incoming,
          signsInAs,
          retiring: { certificateId: stored.current.certificateId, after: Date.now() + RETIRE_AFTER_MS },
          renewal: { status: 'ready', checkedAt: Date.now(), attemptedAt: stored.renewal.attemptedAt, renewedAt: Date.now() },
        },
        result: { outcome: 'renewed', validUntil: incoming.validUntil },
      }
    })
  } catch (error) {
    const problem = messageOf(error)
    // Something that will pass keeps the new key, because NetSuite may already
    // have taken it. A plain refusal starts clean next time.
    const keep = !(error instanceof NotRenewable) && isPassing(error)
    if (!keep && uploaded) {
      await revokeNetsuiteCertificate(outgoing, { clientId: claimed.clientId, certificateId: uploaded }).catch(() => undefined)
    }
    await changeCredential<void>(tenantId, slug, async (stored) => {
      if (!stored || stored.pending?.claim !== claim) return { next: null, result: undefined }
      const { pending: attempted, ...rest } = stored
      const status = error instanceof NotRenewable && error.status === 'unavailable' ? ('unavailable' as const) : ('failed' as const)
      // Said once per reason. A retry every six hours would otherwise fill the
      // trail with the same sentence.
      if (stored.renewal.problem !== problem) {
        await audit({
          tenantId,
          slug,
          ...(options.actorUserId ? { actorUserId: options.actorUserId } : {}),
          action: 'renewal_failed',
          summary: `The certificate could not be renewed: ${problem}`,
          after: { certificateId: stored.current.certificateId, validUntil: new Date(stored.current.validUntil).toISOString() },
        })
      }
      return {
        next: {
          ...rest,
          ...(keep ? { pending: { ...attempted, leaseUntil: 0 } } : {}),
          renewal: { ...stored.renewal, status, checkedAt: Date.now(), problem },
        },
        result: undefined,
      }
    })
    return { outcome: 'failed', problem }
  }
}

/** The connection has no way to renew, as opposed to a renewal that went wrong. */
class NotRenewable extends Error {
  constructor(message: string, readonly status: NetsuiteCredential['renewal']['status']) {
    super(message)
  }
}

/** Sign in with a certificate NetSuite was handed moments ago, allowing it a few seconds to notice. */
async function proveCertificate(credential: NetsuiteCredential, certificate: NetsuiteCertificate): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await pingNetsuite(clientFor(credential, certificate))
      return
    } catch (error) {
      if (attempt >= 3) throw error
      await pause(proofDelayMs * 2 ** attempt)
    }
  }
}

let proofDelayMs = 2_000

/** Tests do not wait for a stand-in to notice anything. */
export function __setProofDelayForTests(ms: number): void {
  proofDelayMs = ms
}

/**
 * What a connection needs between uses: a check that it could renew, the
 * renewal itself when it is due, and withdrawal of the certificate it replaced.
 * Returns whether the certificate was renewed. A failure here is not a failed
 * connection — it works until its certificate ends — so it is recorded on the
 * credential, and becomes a warning when there is a date to worry about.
 */
export async function maintainNetsuiteConnection(tenantId: string, entry: McpIntegrationEntry): Promise<boolean> {
  const renewal = await renewNetsuiteCertificate(tenantId, entry.slug)
  if (renewal.outcome === 'renewed') return true

  const credential = await readCredential(tenantId, entry.slug)
  if (!credential) return false

  if (credential.retiring && credential.retiring.after < Date.now()) {
    const { certificateId } = credential.retiring
    const settled = await revokeNetsuiteCertificate(connectionClient(tenantId, entry), { clientId: credential.clientId, certificateId }).then(
      () => true,
      // Refused outright means there is nothing left to withdraw.
      (error: unknown) => !isPassing(error),
    )
    await changeCredential<void>(tenantId, entry.slug, async (stored) => {
      if (stored?.retiring?.certificateId !== certificateId) return { next: null, result: undefined }
      const { retiring, ...rest } = stored
      return { next: settled ? rest : { ...rest, retiring: { ...retiring, after: Date.now() + DAY_MS } }, result: undefined }
    })
  }

  if (Date.now() - credential.renewal.checkedAt >= READINESS_INTERVAL_MS) {
    const readiness = await checkReadiness(connectionClient(tenantId, entry), credential, credential.current)
    // No answer is not news: keep what was last known and ask on the next pass.
    if (readiness.renewal.checkedAt === 0) return false
    await changeCredential<void>(tenantId, entry.slug, async (stored) => {
      if (!stored || stored.current.certificateId !== credential.current.certificateId) return { next: null, result: undefined }
      const kept = { ...stored.renewal }
      delete kept.problem
      return {
        next: {
          ...stored,
          current: { ...stored.current, validUntil: readiness.validUntil },
          ...(readiness.signsInAs ? { signsInAs: readiness.signsInAs } : {}),
          renewal: { ...kept, ...readiness.renewal },
        },
        result: undefined,
      }
    })
  }
  return false
}

// --- Health --------------------------------------------------------------------------------------

/** What to tell people about a certificate that is running out, or nothing. */
export function certificateWarning(credential: NetsuiteCredential, now: number = Date.now()): string | undefined {
  const left = credential.current.validUntil - now
  if (left > WARN_AHEAD_MS) return undefined
  const problem = credential.renewal.problem ? ` ${credential.renewal.problem}` : ''
  const remedy = ' If it cannot be renewed by then, set the connection up again with a new certificate.'
  if (left <= 0) return `The NetSuite certificate ran out on ${dateLabel(credential.current.validUntil)}. Set the connection up again with a new certificate.${problem}`
  const days = Math.max(1, Math.floor(left / DAY_MS))
  return `The NetSuite certificate runs out on ${dateLabel(credential.current.validUntil)}, in ${days} day${days === 1 ? '' : 's'}, and has not been renewed.${problem}${remedy}`
}

/** Ask NetSuite a question the way an agent would, and say what the answer means. */
export async function probeNetsuite(
  tenantId: string,
  entry: McpIntegrationEntry,
): Promise<{ tools: { name: string; description: string }[]; warning?: string }> {
  const client = connectionClient(tenantId, entry)
  const credential = await readCredential(tenantId, entry.slug)
  const warning = credential ? certificateWarning(credential) : undefined
  try {
    await pingNetsuite(client)
  } catch (error) {
    // An expired certificate is refused with the same words as a wrong one.
    if (credential && credential.current.validUntil <= Date.now() && warning) throw new Error(warning)
    throw error
  }
  const prefix = `${entry.slug}_`
  const tools = netsuiteAbilities({ slug: entry.slug, category: entry.category as ActionCategory, client })
    .map((ability) => ({ name: ability.name.slice(prefix.length), description: ability.tool.description ?? '' }))
    .sort((a, b) => a.name.localeCompare(b.name))
  return { tools, ...(warning ? { warning } : {}) }
}

/** What the connection's screen shows. Never includes a key. */
export type NetsuiteConnectionView = {
  accountId: string
  clientId: string
  certificateId: string
  validUntil: number
  signsInAs?: { user: string; role: string }
  renewal: { status: NetsuiteCredential['renewal']['status']; renewedAt?: number; dueAt: number; problem?: string }
  audit: { id: string; action: string; summary: string; at: number }[]
}

export async function readNetsuiteConnectionViews(
  tenantId: string,
  slugs: string[],
): Promise<Map<string, NetsuiteConnectionView>> {
  if (slugs.length === 0) return new Map()
  const app = db()
  const [rows, events] = await app.withTenantContext(tenantId, async () => [
    await app.db
      .select({ key: tenantSettings.key, value: tenantSettings.value })
      .from(tenantSettings)
      .where(and(eq(tenantSettings.tenantId, tenantId), inArray(tenantSettings.key, slugs.map(netsuiteCredentialKey)))),
    await app.db
      .select()
      .from(identity.auditLog)
      .where(
        and(
          eq(identity.auditLog.tenantId, tenantId),
          eq(identity.auditLog.entityType, NETSUITE_AUDIT_ENTITY),
          inArray(identity.auditLog.entityId, slugs),
        ),
      )
      .orderBy(sql`${identity.auditLog.createdAt} desc`)
      .limit(200),
  ] as const)
  return new Map(
    slugs.flatMap((slug) => {
      const credential = rows.find((row) => row.key === netsuiteCredentialKey(slug))?.value as NetsuiteCredential | undefined
      if (!credential) return []
      return [[slug, {
        accountId: credential.accountId,
        clientId: credential.clientId,
        certificateId: credential.current.certificateId,
        validUntil: credential.current.validUntil,
        ...(credential.signsInAs ? { signsInAs: { user: credential.signsInAs.entityName, role: credential.signsInAs.roleName } } : {}),
        renewal: {
          status: credential.renewal.status,
          dueAt: credential.current.validUntil - RENEW_AHEAD_MS,
          ...(credential.renewal.renewedAt ? { renewedAt: credential.renewal.renewedAt } : {}),
          ...(credential.renewal.problem ? { problem: credential.renewal.problem } : {}),
        },
        audit: events
          .filter((event) => event.entityId === slug)
          .map((event) => ({ id: event.id, action: event.action, summary: event.summary ?? event.action, at: event.createdAt.getTime() })),
      }] as const]
    }),
  )
}
