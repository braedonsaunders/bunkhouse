'use client'

import * as React from 'react'
import {
  Badge,
  Button,
  Drawer,
  Input,
  Label,
  PagedTable,
  Select,
  SubtabNav,
  Textarea,
  type PagedColumn,
} from '@braedonsaunders/appkit-ui'
import type { NetsuiteConnected, NetsuiteConnectionView, NetsuiteSetupView } from '../lib/netsuite-connection'
import {
  connectNetsuiteAction,
  prepareNetsuiteSetupAction,
  removeMcpIntegrationAction,
  renewNetsuiteCertificateAction,
  updateNetsuiteConnectionAction,
} from '../app/resources/system-actions'
import type { AssignOption } from './procedures-view'
import { CATEGORY_OPTIONS, NO_AUTOFILL, SystemAssignment, SystemHealth, SystemTools } from './system-panels'
import type { McpSystemRowView } from './systems-view'

/**
 * The built-in NetSuite connection. It has a drawer of its own because setting
 * it up is mostly work in NetSuite: the screen's job is to say exactly what to
 * click there, hand over the certificate, and prove the result.
 */

/** A connection to NetSuite's hosted connector, signed in as a person. */
export function isNetsuiteSignIn(row: McpSystemRowView): boolean {
  if (row.netsuite || !row.isOauth) return false
  try {
    return new URL(row.url).hostname.endsWith('.suitetalk.api.netsuite.com')
  } catch {
    return false
  }
}

const dateLabel = (at: number) =>
  new Date(at).toLocaleDateString('en-US', { timeZone: 'UTC', year: 'numeric', month: 'long', day: 'numeric' })

/** The account ID as NetSuite writes it, from the address of an existing connection. */
function accountFromUrl(url: string): string {
  try {
    return (new URL(url).hostname.split('.')[0] ?? '').toUpperCase().replace('-', '_')
  } catch {
    return ''
  }
}

export function NetsuiteDrawer({
  slug,
  entry,
  replacing,
  roleOptions,
  agentOptions,
  onClose,
}: {
  slug: string
  /** The saved connection, or null while it is being set up for the first time. */
  entry: McpSystemRowView | null
  /** The sign-in connection this one takes over from. */
  replacing: McpSystemRowView | null
  roleOptions: AssignOption[]
  agentOptions: AssignOption[]
  onClose: () => void
}) {
  const [tab, setTab] = React.useState('connection')
  const [settingUp, setSettingUp] = React.useState(entry === null)
  const view = entry?.netsuite

  return (
    <Drawer
      open
      onClose={onClose}
      title={entry && !settingUp ? entry.label : 'Connect NetSuite'}
      description={
        settingUp
          ? 'Set up once in NetSuite, then it stays connected. Bunkhouse signs in with a certificate it makes and renews itself, so nobody has to sign in again.'
          : 'Signed in with a certificate. Every tool is governed by the autonomy dial under the action category you choose.'
      }
      size="lg"
    >
      {settingUp || !entry || !view ? (
        <NetsuiteSetup
          slug={slug}
          entry={entry}
          replacing={replacing}
          onFinished={onClose}
          {...(entry ? { onCancel: () => setSettingUp(false) } : {})}
        />
      ) : (
        <div className="space-y-4">
          <SubtabNav
            ariaLabel="NetSuite sections"
            className="mb-2"
            active={tab}
            onSelect={setTab}
            tabs={[
              { key: 'connection', label: 'Connection' },
              { key: 'applies', label: 'Applies to' },
              { key: 'tools', label: 'Tools' },
              { key: 'history', label: 'History' },
            ]}
          />
          {tab === 'connection' ? (
            <NetsuiteStatus entry={entry} view={view} onSetUpAgain={() => setSettingUp(true)} onDisconnected={onClose} />
          ) : null}
          {tab === 'applies' ? (
            <SystemAssignment slug={entry.slug} assignment={entry.assignment} roleOptions={roleOptions} agentOptions={agentOptions} />
          ) : null}
          {tab === 'tools' ? <SystemTools slug={entry.slug} category={entry.category} /> : null}
          {tab === 'history' ? <NetsuiteHistory events={view.audit} /> : null}
        </div>
      )}
    </Drawer>
  )
}

