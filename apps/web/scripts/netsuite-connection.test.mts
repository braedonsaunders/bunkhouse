/**
 * The NetSuite connection's whole life — set up, used, renewed, warned about,
 * replaced — against a real, migrated PostgreSQL and a stand-in NetSuite.
 *
 * The database is half of what is under test: a certificate must be renewed
 * once however many copies of the app try, and must survive a copy that dies
 * half way. Runs only where BUNKHOUSE_TEST_DB_URL names a disposable database;
 * see db-claims.test.mts for how to make one.
 */
import assert from 'node:assert/strict'
import test, { after, beforeEach, mock } from 'node:test'
import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { ACCOUNT_ID, CLIENT_ID, FakeNetsuite, problem } from './fake-netsuite.mts'

const url = process.env.BUNKHOUSE_TEST_DB_URL
if (!url) throw new Error('BUNKHOUSE_TEST_DB_URL must name a disposable, migrated database. This suite refuses to guess at a target.')

// As the deployed app connects: a role that owns nothing, so tenant isolation applies to it.
const APP_ROLE = 'bunkhouse_netsuite_app'
const su = new pg.Client({ connectionString: url })
await su.connect()
await su.query(`
  do $$ begin
    if not exists (select 1 from pg_roles where rolname = '${APP_ROLE}') then create role ${APP_ROLE}; end if;
  end $$;
  grant usage on schema public to ${APP_ROLE};
  grant select, insert, update, delete on all tables in schema public to ${APP_ROLE};
  grant usage, select on all sequences in schema public to ${APP_ROLE};
`)
const appUrl = new URL(url)
appUrl.searchParams.set('options', `-c role=${APP_ROLE}`)
process.env.BUNKHOUSE_DB_URL = appUrl.toString()
process.env.BUNKHOUSE_SUPER_URL = url
process.env.APPKIT_SECRET ??= 'test-only-appkit-secret-at-least-thirty-two-characters'

const connection = await import('../src/lib/netsuite-connection')
const { connectIntegrationAbilities } = await import('../src/lib/agent-abilities')
const { systemsHousekeeping } = await import('../src/lib/mcp-health')
const { listMcpIntegrations, readMcpHealth, saveMcpIntegrations } = await import('../src/lib/mcp-integrations')
const { runHealthChecks } = await import('../src/lib/health')
const { netsuiteCredentialKey, netsuiteSetupKey } = await import('../src/db/schema')
const { db } = await import('../src/db/client')

connection.__setProofDelayForTests(1)
const DAY = 24 * 60 * 60_000
const ACTOR = null as unknown as string
const agent = { id: randomUUID(), roleSlug: null } as never

let tenantId: string
let netsuite: FakeNetsuite

beforeEach(async () => {
  tenantId = randomUUID()
  await su.query('insert into tenants (id, name, slug) values ($1, $2, $3)', [tenantId, 'Northstar', `netsuite-${tenantId}`])
  netsuite = new FakeNetsuite()
  connection.__useNetsuiteTransportForTests(netsuite.transport)
})

after(async () => {
  connection.__useNetsuiteTransportForTests(null)
  await db().pool.end()
  await db().superPool.end()
  await su.end()
})

async function stored(key: string) {
  const { rows } = await su.query('select value from tenant_settings where tenant_id = $1 and key = $2', [tenantId, key])
  return rows[0]?.value ?? null
}
const credential = () => stored(netsuiteCredentialKey('netsuite'))
async function rewrite(change: (value: Awaited<ReturnType<typeof stored>>) => void): Promise<void> {
  const value = await credential()
  change(value)
  await su.query('update tenant_settings set value = $3 where tenant_id = $1 and key = $2', [tenantId, netsuiteCredentialKey('netsuite'), JSON.stringify(value)])
}
/** Bring the end of the certificate close enough to matter. */
const expireIn = (days: number) => rewrite((value) => { value.current.validUntil = Date.now() + days * DAY })
const entry = async () => (await db().withTenantContext(tenantId, () => listMcpIntegrations(tenantId))).find((row) => row.slug === 'netsuite')!
const health = async () => (await db().withTenantContext(tenantId, () => readMcpHealth(tenantId))).netsuite
const audits = async () =>
  (await su.query('select action from audit_log where tenant_id = $1 order by created_at', [tenantId])).rows.map((row) => row.action as string)
