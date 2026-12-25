import { tool } from 'ai'
import { z } from 'zod'
import type { Ability } from './abilities'
import type { ActionCategory } from './types'

/**
 * NetSuite over its own REST Web Services, signed in with a certificate.
 *
 * The other way in is NetSuite's hosted AI Connector (see netsuite-shim.ts),
 * and it cannot be kept connected: Oracle refuses the client-credentials flow
 * for that scope and caps the sign-in it does accept at 720 hours, so a person
 * has to log in again at least every thirty days. REST Web Services accepts a
 * certificate, which needs no person and has no refresh token to lapse.
 *
 * The tools here carry the AI Connector's names and parameters, so an agent —
 * and every procedure, note and past run that mentions one — sees the same
 * toolbox whichever way the company is connected. What REST does not offer is
 * the report runner (`ns_runReport`, `ns_listAllReports`); those are absent
 * rather than faked.
 *
 * Nothing here stores or caches a credential. The caller supplies a function
 * that answers with a current Authorization value, and a transport.
 */

// --- Where an account lives ----------------------------------------------------

export type NetsuiteAccount = {
  /** As NetSuite writes it: `1234567`, `1234567_SB1`. */
  accountId: string
  /** REST Web Services and the token endpoint. */
  apiOrigin: string
  /** Where NetSuite serves certificate management. */
  certificateOrigin: string
}

/**
 * Read an account ID however it was copied: from Company Information
 * (`1234567_SB1`), from an address bar, or in its hostname spelling
 * (`1234567-sb1`). Null when it is none of those — the result becomes a
 * hostname a credential is sent to, so nothing is guessed.
 */