function CategoryField({ value, onChange }: { value: string; onChange: (value: string) => void }) {
  return (
    <div className="space-y-1">
      <Label htmlFor="netsuite-category">Governed as</Label>
      <Select id="netsuite-category" value={value} onChange={(event) => onChange(event.target.value)}>
        {CATEGORY_OPTIONS.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </Select>
      <p className="text-xs text-fg-muted">The autonomy dial governs everything agents do in NetSuite under this category.</p>
    </div>
  )
}

/** A saved connection: whether it works, how long its certificate has, and the few things that can be changed. */
function NetsuiteStatus({
  entry,
  view,
  onSetUpAgain,
  onDisconnected,
}: {
  entry: McpSystemRowView
  view: NetsuiteConnectionView
  onSetUpAgain: () => void
  onDisconnected: () => void
}) {
  const [label, setLabel] = React.useState(entry.label)
  const [category, setCategory] = React.useState(entry.category)
  const [notice, setNotice] = React.useState<string | null>(null)
  const [error, setError] = React.useState<string | null>(null)
  const [busy, startBusy] = React.useTransition()

  const act = (work: () => Promise<{ ok: true; notice: string } | { ok: false; message: string }>) =>
    startBusy(async () => {
      setNotice(null)
      setError(null)
      const result = await work()
      if (result.ok) setNotice(result.notice)
      else setError(result.message)
    })

  const facts: [string, string][] = [
    ['Account', view.accountId],
    ['Signs in as', view.signsInAs ? `${view.signsInAs.user} — ${view.signsInAs.role}` : 'Not reported by NetSuite'],
    ['Certificate good until', dateLabel(view.validUntil)],
    ['Last renewed', view.renewal.renewedAt ? dateLabel(view.renewal.renewedAt) : 'Not yet'],
    ['Client ID', view.clientId],
    ['Certificate ID', view.certificateId],
  ]

  return (
    <div className="space-y-5">
      {entry.health ? <SystemHealth health={entry.health} /> : null}

      <dl className="grid gap-4 text-sm sm:grid-cols-2">
        {facts.map(([term, value]) => (
          <div key={term} className="min-w-0">
            <dt className="text-xs text-fg-muted">{term}</dt>
            <dd className="mt-1 break-all">{value}</dd>
          </div>
        ))}
      </dl>

      <div className="space-y-2 rounded-md border border-border bg-surface p-3">
        <p className="flex flex-wrap items-center gap-2 text-sm">
          <Badge variant={view.renewal.status === 'ready' ? 'default' : 'destructive'}>
            {view.renewal.status === 'ready' ? 'renews itself' : 'cannot renew itself'}
          </Badge>
          <span className="text-fg-muted">
            {view.renewal.status === 'ready'
              ? `The next renewal is around ${dateLabel(view.renewal.dueAt)}. Nobody has to do anything.`
              : `Works until ${dateLabel(view.validUntil)}. Fix this before then and it renews by itself.`}
          </span>
        </p>
        {view.renewal.problem ? <p className="text-sm text-danger">{view.renewal.problem}</p> : null}
        <Button
          variant="outline"
          size="sm"
          disabled={busy}
          onClick={() =>
            act(async () => {
              const renewed = await renewNetsuiteCertificateAction(entry.slug)
              return renewed.ok ? { ok: true, notice: `Renewed. The new certificate is good until ${dateLabel(renewed.validUntil)}.` } : renewed
            })
          }
        >
          {busy ? 'Working…' : 'Renew now'}
        </Button>
      </div>

      <div className="grid gap-3 sm:grid-cols-2">
        <div className="space-y-1">
          <Label htmlFor="netsuite-label">Name</Label>
          <Input id="netsuite-label" value={label} onChange={(event) => setLabel(event.target.value)} />
        </div>
        <CategoryField value={category} onChange={setCategory} />
      </div>

      <div className="flex flex-wrap items-center gap-3">
        <Button
          disabled={busy || !label.trim() || (label === entry.label && category === entry.category)}
          onClick={() =>
            act(async () => {
              const saved = await updateNetsuiteConnectionAction({ slug: entry.slug, label, category })
              return saved.ok ? { ok: true, notice: 'Saved.' } : saved
            })
          }
        >
          Save
        </Button>
        <Button variant="outline" disabled={busy} onClick={onSetUpAgain}>
          Set up again
        </Button>
        <Button
          variant="destructive"
          disabled={busy}
          onClick={() =>
            startBusy(async () => {
              const form = new FormData()
              form.set('slug', entry.slug)
              await removeMcpIntegrationAction(form)
              onDisconnected()
            })
          }
        >
          Disconnect
        </Button>
      </div>
      {notice ? <p className="text-sm text-fg-muted">{notice}</p> : null}
      {error ? <p className="text-sm text-danger">{error}</p> : null}
    </div>
  )
}

const HISTORY_COLUMNS: PagedColumn<NetsuiteConnectionView['audit'][number]>[] = [
  { key: 'at', header: 'When', sortValue: (row) => row.at, cell: (row) => <span className="whitespace-nowrap">{dateLabel(row.at)}</span> },
  { key: 'summary', header: 'What happened', search: (row) => row.summary, cell: (row) => row.summary },
]

function NetsuiteHistory({ events }: { events: NetsuiteConnectionView['audit'] }) {
  return (
    <PagedTable
      columns={HISTORY_COLUMNS}
      rows={events}
      rowKey={(row) => row.id}
      defaultSort={{ key: 'at', dir: 'desc' }}
      empty={<p className="text-sm text-fg-muted">Nothing has been recorded yet.</p>}
    />
  )
}

/** A place in NetSuite's menus, or the exact name of something on its screens. */
const Said = ({ children }: { children: React.ReactNode }) => <span className="font-medium text-fg">{children}</span>

function Step({ number, title, children }: { number: number; title: string; children: React.ReactNode }) {
  return (
    <li className="flex gap-3">
      <span className="mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-full border border-border text-xs tabular-nums text-fg-muted">
        {number}
      </span>
      <div className="min-w-0 flex-1 space-y-2">
        <p className="text-sm font-medium text-primary">{title}</p>
        <div className="space-y-2 text-sm text-fg-muted">{children}</div>
      </div>
    </li>
  )
}

function NetsuiteSetup({
  slug,
  entry,
  replacing,
  onFinished,
  onCancel,
}: {
  slug: string
  entry: McpSystemRowView | null
  replacing: McpSystemRowView | null
  onFinished: () => void
  onCancel?: () => void
}) {
  const before = entry ?? replacing
  const [label, setLabel] = React.useState(before?.label ?? 'NetSuite')
  const [category, setCategory] = React.useState(before?.category ?? 'money_adjacent')
  const [accountId, setAccountId] = React.useState(entry?.netsuite?.accountId ?? (replacing ? accountFromUrl(replacing.url) : ''))
  const [clientId, setClientId] = React.useState(entry?.netsuite?.clientId ?? '')
  const [certificateId, setCertificateId] = React.useState('')
  const [setup, setSetup] = React.useState<NetsuiteSetupView | null>(null)
  const [connected, setConnected] = React.useState<NetsuiteConnected | null>(null)
  const [error, setError] = React.useState<string | null>(null)
  const [busy, startBusy] = React.useTransition()

  const load = React.useCallback(
    (fresh: boolean) =>
      prepareNetsuiteSetupAction({ slug, fresh }).then((result) => {
        if (!result.ok) return setError(result.message)
        setSetup(result.setup)
        setCertificateId(result.setup.certificateId)
      }),
    [slug],
  )
  React.useEffect(() => {
    void load(false)
  }, [load])

  const download = () => {
    if (!setup) return
    const url = URL.createObjectURL(new Blob([setup.certificatePem], { type: 'application/x-pem-file' }))
    const link = document.createElement('a')
    link.href = url
    link.download = 'bunkhouse-netsuite.pem'
    link.click()
    URL.revokeObjectURL(url)
  }

  if (connected) return <NetsuiteResult connected={connected} onDone={onFinished} />

  return (
    <div className="space-y-6">
      {replacing ? (
        <div className="space-y-1 rounded-md border border-border bg-surface p-3">
          <p className="text-sm text-fg">{`This replaces ${replacing.label}, which has to be signed in again at least every 30 days.`}</p>
          <p className="text-xs text-fg-muted">
            Agents keep the same tools under the same names, and nothing changes until the new connection has been
            tested. NetSuite does not offer its report runner this way: agents get those figures with queries and saved
            searches. If you need the report runner itself, add NetSuite AI Connector from the library as well.
          </p>
        </div>
      ) : null}

      <p className="text-sm text-fg-muted">
        You need to be signed in to NetSuite as an Administrator. If you close this window and come back, the certificate
        is still the same one; what you typed is not kept.
      </p>

      <ol className="space-y-6">
        <Step number={1} title="Turn on the features">
          <p>
            Go to <Said>Setup → Company → Enable Features</Said>. On the <Said>SuiteCloud</Said> tab, tick{' '}
            <Said>REST Web Services</Said> and <Said>OAuth 2.0</Said>. On the <Said>Analytics</Said> tab, tick{' '}
            <Said>SuiteAnalytics Workbook</Said>. Save. Skip any that are already ticked.
          </p>
        </Step>

        <Step number={2} title="Create the integration record">
          <p>
            Go to <Said>Setup → Integration → Manage Integrations → New</Said>. Name it Bunkhouse and leave State as{' '}
            <Said>Enabled</Said>. On the <Said>Authentication</Said> tab, under OAuth 2.0, tick{' '}
            <Said>Client Credentials (Machine to Machine) Grant</Said> and <Said>REST Web Services</Said>. Clear every
            other box on the tab, then save.
          </p>
          <p>
            This must be a new record: one used for the NetSuite AI Connector cannot be used here as well. NetSuite now
            shows a Client ID, once. Paste it here, and keep a copy until you finish. The client secret is not needed.
          </p>
          <div className="space-y-1">
            <Label htmlFor="netsuite-client-id">Client ID</Label>
            <Input
              id="netsuite-client-id"
              value={clientId}
              onChange={(event) => setClientId(event.target.value)}
              placeholder="64 letters and numbers"
              {...NO_AUTOFILL}
            />
          </div>
        </Step>

        <Step number={3} title="Prepare the role">
          <p>
            Go to <Said>Setup → Users/Roles → Manage Roles</Said>. Edit the custom role your agents should have, or make
            a new one. Do not use Administrator. On <Said>Permissions → Setup</Said>, add these, each at the
            highest level offered:
          </p>
          <ul className="list-disc space-y-1 pl-5">
            <li>
              <Said>REST Web Services</Said>
            </li>
            <li>
              <Said>Log in using OAuth 2.0 Access Tokens</Said>
            </li>
            <li>
              <Said>Manage Own OAuth 2.0 Client Credentials Certificates</Said> — this is what lets the connection renew
              itself
            </li>
          </ul>
          <p>
            On <Said>Permissions → Reports</Said>, add <Said>SuiteAnalytics Workbook</Said> at level Edit. On{' '}
            <Said>Permissions → Lists</Said>, add <Said>Perform Search</Said>. Then add whatever agents should be able to
            see or change, such as customers, vendors, items and transactions. They can reach nothing this role cannot.
          </p>
          <p>
            Save, then give the role to the employee record agents will act as: open the employee, go to{' '}
            <Said>Access → Roles</Said>, add the role and save.
          </p>
        </Step>

        <Step number={4} title="Upload the certificate">
          <p>Download this certificate. It is safe to share; the private key stays here, sealed.</p>
          <Textarea
            value={setup?.certificatePem ?? 'Making a certificate…'}
            readOnly
            rows={4}
            aria-label="Certificate to upload to NetSuite"
            className="font-mono text-xs"
            onFocus={(event) => event.currentTarget.select()}
          />
          <div className="flex flex-wrap items-center gap-2">
            <Button size="sm" onClick={download} disabled={!setup}>
              Download certificate
            </Button>
            <Button variant="outline" size="sm" disabled={!setup || busy} onClick={() => startBusy(() => load(true))}>
              Make a different one
            </Button>
          </div>
          <p>
            In NetSuite, go to{' '}
            <Said>Setup → Integration → Manage Authentication → OAuth 2.0 Client Credentials (M2M) Setup</Said> and click{' '}
            <Said>Create New</Said>. Choose the employee as <Said>Entity</Said>, then the <Said>Role</Said> from step 3
            and the <Said>Application</Said> from step 2. Choose the downloaded file as the certificate and save.
          </p>
          <div className="space-y-1">
            <Label htmlFor="netsuite-certificate-id">Certificate ID</Label>
            <Input
              id="netsuite-certificate-id"
              value={certificateId}
              onChange={(event) => setCertificateId(event.target.value)}
              {...NO_AUTOFILL}
            />
            <p className="text-xs">Filled in for you. It should match the Certificate ID NetSuite now lists on that page.</p>
          </div>
        </Step>

        <Step number={5} title="Connect">
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1">
              <Label htmlFor="netsuite-account-id">Account ID</Label>
              <Input
                id="netsuite-account-id"
                value={accountId}
                onChange={(event) => setAccountId(event.target.value)}
                placeholder="1234567 or 1234567_SB1"
                {...NO_AUTOFILL}
              />
              <p className="text-xs">On Setup → Company → Company Information.</p>
            </div>
            <div className="space-y-1">
              <Label htmlFor="netsuite-name">Name</Label>
              <Input id="netsuite-name" value={label} onChange={(event) => setLabel(event.target.value)} />
            </div>
            <CategoryField value={category} onChange={setCategory} />
          </div>
        </Step>
      </ol>

      <div className="flex flex-wrap items-center gap-3">
        <Button
          disabled={busy || !setup || !label.trim() || !accountId.trim() || !clientId.trim()}
          onClick={() =>
            startBusy(async () => {
              setError(null)
              const result = await connectNetsuiteAction({ slug, label, category, accountId, clientId, certificateId })
              if (result.ok) setConnected(result.connected)
              else setError(result.message)
            })
          }
        >
          {busy ? 'Testing…' : 'Test & save'}
        </Button>
        {onCancel ? (
          <Button variant="outline" disabled={busy} onClick={onCancel}>
            Cancel
          </Button>
        ) : null}
        {error ? <p className="w-full text-sm text-danger">{error}</p> : null}
      </div>
    </div>
  )
}

/** What was proved, said once while NetSuite is still open and a missing permission is easy to add. */
function NetsuiteResult({ connected, onDone }: { connected: NetsuiteConnected; onDone: () => void }) {
  return (
    <div className="space-y-4">
      <p className="flex flex-wrap items-center gap-2 text-sm">
        <Badge>connected</Badge>
        <span className="text-fg-muted">{`NetSuite answered. Agents have ${connected.toolCount} tools from their next run.`}</span>
      </p>
      <dl className="grid gap-4 text-sm">
        <div>
          <dt className="text-xs text-fg-muted">The role can see</dt>
          <dd className="mt-1">{connected.reach.readable.join(', ') || 'None of the usual records'}</dd>
        </div>
        {connected.reach.hidden.length > 0 ? (
          <div>
            <dt className="text-xs text-fg-muted">The role cannot see</dt>
            <dd className="mt-1">{`${connected.reach.hidden.join(', ')}. If agents need these, add them to the role in NetSuite; nothing has to change here.`}</dd>
          </div>
        ) : null}
        <div>
          <dt className="text-xs text-fg-muted">Renewal</dt>
          <dd className={connected.renews ? 'mt-1' : 'mt-1 text-danger'}>
            {connected.renews ? 'The connection renews its own certificate. Nobody has to sign in again.' : connected.problem}
          </dd>
        </div>
      </dl>
      <Button onClick={onDone}>Done</Button>
    </div>
  )
}