const assembled = () => db().withTenantContext(tenantId, () => connectIntegrationAbilities(tenantId, agent))
const connectWith = (certificateId: string, changes: Record<string, string> = {}) =>
  connection.connectNetsuite({
    tenantId, actorUserId: ACTOR, slug: 'netsuite', label: 'NetSuite', category: 'money_adjacent',
    accountId: ACCOUNT_ID, clientId: CLIENT_ID, certificateId, ...changes,
  })
async function connect() {
  const setup = await connection.prepareNetsuiteSetup(tenantId, 'netsuite')
  return connectWith(netsuite.map(setup.certificatePem))
}

test('the suite runs as a role that tenant isolation applies to', async () => {
  const [row] = (await db().pool.query('select current_user as who')).rows as { who: string }[]
  assert.equal(row!.who, APP_ROLE)
})

test('the certificate waits for the operator, and its key is only ever stored sealed', async () => {
  const [first, second] = await Promise.all([
    connection.prepareNetsuiteSetup(tenantId, 'netsuite'),
    connection.prepareNetsuiteSetup(tenantId, 'netsuite'),
  ])
  assert.deepEqual(first, second, 'two windows show one certificate')
  assert.deepEqual(await connection.prepareNetsuiteSetup(tenantId, 'netsuite'), first, 'and so does coming back')
  assert.deepEqual(Object.keys(first).sort(), ['certificateId', 'certificatePem', 'validUntil'])
  const row = JSON.stringify(await stored(netsuiteSetupKey('netsuite')))
  assert.doesNotMatch(row, /PRIVATE KEY/)
  assert.match(row, /sealedPrivateKey/)
  assert.notEqual((await connection.prepareNetsuiteSetup(tenantId, 'netsuite', true)).certificateId, first.certificateId)
})

test('nothing is saved until NetSuite has accepted all of it', async () => {
  const setup = await connection.prepareNetsuiteSetup(tenantId, 'netsuite')
  await assert.rejects(connectWith(setup.certificateId), /did not accept the certificate/, 'not uploaded yet')
  await assert.rejects(connectWith('a-different-one'), /not the one expected/)
  netsuite.map(setup.certificatePem)
  netsuite.permissions.delete('REST Web Services')
  await assert.rejects(connectWith(setup.certificateId), /not allowed/)
  assert.equal(await credential(), null)
  assert.equal(await entry(), undefined)
  netsuite.permissions.add('REST Web Services')
  const connected = await connectWith(setup.certificateId)
  assert.equal(connected.renews, true)
  assert.deepEqual(connected.reach.hidden, ['employees'])
  assert.equal(await stored(netsuiteSetupKey('netsuite')), null, 'the setup is used up')
  assert.equal((await health())?.status, 'ok')
  assert.deepEqual(await audits(), ['connected'])
  assert.deepEqual((await credential()).signsInAs, { entityId: '77', entityName: 'Bunkhouse Agent', roleId: '1050', roleName: 'Bunkhouse role' })
})

test('it takes over from a sign-in connection, keeping who has it and what its tools are called', async () => {
  const assignment = { roles: ['bookkeeper'] } as never
  await db().withTenant(tenantId, () => saveMcpIntegrations(tenantId, [
    { slug: 'other', label: 'Other', url: 'https://x.example/mcp', category: 'record_write', assignment: { everyone: true } },
    { slug: 'netsuite', label: 'NetSuite', url: `https://${ACCOUNT_ID}.suitetalk.api.netsuite.com/services/mcp/v1/all`, category: 'money_adjacent', oauth: {} as never, assignment },
  ]))
  await connect()
  const rows = await db().withTenantContext(tenantId, () => listMcpIntegrations(tenantId))
  assert.deepEqual(rows.map((row) => row.slug).sort(), ['netsuite', 'other'])
  assert.deepEqual((await entry()).assignment, assignment)
  assert.equal((await entry()).oauth, undefined)
})

