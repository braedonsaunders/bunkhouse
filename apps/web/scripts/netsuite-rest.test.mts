/**
 * NetSuite over REST with a certificate, against a stand-in that checks what
 * Oracle documents NetSuite as checking.
 */
import assert from 'node:assert/strict'
import { X509Certificate } from 'node:crypto'
import test from 'node:test'
import {
  createNetsuiteClient,
  governedToolSet,
  inspectNetsuite,
  mintNetsuiteToken,
  netsuiteAbilities,
  netsuiteAccount,
  NetsuiteError,
  type NetsuiteClient,
} from '@bunkhouse/runtime'
import { INTEGRATION_LIBRARY } from '../src/lib/integration-library'
import { describeToolCall } from '../src/lib/call-activity'
import { createNetsuiteKeyPair, netsuiteCertificateId } from '../src/lib/netsuite-certificate'
import { ACCOUNT_ID, CLIENT_ID, FakeNetsuite, problem, reply } from './fake-netsuite.mts'

const account = netsuiteAccount(ACCOUNT_ID)!

function connected(): { netsuite: FakeNetsuite; client: NetsuiteClient; signIns: () => number; waits: number[] } {
  const netsuite = new FakeNetsuite()
  const pair = createNetsuiteKeyPair('Bunkhouse')
  const certificateId = netsuite.map(pair.certificatePem)
  const waits: number[] = []
  let held: string | null = null
  const client = createNetsuiteClient({
    account,
    transport: netsuite.transport,
    sleep: async (ms) => void waits.push(ms),
    authorization: async (rejected) => {
      if (held === null || held === rejected) {
        held = `Bearer ${(await mintNetsuiteToken({ account, clientId: CLIENT_ID, certificateId, privateKey: pair.privateKeyPem }, netsuite.transport)).accessToken}`
      }
      return held
    },
  })
  return { netsuite, client, signIns: () => netsuite.count(/oauth2\/v1\/token$/), waits }
}

type Shaped = { content: { text: string }[]; isError: boolean }
function toolbox(client: NetsuiteClient) {
  const abilities = netsuiteAbilities({ slug: 'netsuite', category: 'money_adjacent', client })
  return {
    abilities,
    call: async (name: string, input: unknown) => {
      const ability = abilities.find((entry) => entry.name === `netsuite_${name}`)
      assert.ok(ability, `${name} exists`)
      const result = (await ability.tool.execute!(input as never, { toolCallId: 't', messages: [] } as never)) as Shaped
      return { isError: result.isError, value: JSON.parse(result.content[0]!.text) }
    },
  }
}

test('account IDs are read however they were copied, and nothing else becomes a hostname', () => {
  assert.equal(netsuiteAccount('1234567')?.apiOrigin, 'https://1234567.suitetalk.api.netsuite.com')
  assert.deepEqual(netsuiteAccount(' 1234567_SB1 '), {
    accountId: '1234567_SB1',
    apiOrigin: 'https://1234567-sb1.suitetalk.api.netsuite.com',
    certificateOrigin: 'https://1234567-sb1.restlets.api.netsuite.com',
  })
  assert.equal(netsuiteAccount('https://1234567-sb1.app.netsuite.com/app/center/card.nl')?.accountId, '1234567_SB1')
  assert.equal(netsuiteAccount('TSTDRV1234567')?.accountId, 'TSTDRV1234567')
  for (const bad of ['', 'Northstar', 'evil.example/', '1234567.evil.example', 'https://system.netsuite.com', '123@evil', '1234567_SB1_X']) {
    assert.equal(netsuiteAccount(bad), null, bad)
  }
})