export function netsuiteAccount(raw: string): NetsuiteAccount | null {
  const trimmed = raw.trim()
  const fromHost = /^(?:https:\/\/)?([a-z0-9]+(?:-[a-z0-9]+)?)\.(?:[a-z]+\.)*netsuite\.com(?:[/?#].*)?$/i.exec(trimmed)?.[1]
  const id = fromHost ?? trimmed
  if (!/^[a-z0-9]{3,32}(?:[_-][a-z0-9]{1,16})?$/i.test(id)) return null
  // `system.netsuite.com` and friends name NetSuite, not a company.
  if (!/\d/.test(id)) return null
  const host = id.toLowerCase().replace('_', '-')
  return {
    accountId: id.toUpperCase().replace('-', '_'),
    apiOrigin: `https://${host}.suitetalk.api.netsuite.com`,
    certificateOrigin: `https://${host}.restlets.api.netsuite.com`,
  }
}

// --- Transport and failures ----------------------------------------------------

export type NetsuiteRequest = {
  url: string
  method: 'GET' | 'POST' | 'PATCH'
  headers: Record<string, string>
  body?: string
  signal?: AbortSignal
}

export type NetsuiteResponse = {
  status: number
  /** Case-insensitive, as `Headers` is. */
  headers: { get(name: string): string | null }
  text: string
}

export type NetsuiteTransport = (request: NetsuiteRequest) => Promise<NetsuiteResponse>

/**
 * What kind of thing went wrong, because each has a different person or a
 * different screen behind it:
 *
 *  - `sign_in`     NetSuite does not accept the certificate, client or role
 *  - `permission`  signed in, but the role may not do this
 *  - `request`     the request itself was wrong; the caller can correct it
 *  - `busy`        too many requests at once
 *  - `unreachable` no answer at all
 *  - `upstream`    NetSuite answered with a fault of its own
 */
export type NetsuiteErrorKind = 'sign_in' | 'permission' | 'request' | 'busy' | 'unreachable' | 'upstream'

export class NetsuiteError extends Error {
  constructor(
    readonly kind: NetsuiteErrorKind,
    message: string,
    /** NetSuite's own machine-readable code, when it gave one. */
    readonly code?: string,
  ) {
    super(message)
    this.name = 'NetsuiteError'
  }
}

function parseJson(text: string): unknown {
  if (!text.trim()) return null
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const reasonOf = (error: unknown): string => {
  if (!(error instanceof Error)) return String(error)
  const cause = error.cause instanceof Error ? error.cause.message : ''
  return [error.message, cause].filter(Boolean).join(': ') || error.name
}

/** NetSuite's own words and code from a REST error body. */
function restDetail(response: NetsuiteResponse): { detail: string; code?: string } {
  const body = parseJson(response.text)
  if (isRecord(body)) {
    const details = Array.isArray(body['o:errorDetails']) ? body['o:errorDetails'].filter(isRecord) : []
    const lines = details.flatMap((entry) => {
      if (typeof entry.detail !== 'string') return []
      return [typeof entry['o:errorPath'] === 'string' ? `${entry.detail} (at ${entry['o:errorPath']})` : entry.detail]
    })
    const code = details.map((entry) => entry['o:errorCode']).find((value) => typeof value === 'string')
    const detail = lines.join(' ') || (typeof body.title === 'string' ? body.title : '')
    if (detail) return { detail, ...(typeof code === 'string' ? { code } : {}) }
  }
  const header = response.headers.get('www-authenticate')
  const described = header ? /error_description="([^"]+)"/.exec(header)?.[1] : undefined
  return { detail: described ?? `HTTP ${response.status}` }
}

function restError(response: NetsuiteResponse): NetsuiteError {
  const { detail, code } = restDetail(response)
  if (response.status === 401) {
    return new NetsuiteError(
      'sign_in',
      `NetSuite refused this connection’s sign-in: ${detail} The user or role it signs in as may have been deactivated, or REST Web Services may be switched off for the integration record.`,
      code,
    )
  }
  if (response.status === 403 || code === 'INSUFFICIENT_PERMISSION') {
    return new NetsuiteError('permission', `The NetSuite role this connection uses is not allowed to do that: ${detail}`, code)
  }
  if (response.status === 429) return new NetsuiteError('busy', `NetSuite is handling too many requests at once: ${detail}`, code)
  if (response.status >= 500) return new NetsuiteError('upstream', `NetSuite had a fault of its own: ${detail}`, code)
  return new NetsuiteError('request', detail, code)
}

async function send(transport: NetsuiteTransport, request: NetsuiteRequest): Promise<NetsuiteResponse> {
  try {
    return await transport(request)
  } catch (error) {
    // A cancelled run is control flow, not a NetSuite fault.
    if (request.signal?.aborted) throw error
    throw new NetsuiteError('unreachable', `${new URL(request.url).hostname} did not answer: ${reasonOf(error)}`)
  }
}

// --- Signing in ------------------------------------------------------------------

/** The scope that covers records, SuiteQL, saved searches and certificate renewal. */
const SCOPE = 'rest_webservices'

/** Oracle allows up to an hour; an assertion is used once, immediately. */
const ASSERTION_LIFETIME_S = 300

/** What NetSuite says a token lasts, when a response leaves it out. */
const TOKEN_LIFETIME_S = 3600

const b64url = (value: string | ArrayBuffer): string => {
  const bytes = typeof value === 'string' ? new TextEncoder().encode(value) : new Uint8Array(value)
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')
}

/** WebCrypto takes the key as bytes; it is stored as the PEM everything else reads. */
function signingKey(pem: string): Promise<CryptoKey> {
  const der = Uint8Array.from(atob(pem.replace(/-----[^-]+-----|\s+/g, '')), (char) => char.charCodeAt(0))
  return crypto.subtle.importKey('pkcs8', der, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign'])
}

export type NetsuiteSignIn = {
  account: NetsuiteAccount
  clientId: string
  certificateId: string
  /** PKCS#8 PEM, P-256. Signs ES256. */
  privateKey: string
}

export const netsuiteTokenEndpoint = (account: NetsuiteAccount): string =>
  `${account.apiOrigin}/services/rest/auth/oauth2/v1/token`

/**
 * The signed assertion NetSuite's token endpoint wants.
 *
 * Built here rather than with appkit-oauth's `createClientAssertion` for one
 * reason: NetSuite reads the requested scope from INSIDE the assertion, as a
 * claim, where RFC 6749 puts it in the form. An assertion without it is refused
 * as `invalid_request`.
 */
async function clientAssertion(signIn: NetsuiteSignIn, nowMs: number): Promise<string> {
  // Set back slightly: NetSuite rejects a token "issued in the future", which
  // is what a server clock running a few seconds fast produces.
  const issuedAt = Math.floor(nowMs / 1000) - 30
  const header = b64url(JSON.stringify({ typ: 'JWT', alg: 'ES256', kid: signIn.certificateId }))
  const claims = b64url(
    JSON.stringify({
      iss: signIn.clientId,
      scope: [SCOPE],
      aud: netsuiteTokenEndpoint(signIn.account),
      iat: issuedAt,
      exp: issuedAt + ASSERTION_LIFETIME_S,
      jti: crypto.randomUUID(),
    }),
  )
  const input = `${header}.${claims}`
  // WebCrypto answers with the raw r||s pair, which is the form JWS wants.
  const signature = await crypto.subtle.sign(
    { name: 'ECDSA', hash: 'SHA-256' },
    await signingKey(signIn.privateKey),
    new TextEncoder().encode(input),
  )
  return `${input}.${b64url(signature)}`
}

/** What each refusal at the token endpoint means, in terms of the NetSuite screen that fixes it. */
function signInRefusal(code: string): string {
  switch (code) {
    case 'invalid_client':
      return 'NetSuite does not recognise the Client ID. Check it was copied from the integration record, and that the record is Enabled with Client Credentials (Machine to Machine) Grant ticked.'
    case 'invalid_scope':
      return 'The integration record does not allow REST Web Services. Tick REST Web Services under Scope on the integration record.'
    case 'unauthorized_client':
      return 'The integration record does not allow this sign-in. Tick Client Credentials (Machine to Machine) Grant on the integration record.'
    case 'invalid_grant':
    case 'invalid_request':
      return 'NetSuite did not accept the certificate. Check that this exact certificate is listed, not revoked and not expired, on Setup → Integration → Manage Authentication → OAuth 2.0 Client Credentials (M2M) Setup, that it is mapped to this integration record, and that the role on that line has Log in using OAuth 2.0 Access Tokens.'
    default:
      return 'NetSuite refused the sign-in. Its own record of why is under Setup → Users/Roles → User Management → View Login Audit Trail.'
  }
}

/** Exchange a signed assertion for an access token. Every call is independent: nothing is spent or rotated. */
export async function mintNetsuiteToken(
  signIn: NetsuiteSignIn,
  transport: NetsuiteTransport,
  options: { now?: number; signal?: AbortSignal } = {},
): Promise<{ accessToken: string; expiresAt: number }> {
  const now = options.now ?? Date.now()
  const response = await send(transport, {
    url: netsuiteTokenEndpoint(signIn.account),
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body: new URLSearchParams({
      grant_type: 'client_credentials',
      client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer',
      client_assertion: await clientAssertion(signIn, now),
    }).toString(),
    ...(options.signal ? { signal: options.signal } : {}),
  })
  const body = parseJson(response.text)
  if (isRecord(body) && typeof body.access_token === 'string' && body.access_token) {
    const lifetime = Number(body.expires_in)
    return {
      accessToken: body.access_token,
      expiresAt: now + (Number.isFinite(lifetime) && lifetime > 0 ? lifetime : TOKEN_LIFETIME_S) * 1000,
    }
  }
  if (response.status === 429) throw new NetsuiteError('busy', 'NetSuite is handling too many requests at once.')
  if (response.status >= 500) throw new NetsuiteError('upstream', `NetSuite had a fault of its own while signing in (HTTP ${response.status}).`)
  const code = isRecord(body) && typeof body.error === 'string' ? body.error : ''
  if (!code) {
    // NetSuite answers for an account that does not exist with a page, not JSON.
    throw new NetsuiteError(
      'sign_in',
      `NetSuite has no sign-in for account ${signIn.account.accountId} (HTTP ${response.status}). Check the Account ID under Setup → Company → Company Information, and that REST Web Services and OAuth 2.0 are ticked under Enable Features → SuiteCloud.`,
    )
  }
  const said = isRecord(body) && typeof body.error_description === 'string' ? `${code}: ${body.error_description}` : code
  throw new NetsuiteError('sign_in', `${signInRefusal(code)} (NetSuite said “${said}”.)`, code)
}

// --- Requests --------------------------------------------------------------------

/**
 * Answers with an Authorization header value. `rejected` is the value NetSuite
 * has just refused, so a cache can tell "mint another" from "the one another
 * request already replaced".
 */
export type NetsuiteAuthorization = (rejected?: string) => Promise<string>

export type NetsuiteClient = {
  account: NetsuiteAccount
  request: (args: {
    path: string
    origin?: string
    method?: NetsuiteRequest['method']
    headers?: Record<string, string>
    body?: unknown
    /** Whether asking again is harmless. False for anything that saves. */
    repeatable: boolean
    signal?: AbortSignal
  }) => Promise<NetsuiteResponse>
}

const MAX_ATTEMPTS = 4

function backoffMs(attempt: number, response: NetsuiteResponse): number {
  const asked = Number(response.headers.get('retry-after'))
  if (Number.isFinite(asked) && asked > 0) return Math.min(asked, 15) * 1000
  return 500 * 2 ** attempt + Math.floor(Math.random() * 250)
}

export function createNetsuiteClient(args: {
  account: NetsuiteAccount
  authorization: NetsuiteAuthorization
  transport: NetsuiteTransport
  /** Replaced in tests; waiting is otherwise real. */
  sleep?: (ms: number) => Promise<void>
}): NetsuiteClient {
  const sleep = args.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
  return {
    account: args.account,
    request: async (request) => {
      let authorization = await args.authorization()
      let reauthorized = false
      for (let attempt = 0; ; attempt += 1) {
        const response = await send(args.transport, {
          url: `${request.origin ?? args.account.apiOrigin}${request.path}`,
          method: request.method ?? 'GET',
          headers: {
            accept: 'application/json',
            ...(request.body === undefined ? {} : { 'content-type': 'application/json' }),
            ...request.headers,
            authorization,
          },
          ...(request.body === undefined ? {} : { body: JSON.stringify(request.body) }),
          ...(request.signal ? { signal: request.signal } : {}),
        })
        if (response.status >= 200 && response.status < 300) return response
        // A 401 is refused before anything runs, so one fresh token and one
        // more try is safe even for a write. A certificate renewed by another
        // copy of the app is picked up here.
        if (response.status === 401 && !reauthorized) {
          reauthorized = true
          authorization = await args.authorization(authorization)
          continue
        }
        // Likewise 429: the concurrency limit blocks the request at the door.
        // A 503 makes no such promise, so only something repeatable repeats.
        const again = response.status === 429 || (response.status === 503 && request.repeatable)
        if (again && attempt + 1 < MAX_ATTEMPTS) {
          await sleep(backoffMs(attempt, response))
          request.signal?.throwIfAborted()
          continue
        }
        throw restError(response)
      }
    },
  }
}

function jsonBody(response: NetsuiteResponse): Record<string, unknown> {
  const body = parseJson(response.text)
  if (!isRecord(body)) throw new NetsuiteError('upstream', 'NetSuite sent back something that is not a readable answer.')
  return body
}

// --- Certificates -----------------------------------------------------------------

/** One certificate NetSuite holds for an integration record. */
export type NetsuiteCertificateRecord = {
  certificateId: string
  entityId: string
  entityName: string
  roleId: string
  roleName: string
  revoked: boolean
  /** `YYYY-MM-DD`, as NetSuite reports it. */
  validUntil: string
}

const certificatesPath = (clientId: string) =>
  `/services/rest/auth/oauth2/v1/clients/${encodeURIComponent(clientId)}/certificates`

/**
 * The certificates NetSuite holds for this integration. Needs the role to have
 * Manage Own OAuth 2.0 Client Credentials Certificates, which makes it the
 * honest test of whether the connection can renew itself.
 */
export async function listNetsuiteCertificates(
  client: NetsuiteClient,
  clientId: string,
): Promise<NetsuiteCertificateRecord[]> {
  const response = await client.request({
    origin: client.account.certificateOrigin,
    path: certificatesPath(clientId),
    repeatable: true,
  })
  const body = parseJson(response.text)
  if (!Array.isArray(body)) throw new NetsuiteError('upstream', 'NetSuite’s certificate list was not readable.')
  return body.filter(isRecord).flatMap((entry) => {
    if (typeof entry.certificate_id !== 'string') return []
    const entity = isRecord(entry.entity) ? entry.entity : {}
    const role = isRecord(entry.role) ? entry.role : {}
    return [{
      certificateId: entry.certificate_id,
      entityId: String(entity.id ?? ''),
      entityName: String(entity.name ?? ''),
      roleId: String(role.id ?? ''),
      roleName: String(role.name ?? ''),
      revoked: entry.revoked === true,
      validUntil: String(entry.valid_until ?? ''),
    }]
  })
}

/** Give NetSuite a new certificate for the same user and role. Answers with its Certificate ID. */
export async function uploadNetsuiteCertificate(
  client: NetsuiteClient,
  args: { clientId: string; certificatePem: string; roleId: string; entityId: string },
): Promise<string> {
  const response = await client.request({
    origin: client.account.certificateOrigin,
    path: certificatesPath(args.clientId),
    method: 'POST',
    body: { fileContent: args.certificatePem.trim(), role: Number(args.roleId), entity: args.entityId },
    repeatable: false,
  })
  const id = jsonBody(response).certificate_id
  if (typeof id !== 'string' || !id) throw new NetsuiteError('upstream', 'NetSuite took the new certificate but gave no Certificate ID for it.')
  return id
}

export async function revokeNetsuiteCertificate(
  client: NetsuiteClient,
  args: { clientId: string; certificateId: string },
): Promise<void> {
  await client.request({
    origin: client.account.certificateOrigin,
    path: `${certificatesPath(args.clientId)}/${encodeURIComponent(args.certificateId)}/revoke`,
    method: 'POST',
    repeatable: false,
  })
}

// --- Reading ------------------------------------------------------------------------

/** REST's own ceiling on one page. */
const MAX_PAGE = 1000

/**
 * Drop NetSuite's hypermedia. Every row, reference and sublist carries a
 * `links` array of URLs an agent cannot open, and on a typical record they
 * outweigh the data.
 */
function withoutLinks(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutLinks)
  if (!isRecord(value)) return value
  return Object.fromEntries(
    Object.entries(value).flatMap(([key, inner]) => (key === 'links' && Array.isArray(inner) ? [] : [[key, withoutLinks(inner)]])),
  )
}

type Page = { data: unknown[]; count: number; offset: number; totalResults?: number; hasMore: boolean; nextOffset?: number; note?: string }

function pageOf(body: Record<string, unknown>, offset: number): Page {
  const data = Array.isArray(body.items) ? body.items.map(withoutLinks) : []
  const total = Number(body.totalResults)
  const hasMore = body.hasMore === true
  return {
    data,
    count: data.length,
    offset,
    ...(Number.isFinite(total) ? { totalResults: total } : {}),
    hasMore,
    // Said outright: a sum over one page of a longer answer is a wrong number
    // that looks right.
    ...(hasMore
      ? { nextOffset: offset + data.length, note: 'More rows exist than are shown. Do not total or count these rows as if they were everything.' }
      : {}),
  }
}

function pageQuery(limit: number | undefined, offset: number | undefined): { query: string; offset: number } {
  const size = limit ?? MAX_PAGE
  const start = offset ?? 0
  if (start % size !== 0) {
    throw new NetsuiteError('request', `NetSuite only pages in whole steps: offset must be a multiple of the page size (${size}).`)
  }
  return { query: `limit=${size}&offset=${start}`, offset: start }
}

export async function runNetsuiteSuiteql(
  client: NetsuiteClient,
  args: { sql: string; limit?: number; offset?: number; signal?: AbortSignal },
): Promise<Page> {
  const { query, offset } = pageQuery(args.limit, args.offset)
  const response = await client.request({
    path: `/services/rest/query/v1/suiteql?${query}`,
    method: 'POST',
    headers: { prefer: 'transient' },
    // The endpoint takes one bare statement; a trailing semicolon is an error.
    body: { q: args.sql.trim().replace(/[;\s]+$/, '') },
    // A POST by shape only: SuiteQL cannot change anything.
    repeatable: true,
    ...(args.signal ? { signal: args.signal } : {}),
  })
  return pageOf(jsonBody(response), offset)
}

/** What to add to a SuiteQL failure that NetSuite's own message leaves out. */
function suiteqlHint(sql: string, error: NetsuiteError): string | undefined {
  if (error.kind !== 'request') return undefined
  if (/\blimit\s+\d+/i.test(sql)) return 'SuiteQL has no LIMIT. Use “FETCH FIRST 50 ROWS ONLY” at the end, or pageSize.'
  if (/not found|not_exposed|unknown identifier|invalid or unsupported/i.test(error.message)) {
    return 'Either the name is wrong or the role this connection uses cannot see it. Check it with ns_getSuiteQLMetadata.'
  }
  return undefined
}

const RECORD_TYPE = /^[a-z][a-z0-9_]{0,99}$/i

function recordPath(recordType: string, recordId?: string): string {
  if (!RECORD_TYPE.test(recordType)) {
    throw new NetsuiteError('request', `“${recordType}” is not a NetSuite record type. ns_getRecordTypeMetadata lists them.`)
  }
  const base = `/services/rest/record/v1/${recordType}`
  if (recordId === undefined) return base
  const id = recordId.trim()
  if (!/^-?\d+(?:_\d+)*$|^eid:\S+$/.test(id)) {
    throw new NetsuiteError('request', `“${recordId}” is not a record’s internal ID (a number, or eid: followed by an external ID).`)
  }
  return `${base}/${encodeURIComponent(id)}`
}

type FieldSummary = Record<string, unknown>

/** A record's JSON Schema, cut down to what someone filling in or querying a field needs. */
function summarizeSchema(schema: unknown, depth = 0): FieldSummary {
  if (!isRecord(schema)) return {}
  const summary: FieldSummary = {}
  for (const key of ['title', 'type', 'format', 'enum', 'nullable', 'readOnly'] as const) {
    if (schema[key] !== undefined) summary[key] = schema[key]
  }
  if (schema['x-ns-custom-field'] === true) summary.custom = true
  if (Array.isArray(schema.required) && schema.required.length > 0) summary.required = schema.required
  if (depth < 4) {
    if (isRecord(schema.properties)) {
      summary.fields = Object.fromEntries(
        Object.entries(schema.properties)
          .filter(([name]) => name !== 'links')
          .map(([name, inner]) => [name, summarizeSchema(inner, depth + 1)]),
      )
    }
    if (isRecord(schema.items)) summary.items = summarizeSchema(schema.items, depth + 1)
  }
  return summary
}

async function recordTypes(client: NetsuiteClient, signal?: AbortSignal): Promise<string[]> {
  const response = await client.request({
    path: '/services/rest/record/v1/metadata-catalog',
    repeatable: true,
    ...(signal ? { signal } : {}),
  })
  const items = jsonBody(response).items
  return (Array.isArray(items) ? items : [])
    .flatMap((item) => (isRecord(item) && typeof item.name === 'string' ? [item.name] : []))
    .sort((a, b) => a.localeCompare(b))
}

async function recordSchema(client: NetsuiteClient, recordType: string, signal?: AbortSignal): Promise<FieldSummary> {
  // Checked by the same rule a record path is, since it goes in one too.
  recordPath(recordType)
  const response = await client.request({
    path: `/services/rest/record/v1/metadata-catalog/${recordType}`,
    headers: { accept: 'application/schema+json' },
    repeatable: true,
    ...(signal ? { signal } : {}),
  })
  return summarizeSchema(jsonBody(response))
}

// --- Proving a connection -------------------------------------------------------------

/** The tables a finance agent lives in, in the words an owner would use for them. */
const REACH = [
  ['transaction', 'transactions'],
  ['customer', 'customers'],
  ['vendor', 'vendors'],
  ['item', 'items'],
  ['account', 'accounts'],
  ['employee', 'employees'],
] as const

export type NetsuiteReach = { readable: string[]; hidden: string[] }

/** The cheapest question that still travels the whole path an agent's query does. */
export async function pingNetsuite(client: NetsuiteClient): Promise<void> {
  await runNetsuiteSuiteql(client, { sql: 'SELECT 1 AS ok FROM dual', limit: 1 })
}

/**
 * Everything worth knowing before a connection is saved: SuiteQL answers, the
 * record service answers, and what the role can actually see. A role with no
 * list permissions signs in perfectly and is useless, and NetSuite reports it
 * as "record not found" on the first real question.
 */
export async function inspectNetsuite(client: NetsuiteClient): Promise<NetsuiteReach> {
  await pingNetsuite(client)
  await recordTypes(client)
  const reach: NetsuiteReach = { readable: [], hidden: [] }
  // One at a time: a small account allows few requests at once, and its other
  // integrations are using them.
  for (const [table, label] of REACH) {
    try {
      await runNetsuiteSuiteql(client, { sql: `SELECT id FROM ${table} WHERE ROWNUM <= 1`, limit: 1 })
      reach.readable.push(label)
    } catch (error) {
      if (!(error instanceof NetsuiteError) || (error.kind !== 'request' && error.kind !== 'permission')) throw error
      reach.hidden.push(label)
    }
  }
  return reach
}

// --- Tools ---------------------------------------------------------------------------------

/** The shape a tool on an MCP server answers in, which is what past runs and the shim both read. */
type McpShaped = { content: { type: 'text'; text: string }[]; isError: boolean }

const answer = (value: unknown, isError = false): McpShaped => ({
  content: [{ type: 'text', text: JSON.stringify(value) }],
  isError,
})

const recordTypeInput = z.string().min(1).describe('The NetSuite record type, for example customer, salesOrder or vendorBill.')
const recordIdInput = z.union([z.string(), z.number()]).describe('The internal ID of the record.')
const dataInput = z
  .union([z.string(), z.record(z.string(), z.unknown())])
  .describe('Field names and values, as a JSON object. References are objects: {"entity": {"id": "107"}}. Sublists are {"item": {"items": [ … ]}}.')
const offsetInput = z.number().int().min(0).optional().describe('Row to start from. Use the nextOffset of the previous page.')

function parseData(data: string | Record<string, unknown> | undefined): Record<string, unknown> {
  if (data === undefined) return {}
  const parsed = typeof data === 'string' ? parseJson(data) : data
  if (!isRecord(parsed)) throw new NetsuiteError('request', 'data must be a JSON object of field names and values.')
  return parsed
}

/** The new record's ID, which NetSuite gives only as the last part of a URL. */
function createdId(response: NetsuiteResponse): string {
  const location = response.headers.get('location')
  const id = location ? decodeURIComponent(new URL(location, 'https://netsuite.invalid').pathname.split('/').pop() ?? '') : ''
  if (!id) throw new NetsuiteError('upstream', 'NetSuite saved the record but did not say what its ID is. Look it up before creating another.')
  return id
}

/** By default NetSuite ignores a field name it does not know and reports success. A write that silently dropped a field is not a success. */
const STRICT_FIELDS = { 'x-netsuite-propertynamevalidation': 'error' }

/**
 * The tools an agent is given. Reads never throw: a failure is an answer that
 * says what was wrong. A write throws only when NetSuite's answer leaves it
 * unknown whether anything was saved, which is what makes the effect ledger
 * hold it for a person instead of letting it be tried again.
 */
export function netsuiteAbilities(args: { slug: string; category: ActionCategory; client: NetsuiteClient }): Ability[] {
  const { client } = args

  const ability = <INPUT>(spec: {
    name: string
    description: string
    inputSchema: z.ZodType<INPUT>
    writes?: boolean
    run: (input: INPUT, signal: AbortSignal | undefined) => Promise<unknown>
    hint?: (input: INPUT, error: NetsuiteError) => string | undefined
  }): Ability => ({
    name: `${args.slug}_${spec.name}`,
    category: args.category,
    tool: tool({
      description: spec.description,
      inputSchema: spec.inputSchema as z.ZodType<unknown>,
      execute: async (raw: unknown, options: { abortSignal?: AbortSignal }): Promise<McpShaped> => {
        const input = raw as INPUT
        try {
          return answer(await spec.run(input, options?.abortSignal))
        } catch (error) {
          if (!(error instanceof NetsuiteError)) throw error
          if (spec.writes && (error.kind === 'unreachable' || error.kind === 'upstream')) {
            throw new Error(`NetSuite did not confirm whether this was saved. Look the record up before trying again. ${error.message}`)
          }
          const hint = spec.hint?.(input, error)
          return answer({ error: error.message, ...(error.code ? { code: error.code } : {}), ...(hint ? { hint } : {}) }, true)
        }
      },
      toModelOutput: ({ output }) => ({ type: 'content', value: (output as McpShaped).content }),
    }),
  })

  const signalled = (signal: AbortSignal | undefined) => (signal ? { signal } : {})

  return [
    ability({
      name: 'ns_runCustomSuiteQL',
      description:
        'Run a read-only SuiteQL query in NetSuite. Useful for gathering information of all types, including financial figures: amounts posted to the ledger are in transactionaccountingline joined to transaction and account. SuiteQL is Oracle-style SQL: use FETCH FIRST n ROWS ONLY rather than LIMIT. Check column names with ns_getSuiteQLMetadata first. Returns up to 1000 rows a page; when hasMore is true, ask again with offset set to nextOffset, and give the query an ORDER BY so pages do not overlap.',
      inputSchema: z.object({
        sqlQuery: z.string().min(1).describe('SuiteQL query string. Only SuiteQL syntax is allowed.'),
        description: z.string().optional().describe('What this query is for, in a few plain words.'),
        pageSize: z.number().int().min(1).max(MAX_PAGE).optional().describe('Rows per page, up to 1000.'),
        offset: offsetInput,
      }),
      run: (input, signal) =>
        runNetsuiteSuiteql(client, {
          sql: input.sqlQuery,
          ...(input.pageSize === undefined ? {} : { limit: input.pageSize }),
          ...(input.offset === undefined ? {} : { offset: input.offset }),
          ...signalled(signal),
        }),
      hint: (input, error) => suiteqlHint(input.sqlQuery, error),
    }),
    ability({
      name: 'ns_getSuiteQLMetadata',
      description:
        'Find out which tables and columns a SuiteQL query can use. Without recordType, lists the record types this role can see. With one, returns the columns that hold a value on a sample row, and the record’s fields with their types. All transactions share the table “transaction” (told apart by its type column) with lines in transactionline and ledger amounts in transactionaccountingline.',
      inputSchema: z.object({ recordType: recordTypeInput.optional() }),
      run: async ({ recordType }, signal) => {
        if (!recordType) return { recordTypes: await recordTypes(client, signal) }
        recordPath(recordType)
        // REST leaves empty columns out of a row, so a sample proves which
        // columns exist but not which do not; the record's fields fill the gap.
        const [sample, fields] = await Promise.all([
          runNetsuiteSuiteql(client, { sql: `SELECT * FROM ${recordType} WHERE ROWNUM <= 1`, limit: 1, ...signalled(signal) }).catch((error: unknown) => error),
          recordSchema(client, recordType, signal).catch((error: unknown) => error),
        ])
        if (sample instanceof Error && fields instanceof Error) throw sample
        return {
          recordType,
          ...(sample instanceof Error
            ? { table: `Not a SuiteQL table: ${sample.message}` }
            : { table: recordType, columnsOnSampleRow: isRecord((sample as Page).data[0]) ? Object.keys((sample as Page).data[0] as object) : [] }),
          ...(fields instanceof Error ? {} : { recordFields: fields }),
        }
      },
    }),
    ability({
      name: 'ns_getRecord',
      description:
        'Retrieve one NetSuite record by its type and internal ID, with its lines and addresses. Name specific fields to get only those (body fields only).',
      inputSchema: z.object({
        recordType: recordTypeInput,
        recordId: recordIdInput,
        fields: z.string().optional().describe('Comma-separated list of specific body fields to retrieve.'),
      }),
      run: async ({ recordType, recordId, fields }, signal) => {
        const wanted = fields?.split(',').map((field) => field.trim()).filter(Boolean) ?? []
        const query = wanted.length > 0 ? new URLSearchParams({ fields: wanted.join(',') }) : new URLSearchParams({ expandSubResources: 'true' })
        const response = await client.request({
          path: `${recordPath(recordType, String(recordId))}?${query}`,
          repeatable: true,
          ...signalled(signal),
        })
        return withoutLinks(jsonBody(response))
      },
    }),
    ability({
      name: 'ns_searchRecords',
      description:
        'List or search records of one type by a simple condition, and get back their internal IDs. For anything needing more than IDs, ns_runCustomSuiteQL is one step instead of many. Conditions are field, operator, value, joined with AND / OR: email START_WITH barbara, companyName CONTAIN "Acme Ltd", creditLimit GREATER_OR_EQUAL 1000, dateCreated ON_OR_AFTER "1/1/2026".',
      inputSchema: z.object({
        recordType: recordTypeInput,
        q: z.string().optional().describe('The condition. Leave out to list every record.'),
        limit: z.number().int().min(1).max(MAX_PAGE).optional().describe('Records per page, up to 1000. 100 when left out.'),
        offset: offsetInput,
      }),
      run: async ({ recordType, q, limit, offset }, signal) => {
        const page = pageQuery(limit ?? 100, offset)
        const filter = q?.trim() ? `&q=${encodeURIComponent(q.trim())}` : ''
        const response = await client.request({ path: `${recordPath(recordType)}?${page.query}${filter}`, repeatable: true, ...signalled(signal) })
        return pageOf(jsonBody(response), page.offset)
      },
    }),
    ability({
      name: 'ns_getRecordTypeMetadata',
      description:
        'Describe a NetSuite record type: its fields, their types, allowed values, sublists and custom fields. Call this before creating or updating a record. Without recordType, lists every record type this role can see.',
      inputSchema: z.object({ recordType: recordTypeInput.optional() }),
      run: async ({ recordType }, signal) =>
        recordType
          ? { recordType, ...(await recordSchema(client, recordType, signal)) }
          : { recordTypes: await recordTypes(client, signal) },
    }),
    ability({
      name: 'ns_listSavedSearches',
      description: 'List the saved searches this connection’s role can run, with their IDs, titles and record types.',
      inputSchema: z.object({ query: z.string().optional().describe('Only searches whose title or ID contains this.') }),
      run: async ({ query }, signal) => {
        const searches: unknown[] = []
        for (let offset = 0; ; offset += MAX_PAGE) {
          const response = await client.request({
            path: `/services/rest/query/v1/savedsearch?limit=${MAX_PAGE}&offset=${offset}`,
            repeatable: true,
            ...signalled(signal),
          })
          const page = pageOf(jsonBody(response), offset)
          searches.push(...page.data)
          if (!page.hasMore || page.count === 0) break
        }
        const needle = query?.trim().toLowerCase()
        return needle
          ? searches.filter((entry) => isRecord(entry) && `${String(entry.title ?? '')} ${String(entry.id ?? '')}`.toLowerCase().includes(needle))
          : searches
      },
    }),
    ability({
      name: 'ns_runSavedSearch',
      description: 'Run an existing saved search and return its rows. The criteria are the ones saved in NetSuite and cannot be changed here.',
      inputSchema: z.object({
        searchId: z.union([z.string(), z.number()]).describe('The ID of the saved search, for example customsearch_open_invoices or 40.'),
        limit: z.number().int().min(1).max(MAX_PAGE).optional().describe('Rows per page, up to 1000.'),
        offset: offsetInput,
      }),
      run: async ({ searchId, limit, offset }, signal) => {
        const id = String(searchId).trim()
        if (!/^[a-z0-9_-]+$/i.test(id)) throw new NetsuiteError('request', `“${id}” is not a saved search ID. ns_listSavedSearches lists them.`)
        const page = pageQuery(limit, offset)
        const response = await client.request({
          path: `/services/rest/query/v1/savedsearch/${id}/result?${page.query}`,
          repeatable: true,
          ...signalled(signal),
        })
        return pageOf(jsonBody(response), page.offset)
      },
    }),
    ability({
      name: 'ns_getSubsidiaries',
      description: 'List the subsidiaries in this NetSuite account, with their internal IDs.',
      inputSchema: z.object({}),
      run: async (_input, signal) =>
        (await runNetsuiteSuiteql(client, { sql: 'SELECT id, name, parent, isinactive FROM subsidiary ORDER BY id', ...signalled(signal) })).data,
    }),
    ability({
      name: 'ns_createRecord',
      description:
        'Create a new record in NetSuite. Call ns_getRecordTypeMetadata first to get the field names and required values. A field name NetSuite does not know is refused, not ignored. Repeating a successful call creates a second record.',
      inputSchema: z.object({ recordType: recordTypeInput, data: dataInput }),
      writes: true,
      run: async ({ recordType, data }, signal) => {
        const response = await client.request({
          path: recordPath(recordType),
          method: 'POST',
          headers: STRICT_FIELDS,
          body: parseData(data),
          repeatable: false,
          ...signalled(signal),
        })
        return { success: true, recordType, id: createdId(response) }
      },
    }),
    ability({
      name: 'ns_updateRecord',
      description:
        'Update fields on an existing NetSuite record. Fields left out are unchanged; a body field set to null is cleared. A field name NetSuite does not know is refused, not ignored.',
      inputSchema: z.object({ recordType: recordTypeInput, recordId: recordIdInput, data: dataInput }),
      writes: true,
      run: async ({ recordType, recordId, data }, signal) => {
        const changes = parseData(data)
        if (Object.keys(changes).length === 0) throw new NetsuiteError('request', 'data names no fields to change.')
        await client.request({
          path: recordPath(recordType, String(recordId)),
          method: 'PATCH',
          headers: STRICT_FIELDS,
          body: changes,
          repeatable: false,
          ...signalled(signal),
        })
        return { success: true, recordType, id: String(recordId) }
      },
    }),
    ability({
      name: 'ns_transformRecord',
      description:
        'Turn an existing NetSuite record into a new one of another type, such as a sales order into an invoice. This creates and saves the new record. Repeating a successful call can create another.',
      inputSchema: z.object({
        sourceRecordType: recordTypeInput,
        sourceRecordId: recordIdInput,
        targetRecordType: recordTypeInput,
        data: dataInput.optional(),
      }),
      writes: true,
      run: async ({ sourceRecordType, sourceRecordId, targetRecordType, data }, signal) => {
        recordPath(targetRecordType)
        const response = await client.request({
          path: `${recordPath(sourceRecordType, String(sourceRecordId))}/!transform/${targetRecordType}`,
          method: 'POST',
          headers: STRICT_FIELDS,
          body: parseData(data),
          repeatable: false,
          ...signalled(signal),
        })
        return { success: true, recordType: targetRecordType, id: createdId(response) }
      },
    }),
  ]
}