test('an agent’s run gets the tools, governed as chosen, with the token withheld from its output', async () => {
  await connect()
  const run = await assembled()
  assert.deepEqual(run.failures, [])
  const query = run.abilities.find((ability) => ability.name === 'netsuite_ns_runCustomSuiteQL')!
  assert.equal(query.category, 'money_adjacent')
  const result = (await query.tool.execute!({ sqlQuery: 'SELECT id FROM customer' } as never, { toolCallId: 't', messages: [] } as never)) as { isError: boolean }
  assert.equal(result.isError, false)
  assert.ok(run.secrets.some((secret) => netsuite.tokens.has(secret)), 'redaction knows the token')

  netsuite.certificates[0]!.revoked = true
  const failed = await assembled()
  assert.equal(failed.abilities.length, 11, 'a token still in hand is still used')
  connection.__useNetsuiteTransportForTests(netsuite.transport)
  const cut = await assembled()
  assert.equal(cut.abilities.length, 0)
  assert.match(cut.failures[0]!, /^NetSuite: NetSuite did not accept the certificate/)
})

test('many runs at once share one sign-in, and separate copies never spoil each other’s', async () => {
  await connect()
  connection.__useNetsuiteTransportForTests(netsuite.transport)
  const before = netsuite.count(/\/token$/)
  await Promise.all(Array.from({ length: 12 }, () => assembled()))
  assert.equal(netsuite.count(/\/token$/) - before, 1)
  // A second copy of the app: nothing in memory, same database.
  connection.__useNetsuiteTransportForTests(netsuite.transport)
  await assembled()
  assert.equal([...netsuite.tokens.values()].length, before + 2, 'both tokens stand')
})

test('ten years with nobody touching it: it renews itself, and is still signed in at the end', async () => {
  await connect()
  const start = Date.now()
  mock.timers.enable({ apis: ['Date'], now: start })
  try {
    // Only the worker's pass, once a fortnight. No agent ever uses it.
    for (let day = 14; day <= 3_650; day += 14) {
      mock.timers.setTime(start + day * DAY)
      const pass = await systemsHousekeeping(tenantId)
      assert.deepEqual(pass.failing, [], `day ${day}`)
      assert.equal((await health())?.warning, undefined, `day ${day}`)
    }
    assert.deepEqual((await assembled()).failures, [])
    // Two years less four months each time.
    assert.equal(netsuite.certificates.length, 6)
    assert.equal(netsuite.certificates.filter((certificate) => !certificate.revoked).length, 1, 'and it cleans up after itself')
  } finally {
    mock.timers.reset()
  }
})