test('the certificate is a valid self-signed P-256 one, inside NetSuite’s two years, and names itself as NetSuite does', () => {
  const pair = createNetsuiteKeyPair('Bunkhouse')
  const certificate = new X509Certificate(pair.certificatePem)
  assert.ok(certificate.verify(certificate.publicKey), 'signed by its own key')
  assert.ok(certificate.checkIssued(certificate))
  assert.equal(certificate.publicKey.asymmetricKeyDetails?.namedCurve, 'prime256v1')
  assert.equal(Date.parse(certificate.validTo), pair.validUntil)
  const years = (pair.validUntil - pair.validFrom) / (365 * 24 * 60 * 60_000)
  assert.ok(years < 2 && years > 1.99)
  assert.ok(pair.validFrom < Date.now() - 23 * 60 * 60_000, 'already valid in every time zone')

  // The certificate and Certificate ID printed in Oracle's own documentation:
  // docs.oracle.com/en/cloud/saas/netsuite/ns-online-help/article_0209112025.html
  const oracle = `-----BEGIN CERTIFICATE-----
MIICMzCCAdmgAwIBAgIUBiVEnfUN+N/+Dx5y95vec4/l9cowCgYIKoZIzj0EAwIw
bzELMAkGA1UEBhMCQ1oxEDAOBgNVBAgMB0N6ZWNoaWExDTALBgNVBAcMBEJybm8x
GDAWBgNVBAoMD09yYWNsZSBOZXRTdWl0ZTElMCMGA1UEAwwcaW5mcmEudGVzdC5j
b3JwLm5ldHN1aXRlLmNvbTAeFw0yNjAxMzAxMDI4MzhaFw0yNjAzMDExMDI4Mzha
MG8xCzAJBgNVBAYTAkNaMRAwDgYDVQQIDAdDemVjaGlhMQ0wCwYDVQQHDARCcm5v
MRgwFgYDVQQKDA9PcmFjbGUgTmV0U3VpdGUxJTAjBgNVBAMMHGluZnJhLnRlc3Qu
Y29ycC5uZXRzdWl0ZS5jb20wWTATBgcqhkjOPQIBBggqhkjOPQMBBwNCAARJqbhJ
Ql8wlogKRlaqug3YSA2jAFlDvM7S8nbP6zj7qqc7HkLXjokn0qBAa+O5oD+yb9gX
KmUhTjOC8OKZ+JYKo1MwUTAdBgNVHQ4EFgQU5ZEvf5+g0wXYsGDQ696fDj5esrgw
HwYDVR0jBBgwFoAU5ZEvf5+g0wXYsGDQ696fDj5esrgwDwYDVR0TAQH/BAUwAwEB
/zAKBggqhkjOPQQDAgNIADBFAiAPVU6JJBYmVvOdPSLgDCCv/6ePrALb0ODMrWu6
QrChtAIhAI6OCpSZyk+LvM6YPyvc64aTfnpLD9RzfAJCqm/Iy6ZA
-----END CERTIFICATE-----`
  assert.equal(netsuiteCertificateId(oracle), 'NPMnRyPg-WDWhPiAbisjKiH0fqnBpjOZ367wDTe0pqA')
})

test('signing in proves the key, and each refusal names what to fix', async () => {
  const netsuite = new FakeNetsuite()
  const pair = createNetsuiteKeyPair('Bunkhouse')
  const good = { account, clientId: CLIENT_ID, certificateId: netsuite.map(pair.certificatePem), privateKey: pair.privateKeyPem }
  const token = await mintNetsuiteToken(good, netsuite.transport)
  assert.ok(token.expiresAt > Date.now() + 3_500_000)

  const refused = async (change: Partial<typeof good>, says: RegExp) =>
    assert.rejects(mintNetsuiteToken({ ...good, ...change }, netsuite.transport), (error: unknown) => {
      assert.ok(error instanceof NetsuiteError)
      assert.equal(error.kind, 'sign_in')
      assert.match(error.message, says)
      return true
    })
  await refused({ clientId: 'wrong' }, /Client ID/)
  await refused({ certificateId: 'wrong' }, /certificate/)
  await refused({ privateKey: createNetsuiteKeyPair('Other').privateKeyPem }, /certificate/)
  await refused({ account: netsuiteAccount('7654321')! }, /no sign-in for account 7654321/)
  netsuite.permissions.delete('Log in using OAuth 2.0 Access Tokens')
  await refused({}, /Log in using OAuth 2\.0 Access Tokens/)

  netsuite.intercept = () => { throw new Error('getaddrinfo ENOTFOUND') }
  await assert.rejects(mintNetsuiteToken(good, netsuite.transport), (error: unknown) => error instanceof NetsuiteError && error.kind === 'unreachable')
})

test('the tools carry the AI Connector’s names, and all of them are governed', () => {
  const { abilities } = toolbox(connected().client)
  const names = abilities.map((ability) => ability.name)
  for (const name of [
    'ns_runCustomSuiteQL', 'ns_getSuiteQLMetadata', 'ns_getRecord', 'ns_getRecordTypeMetadata', 'ns_createRecord',
    'ns_updateRecord', 'ns_transformRecord', 'ns_listSavedSearches', 'ns_runSavedSearch', 'ns_getSubsidiaries',
  ]) assert.ok(names.includes(`netsuite_${name}`), name)
  // Whatever the company chose is what every one of them runs under: reading
  // the books was governed before and is not quietly opened up here.
  for (const ability of abilities) assert.equal(ability.category, 'money_adjacent', ability.name)
  assert.equal(describeToolCall('netsuite_ns_transformRecord', {}), 'Updating NetSuite — ns transformRecord')
})

