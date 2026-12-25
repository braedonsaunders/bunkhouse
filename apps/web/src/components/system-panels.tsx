'use client'

import * as React from 'react'
import { Badge, Button, Input, Label } from '@braedonsaunders/appkit-ui'
import type { McpSystemHealth, ResourceAssignment } from '../db/schema'
import { listSystemToolsAction, setSystemAssignmentAction, type SystemTool } from '../app/resources/system-actions'
import { AssignmentFields, type AssignOption } from './procedures-view'

/** The parts of a system's drawer that read the same however the system is connected. */

/**
 * How long ago, in the coarsest unit that still says something useful. An
 * operator reading a status column wants "is this current" and nothing finer.
 */
export function sinceLabel(at: number): string {
  const seconds = Math.max(0, Math.round((Date.now() - at) / 1000))
  if (seconds < 90) return 'just now'
  const minutes = Math.round(seconds / 60)
  if (minutes < 60) return `${minutes}m ago`
  const hours = Math.round(minutes / 60)
  if (hours < 48) return `${hours}h ago`
  return `${Math.round(hours / 24)}d ago`
}

export const CATEGORY_OPTIONS = [
  { value: 'record_write', label: 'Record writes' },
  { value: 'money_adjacent', label: 'Money-adjacent' },
  { value: 'file_write', label: 'File writes' },
  { value: 'external_email', label: 'External email' },
  { value: 'internal_email', label: 'Internal email' },
  { value: 'sandbox', label: 'Sandbox machine' },
  { value: 'desktop', label: 'Desktop screen' },
  { value: 'shared_folder', label: 'Shared folder' },
  { value: 'background_job', label: 'Background jobs' },
  { value: 'phone_call', label: 'Phone calls' },
]

export const categoryLabel = (value: string) => CATEGORY_OPTIONS.find((c) => c.value === value)?.label ?? value

/**
 * Keep browsers and password managers out of these fields. A text input beside
 * a password input is a sign-in form as far as Chrome is concerned, so it
 * offers saved website credentials for a provider's Client ID — which is not a
 * username, is not secret in the same way, and is never what the operator
 * wants pasted there. `new-password` is what actually suppresses the offer;
 * `off` alone is widely ignored. The data attributes ask 1Password and
 * LastPass to stand down too.
 */
export const NO_AUTOFILL = {
  autoComplete: 'off',
  autoCorrect: 'off',
  autoCapitalize: 'off',
  spellCheck: false,
  'data-1p-ignore': true,
  'data-lpignore': 'true',
  'data-form-type': 'other',
} as const

/** Which agents carry a system in their toolbox. */
export function SystemAssignment({
  slug,
  assignment,
  roleOptions,
  agentOptions,
}: {
  slug: string
  assignment: ResourceAssignment
  roleOptions: AssignOption[]
  agentOptions: AssignOption[]
}) {
  const [notice, setNotice] = React.useState<string | null>(null)
  const [error, setError] = React.useState<string | null>(null)
  return (
    <form
      action={async (form) => {
        form.set('slug', slug)
        setNotice(null)
        setError(null)
        try {
          await setSystemAssignmentAction(form)
          setNotice('Saved — the agents this applies to pick it up on their next run.')
        } catch (err) {
          setError(err instanceof Error ? err.message : String(err))
        }
      }}
      className="space-y-3"
    >
      <div className="space-y-2">
        <Label>Which agents work in this system</Label>
        <AssignmentFields roleOptions={roleOptions} agentOptions={agentOptions} current={assignment} />
      </div>
      <Button type="submit" variant="outline" size="sm">
        Save assignment
      </Button>
      <p className="text-xs text-fg-muted">
        An agent this does not apply to never sees the system&apos;s tools — the connection is not made for it at all.
      </p>
      {notice ? <p className="text-sm text-fg-muted">{notice}</p> : null}
      {error ? <p className="text-sm text-danger">{error}</p> : null}
    </form>
  )
}