test('the certificate is replaced months ahead, once, however many copies try', async () => {
  await connect()
  assert.deepEqual((await systemsHousekeeping(tenantId)).renewed, [], 'not while it has most of its life left')
  const old = (await credential()).current
  await expireIn(119)
  netsuite.latencyMs = 5
  const passes = await Promise.all(Array.from({ length: 6 }, () => systemsHousekeeping(tenantId)))
  assert.equal(passes.flatMap((pass) => pass.renewed).length, 1)
  assert.equal(passes.flatMap((pass) => pass.failing).length, 0)
  assert.equal(netsuite.certificates.length, 2, 'one new certificate, not six')

  const now = await credential()
  assert.notEqual(now.current.certificateId, old.certificateId)
  assert.notDeepEqual(now.current.sealedPrivateKey, old.sealedPrivateKey)
  assert.ok(now.current.validUntil > Date.now() + 700 * DAY)
  assert.equal(now.pending, undefined)
  assert.deepEqual([netsuite.certificates[1]!.role, netsuite.certificates[1]!.entity], ['1050', '77'], 'same user, same role')
  assert.equal(netsuite.certificates[0]!.revoked, false, 'work under way keeps its sign-in')
  assert.deepEqual((await assembled()).failures, [])
  assert.deepEqual(await audits(), ['connected', 'certificate_renewed'])

  await systemsHousekeeping(tenantId)
  assert.equal(netsuite.certificates[0]!.revoked, false)
  await rewrite((value) => { value.retiring.after = Date.now() - 1 })
  await systemsHousekeeping(tenantId)
  assert.deepEqual(netsuite.certificates.map((certificate) => certificate.revoked), [true, false], 'the old one is withdrawn a day later')
  assert.equal((await credential()).retiring, undefined)
  connection.__useNetsuiteTransportForTests(netsuite.transport)
  assert.deepEqual((await assembled()).failures, [])
})

test('a renewal cut off after the upload is picked up, not started again', async () => {
  await connect()
  await expireIn(100)
  netsuite.afterUpload = () => {
    netsuite.afterUpload = null
    throw new Error('socket hang up')
  }
  const cut = await connection.renewNetsuiteCertificate(tenantId, 'netsuite')
  assert.equal(cut.outcome, 'failed')
  assert.equal(netsuite.certificates.length, 2, 'NetSuite has it')
  const waiting = await credential()
  assert.equal(waiting.pending.certificateId, netsuite.certificates[1]!.id, 'and the key for it is still here')
  assert.deepEqual((await assembled()).failures, [], 'the connection never stopped')

  assert.equal((await connection.renewNetsuiteCertificate(tenantId, 'netsuite')).outcome, 'not_due', 'not hammered')
  await rewrite((value) => { value.renewal.attemptedAt = 0 })
  assert.equal((await connection.renewNetsuiteCertificate(tenantId, 'netsuite')).outcome, 'renewed')
  assert.equal(netsuite.certificates.length, 2, 'the same certificate, finished')
  assert.equal((await credential()).current.certificateId, netsuite.certificates[1]!.id)
})

test('a copy that dies mid-renewal is taken over when its lease ends', async () => {
  await connect()
  await expireIn(100)
  await rewrite((value) => { value.pending = { ...value.current, claim: 'gone', leaseUntil: Date.now() + 60_000 } })
  assert.equal((await connection.renewNetsuiteCertificate(tenantId, 'netsuite')).outcome, 'underway')
  await rewrite((value) => { delete value.pending })
  const setup = await connection.prepareNetsuiteSetup(tenantId, 'spare')
  const spare = await stored(netsuiteSetupKey('spare'))
  await rewrite((value) => { value.pending = { ...spare, claim: 'gone', leaseUntil: Date.now() - 1 } })
  assert.equal((await connection.renewNetsuiteCertificate(tenantId, 'netsuite')).outcome, 'renewed')
  assert.equal((await credential()).current.certificateId, setup.certificateId)
})

test('a new certificate that does not work is thrown away and the old one kept', async () => {
  await connect()
  const old = (await credential()).current.certificateId
  await expireIn(100)
  netsuite.afterUpload = () => { netsuite.certificates[1]!.pem = netsuite.certificates[0]!.pem }
  const failed = await connection.renewNetsuiteCertificate(tenantId, 'netsuite')
  assert.equal(failed.outcome, 'failed')
  const now = await credential()
  assert.equal(now.current.certificateId, old)
  assert.equal(now.pending, undefined)
  assert.equal(netsuite.certificates[1]!.revoked, true)
  assert.deepEqual((await assembled()).failures, [])
})