test('SuiteQL answers with rows, says when there are more, and explains a mistake', async () => {
  const { netsuite, client } = connected()
  const { call } = toolbox(client)
  netsuite.tables.invoice = Array.from({ length: 5 }, (_, index) => ({ id: String(index) }))

  const first = await call('ns_runCustomSuiteQL', { sqlQuery: 'SELECT id FROM invoice ORDER BY id;\n', pageSize: 2 })
  assert.equal(first.isError, false)
  assert.deepEqual(first.value.data, [{ id: '0' }, { id: '1' }], 'rows, without NetSuite’s links')
  assert.equal(first.value.totalResults, 5)
  assert.equal(first.value.nextOffset, 2)
  assert.match(first.value.note, /Do not total/)
  const last = await call('ns_runCustomSuiteQL', { sqlQuery: 'SELECT id FROM invoice ORDER BY id', pageSize: 2, offset: 4 })
  assert.deepEqual([last.value.data, last.value.hasMore, last.value.nextOffset], [[{ id: '4' }], false, undefined])

  const limit = await call('ns_runCustomSuiteQL', { sqlQuery: 'SELECT id FROM invoice LIMIT 5' })
  assert.equal(limit.isError, true)
  assert.match(limit.value.hint, /FETCH FIRST/)
  const missing = await call('ns_runCustomSuiteQL', { sqlQuery: 'SELECT id FROM payslip' })
  assert.match(missing.value.error, /payslip/)
  assert.match(missing.value.hint, /ns_getSuiteQLMetadata/)
})

test('records, searches and metadata read cleanly', async () => {
  const { client } = connected()
  const { call } = toolbox(client)
  assert.deepEqual((await call('ns_getRecord', { recordType: 'customer', recordId: 107 })).value, {
    id: '107', companyName: 'Northstar', subsidiary: { id: '1', refName: 'Northstar Services Inc.' },
  })
  assert.deepEqual((await call('ns_getRecord', { recordType: 'customer', recordId: '107', fields: 'companyName' })).value, { companyName: 'Northstar' })
  assert.match((await call('ns_getRecord', { recordType: 'customer', recordId: '999' })).value.error, /does not exist/)
  assert.deepEqual((await call('ns_searchRecords', { recordType: 'customer', q: 'companyName CONTAIN "North & Co"' })).value.data, [{ id: '107' }])
  assert.deepEqual((await call('ns_getRecordTypeMetadata', {})).value, { recordTypes: ['account', 'customer'] })
  const metadata = (await call('ns_getRecordTypeMetadata', { recordType: 'customer' })).value
  assert.deepEqual(metadata.required, ['companyName'])
  assert.deepEqual(metadata.fields.custentity_grade, { title: 'Grade', type: 'integer', custom: true })
  assert.equal(metadata.fields.links, undefined)
  assert.equal(metadata.fields.addressBook.fields.items.items.fields.label.type, 'string')
  const table = (await call('ns_getSuiteQLMetadata', { recordType: 'customer' })).value
  assert.deepEqual(table.columnsOnSampleRow, ['id', 'email'])
  assert.deepEqual((await call('ns_getSubsidiaries', {})).value, [{ id: '1', name: 'Northstar Services Inc.' }])
  assert.deepEqual((await call('ns_listSavedSearches', { query: 'invoice' })).value.map((entry: { id: string }) => entry.id), ['customsearch_open'])
  assert.equal((await call('ns_runSavedSearch', { searchId: 'customsearch_open' })).value.data[0].entity.refName, 'Northstar')
})

test('nothing an agent writes can steer a request somewhere else', async () => {
  const { netsuite, client } = connected()
  const { call } = toolbox(client)
  for (const [name, input] of [
    ['ns_getRecord', { recordType: '../../auth/oauth2', recordId: '1' }],
    ['ns_getRecord', { recordType: 'customer', recordId: '../vendor/1' }],
    ['ns_getRecordTypeMetadata', { recordType: 'customer?x=1' }],
    ['ns_getSuiteQLMetadata', { recordType: 'customer WHERE 1=1' }],
    ['ns_runSavedSearch', { searchId: '../suiteql' }],
    ['ns_transformRecord', { sourceRecordType: 'salesOrder', sourceRecordId: '3', targetRecordType: 'invoice/../x' }],
  ] as const) assert.equal((await call(name, input)).isError, true, name)
  assert.equal(netsuite.requests.length, 0, 'refused before anything was sent')
})

