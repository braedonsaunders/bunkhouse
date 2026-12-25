import { X509Certificate, createHash, randomUUID, verify } from 'node:crypto'
import type { NetsuiteRequest, NetsuiteResponse, NetsuiteTransport } from '@bunkhouse/runtime'

/**
 * A stand-in for one NetSuite account: the token endpoint, certificate
 * management, SuiteQL, saved searches and records.
 *
 * It checks what Oracle documents NetSuite as checking — the assertion's
 * signature against the certificate on file, its algorithm, key id, audience,
 * scope claim and dates, and the role's permissions — and answers in the
 * documented shapes. What it cannot vouch for is anything Oracle does not
 * document.
 */

export const ACCOUNT_ID = '1234567'
export const CLIENT_ID = 'c'.repeat(64)

type StoredCertificate = {
  id: string
  pem: string
  role: string
  entity: string
  revoked: boolean
}

type Grant = { certificateId: string; expiresAt: number }

export class FakeNetsuite {
  certificates: StoredCertificate[] = []
  tokens = new Map<string, Grant>()
  permissions = new Set(['REST Web Services', 'Log in using OAuth 2.0 Access Tokens', 'Manage own OAuth 2.0 Client Credentials certificates'])
  tables: Record<string, Record<string, unknown>[]> = {
    transaction: [{ id: '1', type: 'CustInvc' }],
    customer: [{ id: '107', email: 'office@northstar.example' }],
    vendor: [{ id: '20' }],
    item: [{ id: '30' }],
    account: [{ id: '40', accttype: 'Bank' }],
    subsidiary: [{ id: '1', name: 'Northstar Services Inc.' }],
  }
  records = new Map<string, Record<string, unknown>>([
    ['customer/107', {
      links: [{ rel: 'self', href: 'https://x' }],
      id: '107',
      companyName: 'Northstar',
      subsidiary: { links: [], id: '1', refName: 'Northstar Services Inc.' },
    }],
  ])
  requests: NetsuiteRequest[] = []
  /** Consulted before anything else; return a response to answer with it, or throw to be unreachable. */
  intercept: ((request: NetsuiteRequest) => NetsuiteResponse | null | Promise<NetsuiteResponse | null>) | null = null
  /** Runs after a certificate is stored and before NetSuite's answer gets back. */
  afterUpload: (() => void) | null = null
  latencyMs = 0
  now = (): number => Date.now()

  /** What an administrator does on the OAuth 2.0 Client Credentials (M2M) Setup page. */
  map(pem: string, role = '1050', entity = '77'): string {
    const id = createHash('sha256').update(new X509Certificate(pem).raw).digest('base64url')
    this.certificates.push({ id, pem, role, entity, revoked: false })
    return id
  }

  count(match: RegExp): number {
    return this.requests.filter((request) => match.test(`${request.method} ${request.url}`)).length
  }

  readonly transport: NetsuiteTransport = async (request) => {
    this.requests.push(request)
    if (this.latencyMs > 0) await new Promise((resolve) => setTimeout(resolve, this.latencyMs))
    const intercepted = await this.intercept?.(request)
    if (intercepted) return intercepted
    const url = new URL(request.url)
    const host = /^([a-z0-9-]+)\.(suitetalk|restlets)\.api\.netsuite\.com$/.exec(url.hostname)
    if (!host || host[1] !== ACCOUNT_ID) return reply(404, '<html>Not found</html>')
    if (url.pathname === '/services/rest/auth/oauth2/v1/token') return this.token(request)

    const token = /^Bearer (.+)$/.exec(request.headers.authorization ?? '')?.[1]
    const grant = token ? this.tokens.get(token) : undefined
    const certificate = grant && this.certificates.find((entry) => entry.id === grant.certificateId)
    if (!grant || grant.expiresAt <= this.now() || !certificate || certificate.revoked) return problem(401, 'Invalid login attempt.', 'INVALID_LOGIN')

    if (host[2] === 'restlets') return this.manage(url, request, certificate)
    if (!this.permissions.has('REST Web Services')) return problem(403, 'Permission Violation: You need the REST Web Services permission.', 'INSUFFICIENT_PERMISSION')
    if (url.pathname === '/services/rest/query/v1/suiteql') return this.suiteql(url, request)
    if (url.pathname === '/services/rest/query/v1/savedsearch') {
      return reply(200, { items: [{ links: [], id: 'customsearch_open', internalid: '40', recordtype: 'Transaction', title: 'Open invoices' }, { links: [], id: 'customsearch_old', internalid: '41', recordtype: 'Item', title: 'Old stock' }], hasMore: false, count: 2, offset: 0, totalResults: 2 })
    }
    if (url.pathname === '/services/rest/query/v1/savedsearch/customsearch_open/result') {
      return reply(200, { items: [{ links: [], internalid: '1', entity: { links: [], id: '107', refName: 'Northstar' } }], hasMore: false, count: 1, offset: 0, totalResults: 1 })
    }
    return this.record(url, request)
  }