test('a role that cannot renew is reported at once, warned about 60 days out, and heals when fixed', async () => {
  netsuite.permissions.delete('Manage own OAuth 2.0 Client Credentials certificates')
  const connected = await connect()
  assert.equal(connected.renews, false)
  assert.match(connected.problem!, /Manage Own OAuth 2\.0 Client Credentials Certificates/)
  assert.equal((await health())?.warning, undefined, 'nothing to worry about for two years')

  const stale = () => su.query(`update tenant_settings set value = jsonb_set(value, '{netsuite,checkedAt}', '0') where tenant_id = $1 and key = 'integrations.mcp.health'`, [tenantId])
  await expireIn(61)
  await stale()
  await systemsHousekeeping(tenantId)
  assert.equal((await health())?.warning, undefined)
  await expireIn(59.5)
  await stale()
  const pass = await systemsHousekeeping(tenantId)
  assert.deepEqual(pass.failing, [], 'it still works')
  const warned = await health()
  assert.equal(warned?.status, 'ok')
  assert.match(warned!.warning!, /in 59 days, and has not been renewed\. .*Manage Own OAuth 2\.0/)
  const systems = (await runHealthChecks(tenantId)).find((check) => check.key === 'systems')!
  assert.equal(systems.status, 'warn')
  assert.match(systems.detail, /^NetSuite: The NetSuite certificate runs out on/)

  netsuite.permissions.add('Manage own OAuth 2.0 Client Credentials certificates')
  await rewrite((value) => { value.renewal.attemptedAt = 0 })
  await stale()
  assert.deepEqual((await systemsHousekeeping(tenantId)).renewed, ['NetSuite'])
  assert.equal((await health())?.warning, undefined)
})

test('the health check says what is wrong, and a passing fault does not look like a broken setup', async () => {
  await connect()
  const row = await entry()
  await assert.rejects(async () => {
    netsuite.intercept = (request) => (request.url.includes('/suiteql') ? problem(500, 'An unexpected error occurred.', 'UNEXPECTED_ERROR') : null)
    await connection.probeNetsuite(tenantId, row)
  }, /fault of its own/)
  netsuite.intercept = null
  await rewrite((value) => { value.renewal.checkedAt = 0 })
  netsuite.intercept = (request) => (request.url.includes('restlets') ? problem(503, 'Down.', 'UNEXPECTED_ERROR') : null)
  await connection.maintainNetsuiteConnection(tenantId, row)
  assert.equal((await credential()).renewal.status, 'ready')
  netsuite.intercept = null
  await expireIn(-1)
  netsuite.certificates[0]!.revoked = true
  connection.__useNetsuiteTransportForTests(netsuite.transport)
  await assert.rejects(connection.probeNetsuite(tenantId, row), /certificate ran out on/)
})

test('disconnecting forgets the key, and a renewal in progress does not bring it back', async () => {
  await connect()
  let release!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  netsuite.intercept = async (request) => {
    if (request.method === 'POST' && request.url.endsWith('/certificates')) await gate
    return null
  }
  const renewing = connection.renewNetsuiteCertificate(tenantId, 'netsuite', { force: true })
  while (netsuite.count(/POST .*\/certificates$/) === 0) await new Promise((resolve) => setTimeout(resolve, 5))
  await db().withTenant(tenantId, () => connection.forgetNetsuiteCredential(tenantId, 'netsuite'))
  release()
  assert.equal((await renewing).outcome, 'gone')
  assert.equal(await credential(), null)
})

test('one company never sees another’s connection', async () => {
  await connect()
  const other = randomUUID()
  await su.query('insert into tenants (id, name, slug) values ($1, $2, $3)', [other, 'Other', `netsuite-${other}`])
  assert.equal((await connection.readNetsuiteConnectionViews(other, ['netsuite'])).size, 0)
  const view = (await connection.readNetsuiteConnectionViews(tenantId, ['netsuite'])).get('netsuite')!
  assert.doesNotMatch(JSON.stringify(view), /sealed|ciphertext|PRIVATE/)
  assert.equal(view.audit.length, 1)
})