test('writes save once, refuse a misspelt field, and never repeat when the outcome is unknown', async () => {
  const { netsuite, client } = connected()
  const { call } = toolbox(client)
  assert.deepEqual((await call('ns_createRecord', { recordType: 'customer', data: '{"companyName":"New"}' })).value, { success: true, recordType: 'customer', id: '647' })
  assert.equal((await call('ns_updateRecord', { recordType: 'customer', recordId: '647', data: { companyName: 'Newer' } })).isError, false)
  assert.equal(netsuite.records.get('customer/647')?.companyName, 'Newer')
  assert.equal((await call('ns_transformRecord', { sourceRecordType: 'salesOrder', sourceRecordId: '3', targetRecordType: 'invoice' })).value.id, '900')
  const typo = await call('ns_updateRecord', { recordType: 'customer', recordId: '647', data: { compnyName: 'x' } })
  assert.match(typo.value.error, /compnyName/)
  assert.equal((await call('ns_createRecord', { recordType: 'customer', data: 'not json' })).isError, true)

  let attempts = 0
  netsuite.intercept = (request) => {
    if (request.method !== 'POST' || !request.url.endsWith('/customer')) return null
    attempts += 1
    return problem(503, 'Service unavailable.', 'UNEXPECTED_ERROR')
  }
  await assert.rejects(call('ns_createRecord', { recordType: 'customer', data: { companyName: 'Maybe' } }), /did not confirm whether this was saved/)
  assert.equal(attempts, 1, 'a write that may have gone through is not sent twice')
})

test('a busy NetSuite is waited for, and a refused token is replaced once', async () => {
  const { netsuite, client, signIns, waits } = connected()
  const { call } = toolbox(client)
  let busy = 2
  netsuite.intercept = (request) =>
    request.url.includes('/suiteql') && busy-- > 0 ? problem(429, 'Concurrent request limit exceeded.', 'CONCURRENCY_LIMIT_EXCEEDED') : null
  assert.equal((await call('ns_getSubsidiaries', {})).isError, false)
  assert.equal(waits.length, 2)

  netsuite.intercept = null
  netsuite.tokens.clear()
  assert.equal((await call('ns_getSubsidiaries', {})).isError, false, 'the run never notices')
  assert.equal(signIns(), 2)
  netsuite.intercept = (request) => (request.url.includes('/suiteql') ? problem(401, 'Invalid login attempt.', 'INVALID_LOGIN') : null)
  const refused = await call('ns_getSubsidiaries', {})
  assert.match(refused.value.error, /refused this connection’s sign-in/)
  assert.equal(signIns(), 3, 'once, not for ever')
})

test('proving a connection says what the role can and cannot see', async () => {
  const { netsuite, client } = connected()
  assert.deepEqual(await inspectNetsuite(client), {
    readable: ['transactions', 'customers', 'vendors', 'items', 'accounts'], hidden: ['employees'],
  })
  netsuite.permissions.delete('REST Web Services')
  await assert.rejects(inspectNetsuite(client), (error: unknown) => error instanceof NetsuiteError && error.kind === 'permission')
  netsuite.intercept = () => reply(500, 'oops')
  await assert.rejects(inspectNetsuite(client), (error: unknown) => error instanceof NetsuiteError && error.kind === 'upstream')
})

test('the autonomy dial stands in front of a write exactly as it did', async () => {
  const { netsuite, client } = connected()
  const filed: unknown[] = []
  const tools = (level: 'approval' | 'forbidden') =>
    governedToolSet({
      abilities: toolbox(client).abilities,
      autonomy: () => level,
      approvals: { request: async (request) => { filed.push(request); return { approvalId: 'a1' } } },
      sink: { event: async () => undefined } as never,
      state: { pendingApprovalId: null, pendingCredentialRequestId: null, pendingWait: null },
    })
  const input = { recordType: 'customer', data: { companyName: 'Held' } }
  const held = (await tools('approval').netsuite_ns_createRecord!.execute!(input as never, { toolCallId: 't', messages: [] } as never)) as { status: string }
  assert.equal(held.status, 'pending_approval')
  assert.equal(filed.length, 1)
  const refused = (await tools('forbidden').netsuite_ns_runCustomSuiteQL!.execute!({ sqlQuery: 'SELECT 1 FROM dual' } as never, { toolCallId: 't', messages: [] } as never)) as { status: string }
  assert.equal(refused.status, 'forbidden')
  assert.equal(netsuite.requests.length, 0)
})

test('the library says which NetSuite connection lasts', () => {
  const [builtIn, connector] = ['netsuite', 'netsuite_ai'].map((slug) => INTEGRATION_LIBRARY.find((entry) => entry.slug === slug)!)
  assert.equal(builtIn!.availability, 'built_in')
  assert.match(builtIn!.description, /nobody has to sign in again/)
  assert.match(connector!.description, /every 30 days/)
  assert.match(connector!.authHint!, /never more than 720/)
})