  private token(request: NetsuiteRequest): NetsuiteResponse {
    const form = new URLSearchParams(request.body)
    if (form.get('grant_type') !== 'client_credentials') return reply(400, { error: 'unsupported_grant_type' })
    if (form.get('client_assertion_type') !== 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer') return reply(400, { error: 'invalid_request' })
    const [header = '', claims = '', signature = ''] = (form.get('client_assertion') ?? '').split('.')
    const head = JSON.parse(Buffer.from(header, 'base64url').toString()) as Record<string, unknown>
    const body = JSON.parse(Buffer.from(claims, 'base64url').toString()) as Record<string, unknown>
    if (head.typ !== 'JWT' || head.alg !== 'ES256') return reply(400, { error: 'invalid_grant' })
    // NetSuite takes the scope from inside the assertion, never from the form.
    if (!Array.isArray(body.scope) || body.scope.length === 0) return reply(400, { error: 'invalid_request' })
    if (body.scope.some((scope) => scope !== 'rest_webservices')) return reply(400, { error: 'invalid_scope' })
    if (body.aud !== `https://${ACCOUNT_ID}.suitetalk.api.netsuite.com/services/rest/auth/oauth2/v1/token`) return reply(400, { error: 'invalid_request' })
    if (body.iss !== CLIENT_ID) return reply(401, { error: 'invalid_client' })
    const seconds = this.now() / 1000
    const [issued, expires] = [Number(body.iat), Number(body.exp)]
    if (issued > seconds || expires <= seconds || expires - issued >= 3600) return reply(400, { error: 'invalid_grant' })
    const certificate = this.certificates.find((entry) => entry.id === head.kid && !entry.revoked)
    if (!certificate) return reply(400, { error: 'invalid_grant' })
    const x509 = new X509Certificate(certificate.pem)
    if (Date.parse(x509.validTo) <= this.now() || Date.parse(x509.validFrom) > this.now()) return reply(400, { error: 'invalid_grant' })
    const genuine = verify('sha256', Buffer.from(`${header}.${claims}`), { key: x509.publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(signature, 'base64url'))
    if (!genuine) return reply(400, { error: 'invalid_grant' })
    if (!this.permissions.has('Log in using OAuth 2.0 Access Tokens')) return reply(400, { error: 'invalid_grant' })
    const token = `fake-access-token-${randomUUID()}`
    this.tokens.set(token, { certificateId: certificate.id, expiresAt: this.now() + 3_600_000 })
    return reply(200, { access_token: token, expires_in: 3600, token_type: 'Bearer' })
  }

  private manage(url: URL, request: NetsuiteRequest, signedInWith: StoredCertificate): NetsuiteResponse {
    const base = `/services/rest/auth/oauth2/v1/clients/${CLIENT_ID}/certificates`
    if (!url.pathname.startsWith(base)) return reply(404, '')
    if (!this.permissions.has('Manage own OAuth 2.0 Client Credentials certificates')) return problem(403, 'Insufficient permission.', 'INSUFFICIENT_PERMISSION')
    const day = (value: string) => new Date(value).toISOString().slice(0, 10)
    if (request.method === 'GET') {
      return reply(200, this.certificates.map((entry) => {
        const x509 = new X509Certificate(entry.pem)
        return {
          application: { id: 1, name: 'Bunkhouse' },
          entity: { id: Number(entry.entity), name: 'Bunkhouse Agent' },
          role: { id: Number(entry.role), name: 'Bunkhouse role' },
          valid_from: day(x509.validFrom),
          valid_until: day(x509.validTo),
          revoked: entry.revoked,
          certificate_id: entry.id,
          algorithm: 'EC',
        }
      }))
    }
    const revoke = /\/certificates\/([^/]+)\/revoke$/.exec(url.pathname)
    if (revoke) {
      const target = this.certificates.find((entry) => entry.id === revoke[1] && !entry.revoked)
      if (!target) return problem(400, 'Certificate not found.', 'INVALID_REQUEST')
      target.revoked = true
      return reply(200, 'Successfully revoked')
    }
    const body = JSON.parse(request.body ?? '{}') as { fileContent?: string; role?: number; entity?: string }
    if (String(body.role) !== signedInWith.role || body.entity !== signedInWith.entity) return problem(400, 'Not your own certificate.', 'INVALID_REQUEST')
    const active = this.certificates.filter((entry) => !entry.revoked)
    if (active.length >= 5) return problem(400, 'You can have a maximum of five active certificates.', 'INVALID_REQUEST')
    const id = this.map(body.fileContent!, String(body.role), body.entity)
    this.afterUpload?.()
    return reply(200, { certificate_id: id, algorithm: 'EC', invalidated: false })
  }

  private suiteql(url: URL, request: NetsuiteRequest): NetsuiteResponse {
    if (request.headers.prefer !== 'transient') return problem(400, 'Prefer: transient is required.', 'INVALID_HEADER')
    const { q } = JSON.parse(request.body ?? '{}') as { q: string }
    if (q.includes(';')) return problem(400, 'Invalid search query. Unexpected ";".', 'INVALID_PARAMETER')
    if (/\blimit\b/i.test(q)) return problem(400, 'Invalid search query. Syntax error near LIMIT.', 'INVALID_PARAMETER')
    const table = /\bfrom\s+(\w+)/i.exec(q)?.[1]?.toLowerCase() ?? ''
    const rows = table === 'dual' ? [{ ok: '1' }] : this.tables[table]
    if (!rows) return problem(400, `Invalid search query. Record '${table}' was not found.`, 'INVALID_PARAMETER')
    const limit = Number(url.searchParams.get('limit'))
    const offset = Number(url.searchParams.get('offset'))
    if (offset % limit !== 0) return problem(400, 'Offset must be divisible by limit.', 'INVALID_PARAMETER')
    const items = rows.slice(offset, offset + limit).map((row) => ({ links: [], ...row }))
    return reply(200, { links: [], count: items.length, hasMore: offset + limit < rows.length, items, offset, totalResults: rows.length })
  }

  private record(url: URL, request: NetsuiteRequest): NetsuiteResponse {
    const path = url.pathname.replace('/services/rest/record/v1/', '')
    if (path === 'metadata-catalog') return reply(200, { items: [{ name: 'customer', links: [] }, { name: 'account', links: [] }] })
    if (path === 'metadata-catalog/customer') {
      if (request.headers.accept !== 'application/schema+json') return problem(406, 'Not acceptable.', 'INVALID_HEADER')
      return reply(200, {
        type: 'object',
        required: ['companyName'],
        properties: {
          links: { type: 'array' },
          companyName: { title: 'Company Name', type: 'string', description: '<p>Long help</p>', nullable: true },
          custentity_grade: { title: 'Grade', type: 'integer', 'x-ns-custom-field': true },
          addressBook: { type: 'object', properties: { items: { type: 'array', items: { type: 'object', properties: { label: { type: 'string' } } } } } },
        },
      })
    }
    const known = new Set(['companyName', 'memo', 'entity'])
    if (request.method !== 'GET') {
      const body = JSON.parse(request.body ?? '{}') as Record<string, unknown>
      const unknown = Object.keys(body).find((key) => !known.has(key))
      if (unknown && request.headers['x-netsuite-propertynamevalidation'] === 'error') return problem(400, `Unknown field "${unknown}".`, 'INVALID_CONTENT', unknown)
    }
    const transform = /^(\w+)\/(\d+)\/!transform\/(\w+)$/.exec(path)
    if (transform) return reply(204, '', { location: `${url.origin}/services/rest/record/v1/${transform[3]}/900` })
    if (request.method === 'POST') {
      this.records.set(`${path}/647`, JSON.parse(request.body ?? '{}') as Record<string, unknown>)
      return reply(204, '', { location: `${url.origin}/services/rest/record/v1/${path}/647` })
    }
    if (request.method === 'GET' && path === 'customer') {
      return reply(200, { items: [{ links: [], id: '107' }], count: 1, hasMore: false, offset: 0, totalResults: 1 })
    }
    const found = this.records.get(path)
    if (!found) return problem(404, 'Record does not exist.', 'NONEXISTENT_ID')
    if (request.method === 'PATCH') {
      Object.assign(found, JSON.parse(request.body ?? '{}'))
      return reply(204, '')
    }
    const fields = url.searchParams.get('fields')?.split(',')
    return reply(200, fields ? Object.fromEntries(fields.map((field) => [field, found[field]])) : found)
  }
}

export function reply(status: number, body: unknown, headers: Record<string, string> = {}): NetsuiteResponse {
  return { status, headers: new Headers(headers), text: typeof body === 'string' ? body : JSON.stringify(body) }
}

export function problem(status: number, detail: string, code: string, path?: string): NetsuiteResponse {
  return reply(status, { title: 'Error', status, 'o:errorDetails': [{ detail, 'o:errorCode': code, ...(path ? { 'o:errorPath': path } : {}) }] })
}