/** Whether a system answered when it was last asked, and what is wrong when it did not. */
export function SystemHealth({ health }: { health: McpSystemHealth }) {
  const ok = health.status === 'ok'
  const offered =
    ok && typeof health.toolCount === 'number'
      ? ` — ${health.toolCount} tool${health.toolCount === 1 ? '' : 's'} offered`
      : ''
  return (
    <div className="rounded-md border border-border bg-surface p-3">
      <p className="flex flex-wrap items-center gap-2 text-sm">
        <Badge variant={ok ? 'default' : 'destructive'}>{ok ? 'answering' : 'not answering'}</Badge>
        <span className="text-fg-muted">{`Last checked ${sinceLabel(health.checkedAt)}${offered}`}</span>
      </p>
      {health.error ? <p className="mt-1 text-sm text-danger">{health.error}</p> : null}
      {health.warning ? <p className="mt-1 text-sm text-danger">{health.warning}</p> : null}
      {ok ? null : (
        <p className="mt-1 text-xs text-fg-muted">
          Your agents hit the same failure. Until it answers, this system contributes nothing to their toolbox — the
          rest of their work carries on unaffected.
        </p>
      )}
    </div>
  )
}

/**
 * What this system actually exposes, read from the server when the operator
 * asks rather than from anything cached at connect time. Two things are worth
 * seeing here: the tools themselves — an agent's toolbox is otherwise invisible
 * until it uses one — and whether the connection still answers at all, which is
 * the same question and gets the same round trip.
 */
export function SystemTools({ slug, category }: { slug: string; category: string }) {
  const [state, setState] = React.useState<
    { kind: 'loading' } | { kind: 'ready'; tools: SystemTool[] } | { kind: 'failed'; message: string }
  >({ kind: 'loading' })
  const [query, setQuery] = React.useState('')

  const fetchTools = React.useCallback(
    () =>
      listSystemToolsAction(slug).then((result) =>
        setState(result.ok ? { kind: 'ready', tools: result.tools } : { kind: 'failed', message: result.message }),
      ),
    [slug],
  )

  // The effect only fetches; state already starts as loading, so there is
  // nothing to set synchronously on the way in.
  React.useEffect(() => {
    void fetchTools()
  }, [fetchTools])

  const reload = () => {
    setState({ kind: 'loading' })
    void fetchTools()
  }

  if (state.kind === 'loading') {
    return <p className="text-sm text-fg-muted">Asking {slug} what it offers…</p>
  }

  if (state.kind === 'failed') {
    return (
      <div className="space-y-3">
        <p className="text-sm text-danger">{state.message}</p>
        <p className="text-xs text-fg-muted">
          Your agents would hit the same failure. Until it answers, this system contributes nothing to their toolbox —
          the rest of their work carries on unaffected.
        </p>
        <Button variant="outline" size="sm" onClick={reload}>
          Try again
        </Button>
      </div>
    )
  }

  if (state.tools.length === 0) {
    return <p className="text-sm text-fg-muted">This system connected but offers no tools.</p>
  }

  const needle = query.trim().toLowerCase()
  const shown = needle
    ? state.tools.filter((tool) => `${tool.name} ${tool.description}`.toLowerCase().includes(needle))
    : state.tools

  // One string rather than text interleaved with expressions: JSX drops
  // whitespace that sits next to an expression across a line break, and a
  // sentence should not depend on where a formatter decided to wrap.
  const summary = needle
    ? `${shown.length} of ${state.tools.length} tools match.`
    : `${state.tools.length} ${state.tools.length === 1 ? 'tool' : 'tools'} in every agent's toolbox, each governed as`

  return (
    <div className="space-y-3">
      <p className="text-sm text-fg-muted">
        {summary}
        {needle ? null : (
          <>
            {' '}
            <Badge variant="secondary">{categoryLabel(category)}</Badge> by the autonomy dial.
          </>
        )}
      </p>

      <Input
        value={query}
        onChange={(event) => setQuery(event.target.value)}
        placeholder="Search tools…"
        aria-label="Search tools"
        {...NO_AUTOFILL}
      />

      {shown.length === 0 ? (
        <p className="text-sm text-fg-muted">No tool matches “{query.trim()}”.</p>
      ) : (
        <ul className="divide-y divide-border rounded-lg border border-border">
          {shown.map((tool) => (
            <li key={tool.name} className="px-3 py-2">
              <p className="font-mono text-xs text-primary">{tool.name}</p>
              {tool.description ? <p className="mt-0.5 text-sm text-fg-muted">{tool.description}</p> : null}
            </li>
          ))}
        </ul>
      )}

      <Button variant="outline" size="sm" onClick={reload}>
        Refresh
      </Button>
    </div>
  )
}
