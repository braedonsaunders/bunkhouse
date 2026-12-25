import 'server-only'
import { and, eq, inArray, isNull, sql } from 'drizzle-orm'
import { z } from 'zod'
import { unsealSecret } from '@braedonsaunders/appkit-crypto'
import { auditLog } from '@braedonsaunders/appkit-db'
import {
  connectMcpServers,
  defineAbility,
  httpSystemDefinitionSchema,
  type Ability,
  type ActionCategory,
  type GovernanceState,
} from '@bunkhouse/runtime'
import { assignments, duties, memories, people, runs, type AssignmentSource, type McpIntegrationEntry } from '../db/schema'
import { db } from '../db/client'
import { agentBinding, bindsToAgent, type AgentBinding } from './assignment'
import { findColleague, postToColleague } from './colleague-post'
import { loadInternalAddressTest, type InternalAddressTest } from './internal-addresses'
import { listMcpIntegrations } from './mcp-integrations'
import { mcpM2mHeaders, mcpOauthHeaders } from './mcp-oauth'
import { connectNetsuiteAbilities } from './netsuite-connection'
import { authoredSystemAbilities, listAuthoredSystems, proposeAuthoredSystem } from './authored-systems'
import { requestSystemCredential } from './system-credential-requests'
import { sendNewMail } from './mailbox'
import { createNote, retrieveNotes, supersedeNote } from './memory'
import { firstOccurrence, gapMinutes, scheduledRunLimit } from './duties'
import { readWebpage, webSearch } from './research'
import { documentAbilities } from './documents'
import { templateAbilities } from './document-templates'
import { workspaceAbilities } from './workspace'
import { deskAbilities, deskSupported } from './desk'
import { resolveDeskFeatures } from './desk-policy'
import { toolAbilities } from './tools'
import { sendSms, smsConfigured } from './sms'
import { chatAbilities } from './chat-bridge'
import { outboundCallAbilities } from './outbound-call'
import { browserAbilities } from './browser-use'
import { meetingAbilities } from './meetings'
import { closeRemoteWork, controlRemoteComputer, listRemoteComputers, openRemoteWork, runRemoteCommand } from './remote-computers'

/**
 * The one place an agent's working abilities are assembled — email runs, duty
 * runs, and live voice calls all draw from here, so an agent can do the same
 * work wherever you reach it. Governance (the autonomy dial, approvals) wraps
 * these at the call site; abilities carry only their action category.
 */

type PersonRow = typeof people.$inferSelect


/** Ceilings on what an agent may book for itself — see `schedule_task`. */
const MAX_SELF_SCHEDULED_DUTIES = 25
/**
 * The closest repeat an agent may book for itself: the platform's actual
 * resolution, and nothing tighter.
 *
 * This was fifteen minutes, which was never a property of the platform — the
 * duty pass ticks every sixty seconds (scripts/worker.mts), so a one-minute
 * schedule is serviced on the next tick like any other. Fifteen was a guess
 * standing in for runaway protection, and it read to the agent as a platform
 * floor it had to explain to the person asking: work that genuinely wants
 * watching every minute, like a market an agent is trading, could not be booked
 * at all.
 *
 * Runaway is governed by the things that actually measure it, each consulted
 * every step rather than once at the door: the salary budget, no-progress
 * detection, the step ceiling, and the spend budget that skips an occurrence and
 * says which budget it was. A spacing rule was the weakest of those and the only
 * one a person could not see.
 *
 * A twelve-run ceiling on self-booked repeats used to sit here too. It is gone:
 * it decided something nobody had decided, retired lanes people had asked for in
 * plain words, and — because a duty-triggered run was never in a context that
 * could book an ongoing schedule — pushed agents into renewing bounded lanes
 * forever, which is the behaviour it was added to prevent. A run budget is now
 * the agent's to set when it wants one.
 *
 * A duty no longer laps itself, which this comment once called the operator's
 * call to make. It was not. `executeDueDuty` advances `next_due_at` when it
 * CLAIMS, so a lane whose runs outlast its interval used to start a second
 * instance beside the first; a fifteen-minute wake loop taking twenty to
 * thirty-five did it nine times in twelve hours, and on one of those both
 * instances read the same queue, both bought, and the wallet held twice the
 * intended position. An occurrence that finds its predecessor still working is
 * skipped now — so a tight schedule is a request for frequent checks, not
 * permission to run the same work concurrently with itself.
 */
const MIN_SELF_SCHEDULE_GAP_MINUTES = 1

function remoteComputerAbilities(args: { tenantId: string; person: PersonRow; runId: string }): Ability[] {
  const { tenantId, person, runId } = args
  return [
    defineAbility({
      name: 'list_remote_computers',
      description: 'List the customer-owned computers you may work on. These are separate from your Bunkhouse desk and remain visible to the human in the conversation while you use their terminal or screen.',
      category: null,
      inputSchema: z.object({}),
      execute: async () => ({
        computers: (await listRemoteComputers(tenantId))
          .filter((computer) => computer.status !== 'disabled')
          .map((computer) => ({ id: computer.id, name: computer.name, protocol: computer.protocol, status: computer.status })),
      }),
    }),
    defineAbility({
      name: 'open_remote_computer',
      description: 'Open a durable session on a customer-owned computer. Use computer for its graphical screen or terminal for direct SSH/PowerShell/WinRM work. A reasonable direct request from your manager is a valid work reason when the autonomy gate permits it; do not reject it merely because it is outside your usual duties.',
      category: (input) => (typeof input === 'object' && input !== null && (input as { kind?: unknown }).kind === 'terminal' ? 'sandbox' : 'desktop'),
      approval: 'each-call',
      inputSchema: z.object({ computerId: z.string().uuid(), kind: z.enum(['computer', 'terminal']).default('computer') }),
      execute: async ({ computerId, kind }) => {
        const session = await openRemoteWork({ tenantId, computerId, personId: person.id, runId, kind })
        return { sessionId: session.id, computerId, kind, protocol: session.protocol, status: session.status, note: 'The session stays open while idle; close it when the work or handover is genuinely finished.' }
      },
    }),
    defineAbility({
      name: 'remote_command',
      description: 'Drive an open customer computer directly through its remote terminal. Prefer this for repository, file, process, and development work even while its graphical desktop remains open; do not type commands into a visible terminal just to make them observable.',
      category: 'sandbox',
      approval: 'continues',
      inputSchema: z.object({ sessionId: z.string().uuid(), command: z.string().min(1), cwd: z.string().optional() }),
      execute: async ({ sessionId, command, cwd }) => runRemoteCommand({ tenantId, sessionId, command, ...(cwd ? { cwd } : {}) }),
    }),
    defineAbility({
      name: 'remote_desktop_action',
      description: 'Operate an open RDP or VNC computer programmatically while the human watches the same computer in chat. Each action returns the resulting screen. Use snapshot first, then click, type, key, drag, or scroll using screen coordinates.',
      category: 'desktop',
      approval: 'continues',
      inputSchema: z.object({
        sessionId: z.string().uuid(),
        action: z.discriminatedUnion('action', [
          z.object({ action: z.literal('snapshot'), label: z.string().optional() }),
          z.object({ action: z.enum(['click', 'double_click']), x: z.number(), y: z.number(), label: z.string().optional() }),
          z.object({ action: z.literal('drag'), fromX: z.number(), fromY: z.number(), toX: z.number(), toY: z.number(), durationMs: z.number().optional(), label: z.string().optional() }),
          z.object({ action: z.literal('scroll'), x: z.number(), y: z.number(), direction: z.enum(['up', 'down']), amount: z.number().optional(), label: z.string().optional() }),
          z.object({ action: z.literal('type'), text: z.string(), label: z.string().optional() }),
          z.object({ action: z.literal('key'), key: z.string(), label: z.string().optional() }),
          z.object({ action: z.literal('wait'), durationMs: z.number().optional(), label: z.string().optional() }),
        ]),
      }),
      execute: async ({ sessionId, action }) => {
        const controlled = await controlRemoteComputer({ tenantId, sessionId, action })
        return {
          actionId: controlled.actionId,
          ok: controlled.result.ok,
          ...(controlled.result.message ? { message: controlled.result.message } : {}),
          ...(controlled.result.frame ? { screenshot: { mediaType: controlled.result.frame.mimeType, data: controlled.result.frame.data, label: `Remote computer after ${action.action}` } } : {}),
        }
      },
    }),
    defineAbility({
      name: 'close_remote_computer',
      description: 'Close a customer-computer session after the task or an operator handover is finished. Do not close it just because you are idle between steps.',
      category: 'desktop',
      approval: 'continues',
      inputSchema: z.object({ sessionId: z.string().uuid() }),
      execute: async ({ sessionId }) => {
        await closeRemoteWork({ tenantId, sessionId, reason: 'completed' })
        return { closed: true, sessionId }
      },
    }),
  ]
}

/** The logbook: save and search notes. Ungoverned — it is the agent's own head. */
export function memoryAbilities(args: { tenantId: string; person: PersonRow; runId: string }): Ability[] {
  const app = db()
  const { tenantId, person, runId } = args
  return [
    defineAbility({
      name: 'save_memory',
      description:
        'Save durable knowledge to your logbook only when it will materially help a future run and is not already present in the run, mail, desk, or tool ledger. Never save routine operational receipts such as opening or closing the desktop, taking screenshots, running commands, calling tools, or merely completing the current task; those are already recorded and would crowd out useful knowledge. Save stable business facts, reusable procedures, consequential outcomes, and evidence-backed reflections. If a live note with the same title exists, yours supersedes it (the old one is kept in history). Use [[wikilinks]] to connect notes.',
      category: null,
      inputSchema: z.object({
        title: z.string(),
        body: z.string(),
        kind: z.enum(['fact', 'episode', 'procedure', 'reflection']).default('fact'),
        importance: z.number().min(1).max(5).default(3),
      }),
      execute: async ({ title, body, kind, importance }) => {
        const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'note'
        const [existing] = await app.db
          .select()
          .from(memories)
          .where(
            and(
              eq(memories.scope, 'agent'),
              eq(memories.personId, person.id),
              eq(memories.slug, slug),
              sql`${memories.validUntil} is null`,
            ),
          )
        if (existing) {
          await supersedeNote({ tenantId, oldNoteId: existing.id, title, body, author: 'agent', sourceRunId: runId })
          return { saved: true, superseded: existing.slug }
        }
        await createNote({
          tenantId,
          scope: 'agent',
          personId: person.id,
          kind,
          title,
          body,
          author: 'agent',
          importance,
          sourceRunId: runId,
        })
        return { saved: true }
      },
    }),
    defineAbility({
      name: 'search_memory',
      description:
        'Search your logbook and company knowledge for notes relevant to a query. Returns the best matches with their [[slug]] handles.',
      category: null,
      inputSchema: z.object({ query: z.string() }),
      execute: async ({ query }) => {
        const found = await retrieveNotes({ tenantId, agent: agentBinding(person), query, limit: 6 })
        return {
          notes: found.map((n) => ({ slug: n.slug, kind: n.kind, title: n.title, body: n.body })),
        }
      },
    }),
  ]
}

/**
 * Web research: search and read. Ungoverned — both are read-only toward the
 * world (the page fetch is SSRF-guarded in lib/research). The search provider
 * is tenant configuration; without one, the keyless fallback serves.
 */
export function researchAbilities(args: { tenantId: string }): Ability[] {
  const { tenantId } = args
  return [
    defineAbility({
      name: 'web_search',
      description:
        'Search the web. Returns titles, URLs, and snippets. Use read_webpage on a result to get its full content.',
      category: null,
      inputSchema: z.object({ query: z.string() }),
      execute: async ({ query }) => {
        const results = await webSearch(tenantId, query)
        return results.length > 0 ? { results } : { results: [], note: 'No results — try different terms.' }
      },
    }),
    defineAbility({
      name: 'read_webpage',
      description:
        'Fetch a public web page and return its readable text content. Quick and unseen — it is a fetch, not a visit, so nothing appears in chat or on a caller\'s screen and pages that need a click, a sign-in, or JavaScript come back empty or wrong. Never use this as a substitute when the person asked you to open, pull up, show, or navigate to a page: use browser_open, and if that fails say the visible browser failed instead of claiming this fetch opened it.',
      category: null,
      inputSchema: z.object({ url: z.string() }),
      execute: async ({ url }) => readWebpage(url),
    }),
  ]
}

/**
 * Fresh outbound email from the agent's own mailbox — the follow-up channel
 * for work agreed on a call or discovered mid-run. Two abilities because the
 * dial governs them separately: writing to a colleague is internal_email;
 * writing to anyone else is external_email.
 */
export function emailAbilities(args: {
  tenantId: string
  person: PersonRow
  runId: string
  /**
   * The human ask this run descends from, so anything handed to a colleague
   * carries it too and the cost of one request stays totalled in one place.
   */
  rootRunId?: string
  /**
   * Whether an address is one of ours — the staff directory plus the company's
   * own email domains. Loaded once when the abilities are assembled, because
   * the dial has to be resolved BEFORE the tool runs (an approval is filed
   * ahead of `execute`), so the answer cannot be a database round trip at call
   * time.
   */
  isInternalAddress: InternalAddressTest
}): Ability[] {
  const { tenantId, person, runId } = args
  const rootRunId = args.rootRunId

  const send = async (to: string, subject: string, body: string, attachFileIds?: string[]) => {
    await sendNewMail({
      tenantId,
      personId: person.id,
      to: [{ address: to }],
      subject,
      text: body,
      runId,
      ...(attachFileIds?.length ? { attachFileIds } : {}),
    })
    return { sent: true, to, ...(attachFileIds?.length ? { attachedFiles: attachFileIds.length } : {}) }
  }

  const attachFileIdsSchema = z
    .array(z.string())
    .optional()
    .describe('File ids of documents you created (or received) to attach to this email.')

  return [
    defineAbility({
      name: 'email_colleague',
      description:
        'Write to someone on staff — a person or an agent from the company directory. For an AI colleague this reaches them directly and they read it next time they are working; it does NOT start them working, and it does not need a mailbox. Use it to tell somebody something. When you need a colleague to actually do a piece of work, delegate it instead.',
      category: 'internal_email',
      inputSchema: z.object({
        to: z.string().describe('A staff email address from the directory'),
        subject: z.string(),
        body: z.string().describe('Plain text; sign it as yourself.'),
        attachFileIds: attachFileIdsSchema,
      }),
      execute: async ({ to, subject, body, attachFileIds }) => {
        const colleague = await findColleague(to)
        if (!colleague) {
          return { sent: false, reason: `${to} is not in the company directory — use send_email for outside addresses.` }
        }
        // An AI colleague is inside this system, and reaching them through a
        // mail provider and back was always a detour: it needed a mailbox
        // neither of them had, so every handoff between two agents failed and
        // they fell back to leaving each other notes and polling hourly for a
        // reply. They are handed the work directly now. A human colleague
        // genuinely does read email, so that path is untouched.
        if (colleague.kind === 'agent') {
          const posted = await postToColleague({
            tenantId,
            from: { id: person.id, name: person.name, title: person.title, email: person.email },
            toEmail: to,
            title: subject,
            body,
            runId,
            ...(rootRunId ? { rootRunId } : {}),
            kind: 'message',
          })
          if (!posted.posted) return { sent: false, reason: posted.reason }
          return {
            sent: true,
            to: posted.to,
            note: `${posted.to} will see this next time they are working. It is a message, not a job — it went to them directly, not by email, and it does not put them to work. If you need them to actually DO something, delegate it instead.`,
          }
        }
        return send(to, subject, body, attachFileIds)
      },
    }),
    defineAbility({
      name: 'send_email',
      description:
        'Send an email from your mailbox to any outside address. Attach files you have produced by id. If you address it to someone on staff it is treated as reaching a colleague, exactly as email_colleague would — you do not need to pick the right tool for that.',
      // Not a fixed label. An address in the company directory is a colleague
      // whichever tool reaches them, and calling that 'external_email' is how
      // ten runs ended up parked for hours awaiting sign-off to send mail to
      // dana@bunkhouse.local — while the identical message through
      // email_colleague went straight out on the internal dial. The dial that
      // applies depends on who is being written to, so it is resolved from who
      // is being written to.
      category: (input: { to: string }) =>
        args.isInternalAddress(input.to ?? '') ? 'internal_email' : 'external_email',
      inputSchema: z.object({
        to: z.string().describe('The recipient email address'),
        subject: z.string(),
        body: z.string().describe('Plain text; sign it as yourself.'),
        attachFileIds: attachFileIdsSchema,
      }),
      execute: async ({ to, subject, body, attachFileIds }) => {
        // Addressed to staff: the same internal handoff email_colleague makes,
        // so which tool the model reached for stops mattering. It also means
        // reaching a colleague never needs a mailbox — the thing that had
        // agents concluding their mail was broken and working around it.
        const colleague = await findColleague(to)
        if (colleague?.kind === 'agent') {
          const posted = await postToColleague({
            tenantId,
            from: { id: person.id, name: person.name, title: person.title, email: person.email },
            toEmail: to,
            title: subject,
            body,
            runId,
            ...(rootRunId ? { rootRunId } : {}),
            kind: 'message',
          })
          if (!posted.posted) return { sent: false, reason: posted.reason }
          return {
            sent: true,
            to: posted.to,
            note: `${posted.to} will see this next time they are working — a message, not a job, and no email needed. Delegate it if you need them to do something.`,
          }
        }
        return send(to, subject, body, attachFileIds)
      },
    }),
  ]
}

/**
 * Ask a person a question and genuinely wait for the answer. The email goes
 * out immediately (a new thread, so the answer routes back unambiguously);
 * the run then suspends — its transcript is kept — and resumes the moment a
 * reply lands on that thread. Silence gets one nudge, then the agent is woken
 * to decide. This is the colleague move: never fail quietly when a person
 * could unblock you.
 */
export function askAbilities(args: {
  tenantId: string
  person: PersonRow
  runId: string
  /**
   * The human ask this run descends from, so anything handed to a colleague
   * carries it too and the cost of one request stays totalled in one place.
   */
  rootRunId?: string
  waitState: GovernanceState
}): Ability[] {
  const { tenantId, person, runId, waitState } = args
  const rootRunId = args.rootRunId
  return [
    defineAbility({
      name: 'ask_and_wait',
      description:
        'Email someone a question and pause this task until they answer. Use it when the work is blocked on information only a person has — a colleague, the customer, a vendor. The task resumes automatically when the reply arrives; after days of silence you nudge once, then get woken to decide. Ask one clear, answerable question. (Not for replying on the thread you are already handling — use reply_to_thread for that.)',
      category: null,
      inputSchema: z.object({
        to: z.string().describe('The email address of the person who has the answer'),
        subject: z.string(),
        question: z.string().describe('The full email body: context plus the specific question. Sign it as yourself.'),
        nudgeAfterDays: z
          .number()
          .int()
          .min(1)
          .max(14)
          .default(3)
          .describe('Days of silence before your one follow-up nudge.'),
      }),
      execute: async ({ to, subject, question, nudgeAfterDays }) => {
        const colleague = await findColleague(to)
        // Waiting days for an email is what you do for a person. An AI
        // colleague is reachable now and answers by coming back to you, so
        // suspending the run on a mail thread they were never going to read
        // just parked the work — and, with no mailbox on either side, parked
        // it forever.
        if (colleague?.kind === 'agent') {
          const posted = await postToColleague({
            tenantId,
            from: { id: person.id, name: person.name, title: person.title, email: person.email },
            toEmail: to,
            title: subject,
            body: question,
            runId,
            ...(rootRunId ? { rootRunId } : {}),
            // A question is a small job: somebody has to go and answer it.
            kind: 'work',
          })
          if (!posted.posted) return { sent: false, reason: posted.reason }
          return {
            sent: true,
            waiting: false,
            note: `${posted.to} has the question and comes back to you directly with the answer. Do not pause for it and do not schedule anything to check — finish what you can now, and their answer will start you up again when it lands.`,
          }
        }
        const { threadId } = await sendNewMail({
          tenantId,
          personId: person.id,
          to: [{ address: to }],
          subject,
          text: question,
          runId,
        })
        waitState.pendingWait = { threadId, to, question: subject, nudgeAfterDays }
        return {
          sent: true,
          waiting: true,
          note: `Question sent${colleague ? ' to a colleague' : ''}. This task now pauses until the reply arrives — wrap up your current turn; you will be resumed with the answer.`,
        }
      },
    }),
  ]
}

/**
 * Committing to a deliverable. Taking the assignment is ungoverned — it is a
 * promise, not an action; the work it triggers runs under the full dial
 * (documents are file_write, delivery is external_email) in its own background
 * run, which starts within moments and survives the current conversation.
 */
export function assignmentAbilities(args: {
  tenantId: string
  person: PersonRow
  source: AssignmentSource
  /** Who the agent is talking to right now — the default recipient. */
  counterparty?: { name?: string; address?: string }
}): Ability[] {
  const app = db()
  const { tenantId, person, source, counterparty } = args
  return [
    defineAbility({
      name: 'take_assignment',
      description:
        'Commit to work that takes real time — anything a capable colleague could be asked to handle: research, a report or spreadsheet, contacting people, comparing options, drafting something, chasing an answer. Capture exactly what was asked (outcome, any file formats wanted, recipient, deadline), confirm it, then call this. The work starts immediately in the background and continues after this conversation ends; the outcome — and any files produced — is emailed to the recipient when done.',
      category: null,
      inputSchema: z.object({
        title: z.string().describe('Short name for the work, e.g. "Competitor pricing comparison"'),
        spec: z
          .string()
          .describe(
            'The full brief, written to your working self: what to do or produce, what a good outcome looks like, and anything agreed about scope or emphasis.',
          ),
        formats: z
          .array(z.enum(['pdf', 'docx', 'xlsx']))
          .optional()
          .describe('File format(s) explicitly asked for, if any. Omit when no file was requested — many assignments are answered in the email itself.'),
        deliverToEmail: z
          .string()
          .optional()
          .describe('Recipient email. Omit to deliver to the person you are talking with.'),
        deliverToName: z.string().optional(),
        dueAt: z.string().optional().describe('ISO 8601 deadline, if one was agreed.'),
      }),
      execute: async ({ title, spec, formats, deliverToEmail, deliverToName, dueAt }) => {
        const address = deliverToEmail ?? counterparty?.address
        if (!address) {
          return {
            taken: false,
            reason: 'No recipient: ask who should receive the deliverable and pass deliverToEmail.',
          }
        }
        const due = dueAt ? new Date(dueAt) : null
        if (due && Number.isNaN(due.getTime())) return { taken: false, reason: 'dueAt is not a valid date.' }
        const name = deliverToName ?? (deliverToEmail ? undefined : counterparty?.name)
        const [row] = await app.db
          .insert(assignments)
          .values({
            tenantId,
            personId: person.id,
            source,
            title,
            spec,
            formats: formats ?? [],
            deliverTo: { ...(name ? { name } : {}), address },
            dueAt: due,
            createdBy: person.id,
          })
          .returning({ id: assignments.id })
        return {
          taken: true,
          assignmentId: row!.id,
          note: `Work starts now in the background and will be emailed to ${address} when finished. You can wrap up the conversation.`,
        }
      },
    }),
  ]
}

/**
 * Text messaging — present only when the tenant has configured an SMS
 * provider. Governed under the telephony category: texting reaches the same
 * phones calls do.
 */
export async function smsAbilities(args: { tenantId: string }): Promise<Ability[]> {
  const { tenantId } = args
  if (!(await smsConfigured(tenantId))) return []
  return [
    defineAbility({
      name: 'send_sms',
      description:
        'Send a text message to a phone number (E.164, e.g. +15551234567). For short, timely notes — confirmations, reminders, "your order is ready". Anything longer belongs in email.',
      category: 'phone_call',
      inputSchema: z.object({
        to: z.string().describe('Destination number in E.164 format'),
        body: z.string().max(640).describe('The message. Short and clear; sign with your first name if signing.'),
      }),
      execute: async ({ to, body }) => {
        await sendSms({ tenantId, to, body })
        return { sent: true, to }
      },
    }),
  ]
}

/**
 * Delegation between agents: hand a colleague a real assignment with the
 * result returned to you by email — which restarts your involvement as an
 * ordinary inbound run, so review-then-forward is natural. Governed as
 * internal_email: it creates work and mail inside the company.
 */
export function delegationAbilities(args: {
  tenantId: string
  person: PersonRow
  runId: string
  /** The human ask this descends from — carried onto the work handed over. */
  rootRunId?: string
  /**
   * How far this work already is from the person who asked. Passing it on
   * increments it; without it every handoff claimed to be the first and the
   * depth guard never fired.
   */
  handoffDepth?: number
}): Ability[] {
  const { tenantId, person, runId } = args
  const rootRunId = args.rootRunId
  return [
    defineAbility({
      name: 'start_subagent',
      description:
        'Launch a piece of your own work to run beside you, and keep going. Use it when a task splits into parts that do not depend on each other — read nine filings while you read the tenth, check six tickers at once. Launch them all first, then call await_launched_work; launching one and waiting for it is slower than just doing it yourself. Each one runs as you, with your tools and your budget, and knows only the brief you write here.',
      // Doing your own work in parallel is not a new actor and grants nothing
      // the agent did not already have — the child inherits this person's dials
      // and this person's budget, and every governed action inside it is gated
      // exactly as it would be inline.
      category: null,
      inputSchema: z.object({
        label: z.string().min(1).max(80).describe('A short name, so you can tell them apart when you collect them.'),
        brief: z
          .string()
          .min(1)
          .max(20_000)
          .describe('The complete self-contained instruction. It sees none of your context except this.'),
      }),
      execute: async ({ label, brief }) => {
        const { createChildRun, childrenOf, childDepth, MAX_CHILDREN_PER_RUN, MAX_CHILD_DEPTH } =
          await import('./subagents')
        const depth = await childDepth(tenantId, runId)
        if (depth >= MAX_CHILD_DEPTH) {
          return { started: false, reason: `This work is already ${depth} levels deep. Do this part yourself.` }
        }
        const existing = await childrenOf(tenantId, runId)
        if (existing.length >= MAX_CHILDREN_PER_RUN) {
          return {
            started: false,
            reason: `You have already launched ${existing.length}. Collect them before launching more.`,
          }
        }
        const id = await createChildRun({
          tenantId,
          personId: person.id,
          parentRunId: runId,
          rootRunId: rootRunId ?? runId,
          label,
          brief,
          kind: 'subagent',
          byPersonId: person.id,
        })
        return {
          started: true,
          subagentId: id,
          label,
          note: 'Running beside you. Launch the rest now; collect them all with await_launched_work.',
        }
      },
    }),
    defineAbility({
      name: 'invoke_report',
      description:
        'Put a named AI employee who reports to you — directly or further down — straight onto a piece of work, and collect their answer yourself. Unlike delegate_to_colleague, which hands work away as an assignment and gets an email back later, this runs now and returns to you. They work under their own permissions and their own budget, with their own tools, so use this when the work genuinely needs who they are rather than just another pair of hands. Peers and managers cannot be invoked: email a peer, escalate to a manager.',
      // The invoked person's OWN dials govern everything inside their run, so
      // this grants the caller nothing it could not already ask for by email.
      // What it does spend is the report's budget, which is why it is bounded
      // to people beneath the caller in the tree.
      category: null,
      inputSchema: z.object({
        toEmail: z.string().min(1).max(200).describe('The directory email of the employee who reports to you.'),
        label: z.string().min(1).max(80).describe('A short name for the piece of work.'),
        brief: z
          .string()
          .min(1)
          .max(20_000)
          .describe('The complete self-contained brief. They know nothing of your task except this.'),
      }),
      execute: async ({ toEmail, label, brief }) => {
        const { canInvoke, createChildRun, childrenOf, childDepth, orgRoster, MAX_CHILDREN_PER_RUN, MAX_CHILD_DEPTH } =
          await import('./subagents')
        const roster = await orgRoster(tenantId)
        const wanted = toEmail.trim().toLowerCase()
        const target = roster.find((candidate) => (candidate.email ?? '').toLowerCase() === wanted)
        if (!target) return { started: false, reason: `No employee in the directory has the address ${toEmail}.` }
        if (target.kind !== 'agent') {
          return { started: false, reason: `${target.name} is a person, not an AI employee. Email them instead.` }
        }
        if (!canInvoke(roster, person.id, target.id)) {
          return {
            started: false,
            reason:
              `${target.name} does not report to you, so you cannot put them straight onto work. `
              + 'Use delegate_to_colleague to ask, or email them.',
          }
        }
        const depth = await childDepth(tenantId, runId)
        if (depth >= MAX_CHILD_DEPTH) {
          return { started: false, reason: `This work is already ${depth} levels deep. Do this part yourself.` }
        }
        const existing = await childrenOf(tenantId, runId)
        if (existing.length >= MAX_CHILDREN_PER_RUN) {
          return { started: false, reason: `You have already launched ${existing.length}. Collect them first.` }
        }
        const id = await createChildRun({
          tenantId,
          personId: target.id,
          parentRunId: runId,
          rootRunId: rootRunId ?? runId,
          label,
          brief,
          kind: 'invocation',
          byPersonId: person.id,
        })
        return {
          started: true,
          subagentId: id,
          label,
          who: target.name,
          note: `${target.name} is on it. Collect with await_launched_work.`,
        }
      },
    }),
    defineAbility({
      name: 'await_launched_work',
      description:
        'Collect everything you launched with start_subagent or invoke_report. Waits until they finish, then hands you their answers. Call it ONCE after launching everything — it returns whatever is done when the wait runs out, and you can call it again for the rest.',
      category: null,
      inputSchema: z.object({
        waitSeconds: z
          .number()
          .int()
          .min(0)
          .max(600)
          .default(240)
          .describe('How long to wait for the outstanding ones. Use 0 to look without waiting.'),
      }),
      execute: async ({ waitSeconds }) => {
        const { childrenOf, childIsFinished } = await import('./subagents')
        const deadline = Date.now() + waitSeconds * 1_000
        let children = await childrenOf(tenantId, runId)
        if (children.length === 0) return { launched: 0, note: 'You have not launched anything on this run.' }
        // Poll rather than subscribe: a child is a whole run in another
        // process, and the thing being waited on is minutes long, so a few
        // seconds of latency costs nothing and needs no notification channel.
        while (Date.now() < deadline && children.some((child) => !childIsFinished(child.status))) {
          await new Promise((resolve) => setTimeout(resolve, 3_000))
          children = await childrenOf(tenantId, runId)
        }
        const finished = children.filter((child) => childIsFinished(child.status))
        const pending = children.filter((child) => !childIsFinished(child.status))
        return {
          results: finished.map((child) => ({
            label: child.label,
            who: child.personName,
            status: child.status,
            // A failed child's summary is its error; either way it is what
            // came back, and the parent decides what that is worth.
            answer: child.summary ?? (child.status === 'completed' ? '(no answer recorded)' : '(did not finish)'),
          })),
          ...(pending.length > 0
            ? {
                stillRunning: pending.map((child) => child.label),
                note: `${pending.length} still working. Call await_launched_work again for those.`,
              }
            : {}),
        }
      },
    }),
    defineAbility({
      name: 'delegate_to_colleague',
      description:
        'Hand a piece of work to an AI colleague from the directory (delegate down or sideways — humans you simply email). They work it as their own assignment and email you the outcome, which you should review before passing it on. Give a complete brief; they know nothing about your current task except what you write here.',
      category: 'internal_email',
      inputSchema: z.object({
        toEmail: z.string().describe('The AI colleague’s directory email address'),
        title: z.string(),
        brief: z
          .string()
          .describe('The full self-contained brief: goal, context they need, what a good outcome looks like.'),
        formats: z.array(z.enum(['pdf', 'docx', 'xlsx'])).optional().describe('File formats, only if files are needed.'),
        dueAt: z.string().optional().describe('ISO 8601 deadline, if there is one.'),
      }),
      execute: async ({ toEmail, title, brief, formats, dueAt }) => {
        const due = dueAt ? new Date(dueAt) : null
        if (due && Number.isNaN(due.getTime())) return { delegated: false, reason: 'dueAt is not a valid date.' }
        // "Down or sideways" was, until now, only a sentence in the description
        // — nothing stopped an agent assigning work to its own manager, which
        // inverts the reporting line every other surface reads as authority.
        // Enforced here rather than in the prompt, because a rule a model is
        // merely asked to follow is a rule that holds until it is inconvenient.
        const { orgRoster } = await import('./subagents')
        const { managerChain } = await import('./org')
        const roster = await orgRoster(tenantId)
        const wanted = toEmail.trim().toLowerCase()
        const target = roster.find((candidate) => (candidate.email ?? '').toLowerCase() === wanted)
        if (target && managerChain(roster, person.id).some((manager) => manager.id === target.id)) {
          return {
            delegated: false,
            reason:
              `${target.name} is above you in the reporting line — you cannot assign work upward. `
              + 'Escalate by emailing them instead.',
          }
        }
        // One path for every internal handoff, so the loop guard is one thing
        // and cannot be walked around by picking the other tool.
        const posted = await postToColleague({
          tenantId,
          from: { id: person.id, name: person.name, title: person.title, email: person.email },
          toEmail,
          title,
          body: brief,
          runId,
          ...(rootRunId ? { rootRunId } : {}),
          ...(args.handoffDepth ? { hops: args.handoffDepth } : {}),
          kind: 'work',
          ...(formats?.length ? { formats } : {}),
          ...(due ? { dueAt: due } : {}),
        })
        if (!posted.posted) return { delegated: false, reason: posted.reason }
        return {
          delegated: true,
          assignmentId: posted.assignmentId,
          note: `${posted.to} starts immediately and comes back to you directly with the outcome — no email in the way. You do not need to wait here, and you do not need to schedule anything to check on it.`,
        }
      },
    }),
  ]
}

/** Self-scheduling — gated on the proactivity dial at the assembly site. */
export function schedulingAbilities(args: {
  tenantId: string
  person: PersonRow
  runId: string
}): Ability[] {
  const app = db()
  const { tenantId, person, runId } = args
  return [
    defineAbility({
      name: 'schedule_task',
      description:
        'Create a durable scheduled duty from this conversation — once at a specific time or on a repeating schedule. A repeating duty runs until it is cancelled; set maxRuns only when the work genuinely has a natural end, such as chasing a reply you expect within a few days. Prefer cancelling a duty you no longer need over letting a run budget expire, and never poll for a colleague\'s answer — colleagues return on their own. Returns the first run time and whether the duty is ongoing.',
      category: 'background_job',
      inputSchema: z.object({
        title: z.string().describe('Short name, e.g. "Chase Acme invoice"'),
        instruction: z.string().describe('What to do when it runs, written to your future self.'),
        when: z.discriminatedUnion('kind', [
          z.object({
            kind: z.literal('once'),
            at: z.string().describe('ISO 8601 date-time, e.g. 2026-08-01T15:00:00Z'),
          }),
          z.object({
            kind: z.literal('cron'),
            pattern: z.string().describe('Five-field cron, e.g. "0 9 * * 1" for 9am every Monday'),
            timezone: z.string().optional().describe('IANA zone the pattern means, e.g. America/New_York'),
          }),
        ]),
        endsAt: z.string().optional().describe('ISO 8601; a repeating task stops after this.'),
        maxRuns: z
          .number()
          .int()
          .min(1)
          .optional()
          .describe(
            'How many times a repeating task may fire. Omit it and the task repeats until cancelled, which is what ongoing work wants. Set it only when the work has a natural end and you would rather it stopped than kept going.',
          ),
      }),
      execute: async ({ title, instruction, when, endsAt, maxRuns }) => {
        const open = await app.db
          .select({ id: duties.id })
          .from(duties)
          .where(and(eq(duties.personId, person.id), eq(duties.enabled, 'on'), isNull(duties.deletedAt)))
        if (open.length >= MAX_SELF_SCHEDULED_DUTIES) {
          return {
            scheduled: false,
            reason: `You already have ${open.length} active scheduled tasks, which is the limit. Cancel one before booking another.`,
          }
        }

        const ends = endsAt ? new Date(endsAt) : null
        if (ends && Number.isNaN(ends.getTime())) return { scheduled: false, reason: 'endsAt is not a valid date.' }

        const spec =
          when.kind === 'once'
            ? { scheduleKind: 'once' as const, schedule: when.at, timezone: null, startsAt: null, endsAt: ends }
            : {
                scheduleKind: 'cron' as const,
                schedule: when.pattern,
                timezone: when.timezone ?? person.timezone ?? null,
                startsAt: null,
                endsAt: ends,
              }

        let nextDueAt: Date | null
        try {
          nextDueAt = firstOccurrence(spec)
        } catch (error) {
          return { scheduled: false, reason: (error as Error).message }
        }
        if (!nextDueAt) return { scheduled: false, reason: 'That schedule has no upcoming run.' }
        if (nextDueAt.getTime() <= Date.now()) {
          return { scheduled: false, reason: 'That time has already passed — pick a future one.' }
        }
        const gap = gapMinutes(spec)
        if (gap < MIN_SELF_SCHEDULE_GAP_MINUTES) {
          // Plain minutes, and a floor that reads as a sentence rather than
          // "every 1" — the agent repeats this to the person who asked.
          const closest = MIN_SELF_SCHEDULE_GAP_MINUTES === 1
            ? 'once a minute'
            : `every ${MIN_SELF_SCHEDULE_GAP_MINUTES} minutes`
          return {
            scheduled: false,
            reason: `That repeats more often than ${closest}, which is as close together as anything can be scheduled here.`,
          }
        }

        const runLimit = scheduledRunLimit({
          kind: when.kind,
          ...(maxRuns === undefined ? {} : { maxRuns }),
        })

        const base = title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 50) || 'task'
        const taken = new Set(
          (
            await app.db
              .select({ slug: duties.slug })
              .from(duties)
              .where(and(eq(duties.personId, person.id), isNull(duties.deletedAt)))
          ).map((d) => d.slug),
        )
        let slug = base
        for (let n = 2; taken.has(slug); n += 1) slug = `${base}-${n}`

        const created = await app.db.transaction(async (tx) => {
          const [duty] = await tx
            .insert(duties)
            .values({
              tenantId,
              personId: person.id,
              slug,
              title,
              instruction,
              ...spec,
              maxRuns: runLimit,
              nextDueAt,
              createdBy: person.id,
              sourceRunId: runId,
            })
            .returning({ id: duties.id })
          if (!duty) throw new Error('The scheduled task could not be saved.')
          await tx.insert(auditLog).values({
            tenantId,
            entityType: 'duty',
            entityId: duty.id,
            action: 'created_by_employee',
            summary: `${person.name} scheduled ${title}`,
            after: {
              personId: person.id,
              slug,
              scheduleKind: spec.scheduleKind,
              schedule: spec.schedule,
              timezone: spec.timezone,
              nextDueAt: nextDueAt.toISOString(),
              maxRuns: runLimit,
            },
            metadata: { personId: person.id, runId, ongoing: runLimit === null },
          })
          return duty
        })
        return {
          scheduled: true,
          dutyId: created.id,
          slug,
          firstRunAt: nextDueAt.toISOString(),
          ongoing: when.kind === 'cron' && runLimit === null,
          ...(runLimit
            ? {
                runsAtMost: runLimit,
                note: `This repeats at most ${runLimit} times and then stops on its own. If what you are waiting on still has not happened by then, tell a person rather than booking it again.`,
              }
            : {}),
        }
      },
    }),
    defineAbility({
      name: 'list_scheduled_tasks',
      description: 'List the tasks you have scheduled for yourself, with their schedules and next run times.',
      category: null,
      inputSchema: z.object({}),
      execute: async () => {
        const mine = await app.db
          .select()
          .from(duties)
          .where(and(eq(duties.personId, person.id), isNull(duties.deletedAt)))
          .orderBy(duties.nextDueAt)
        return {
          tasks: mine.map((d) => ({
            slug: d.slug,
            title: d.title,
            kind: d.scheduleKind,
            schedule: d.schedule,
            timezone: d.timezone,
            active: d.enabled === 'on',
            nextRunAt: d.nextDueAt?.toISOString() ?? null,
            runsSoFar: d.runCount,
          })),
        }
      },
    }),
    defineAbility({
      name: 'cancel_scheduled_task',
      description: 'Cancel a task you scheduled for yourself, by its slug from list_scheduled_tasks.',
      category: 'background_job',
      inputSchema: z.object({ slug: z.string() }),
      execute: async ({ slug }) => {
        const cancelled = await app.db.transaction(async (tx) => {
          const [before] = await tx
            .select()
            .from(duties)
            .where(and(eq(duties.personId, person.id), eq(duties.slug, slug), isNull(duties.deletedAt)))
          if (!before) return null
          await tx
            .update(duties)
            .set({ enabled: 'off', nextDueAt: null, updatedAt: new Date(), updatedBy: person.id })
            .where(eq(duties.id, before.id))
          await tx.insert(auditLog).values({
            tenantId,
            entityType: 'duty',
            entityId: before.id,
            action: 'cancelled_by_employee',
            summary: `${person.name} cancelled ${before.title}`,
            before: { enabled: before.enabled, nextDueAt: before.nextDueAt?.toISOString() ?? null },
            after: { enabled: 'off', nextDueAt: null },
            metadata: { personId: person.id, runId },
          })
          return before
        })
        return cancelled ? { cancelled: true, title: cancelled.title } : { cancelled: false, reason: 'No such task.' }
      },
    }),
    defineAbility({
      name: 'delete_scheduled_task',
      description:
        'Delete a task you scheduled for yourself, by its slug from list_scheduled_tasks. A deleted task is gone from your list and can never run again — this is the cleanup for cancelled or spent tasks you will not resume, such as the dead renewals a lane leaves behind it. Use cancel instead when you might want the task back.',
      category: 'background_job',
      inputSchema: z.object({ slug: z.string() }),
      execute: async ({ slug }) => {
        const outcome = await app.db.transaction(async (tx) => {
          const [before] = await tx
            .select()
            .from(duties)
            .where(and(eq(duties.personId, person.id), eq(duties.slug, slug)))
          if (!before) return { deleted: false as const, reason: 'No such task.' }
          if (before.deletedAt) return { deleted: false as const, reason: 'That task is already deleted.' }
          // A run still in flight owns its lane: deleting the duty now leaves a
          // live run reporting against a task that no longer exists, and its
          // completion writes back to a deleted row. The same unfinished-work
          // guard the scheduler applies to overlap applies here. A task with
          // only FINISHED runs deletes cleanly — history stays readable.
          const [unfinished] = await tx
            .select({ id: runs.id, status: runs.status })
            .from(runs)
            .where(
              and(
                sql`${runs.trigger}->>'dutyId' = ${before.id}`,
                inArray(runs.status, ['running', 'waiting_approval', 'waiting_reply', 'waiting_credential']),
              ),
            )
            .limit(1)
          if (unfinished) {
            return {
              deleted: false as const,
              reason: `That task has a run still in progress (${unfinished.status}). Wait for it to finish before deleting.`,
            }
          }
          await tx
            .update(duties)
            .set({
              deletedAt: new Date(),
              enabled: 'off',
              nextDueAt: null,
              // The slug is freed for reuse: a deleted `watch` row renamed out
              // of the way lets a re-booked `watch` take the plain slug rather
              // than `watch-2`, `watch-3`, … — the drift renewal chains already
              // produce. Uniqueness holds (`duties_person_slug_key`), and
              // nothing resolves history by slug: chains, budgets and audit all
              // join on the duty's id.
              slug: `${before.slug}--deleted-${before.id}`,
              updatedAt: new Date(),
              updatedBy: person.id,
            })
            .where(eq(duties.id, before.id))
          await tx.insert(auditLog).values({
            tenantId,
            entityType: 'duty',
            entityId: before.id,
            action: 'deleted_by_employee',
            summary: `${person.name} deleted ${before.title}`,
            before: {
              slug: before.slug,
              enabled: before.enabled,
              nextDueAt: before.nextDueAt?.toISOString() ?? null,
              runCount: before.runCount,
            },
            after: { deletedAt: true, enabled: 'off', nextDueAt: null },
            metadata: { personId: person.id, runId },
          })
          return { deleted: true as const, title: before.title, runsSoFar: before.runCount }
        })
        return outcome
      },
    }),
  ]
}

/**
 * The conversation's dashboard: the live surface the agent keeps beside the
 * chat. Available only inside runs that belong to a conversation (chat turns
 * and duty runs with provenance) — without a thread there is no tab to keep.
 *
 * Reads are ungoverned: the dashboard shows the reader's own conversation
 * back to them. Writes ride `file_write`, the same dial as every other file
 * the agent produces, and every write lands on the audit log with its actor.
 */
export function dashboardAbilities(args: {
  tenantId: string
  person: PersonRow
  runId: string
  chatThreadId: string
}): Ability[] {
  const { tenantId, person, runId, chatThreadId } = args
  return [
    defineAbility({
      name: 'get_dashboard',
      description:
        'Read this conversation\'s Dashboard tab: the live surface beside the chat that you keep current. Returns the dashboard\'s name, its files (frontend markup, styles, scripts, backend endpoints), and its recent backend runs with any errors. Read it before your first save so you extend what is there instead of starting over, and re-read it after the operator edits — they can change the same files.',
      category: null,
      inputSchema: z.object({}),
      execute: async () => {
        const { readDashboardForAgent } = await import('./chat-dashboard')
        return readDashboardForAgent({ tenantId, threadId: chatThreadId })
      },
    }),
    defineAbility({
      name: 'save_dashboard_file',
      description:
        'Write one file on this conversation\'s Dashboard tab — frontend/index.html, frontend/styles.css, frontend/app.js, a backend/*.js endpoint, or anything under assets/. The sandboxed frontend reads conversation data through appkit.records.list, calls its own backend with appkit.callBackend, and refreshes itself on an interval. It automatically inherits the Bunkhouse light/dark theme through html.light/html.dark, html[data-theme], appkit.theme, and the appkit:themechange event; never add a separate theme selector or save a dashboard-specific theme. Backend endpoints may call appkit.http.request({ url, method, body }) only after update_dashboard declares that exact HTTPS origin and an operator grants live public-data access. Keep every file under 200 KB. Never paste your own data into a file as a literal — data you produced on your machine goes in a dataset with publish_dataset, and the frontend reads it with appkit.records.list(\'dataset.<name>\', { limit }) exactly like any other collection. Never create or schedule a duty merely to refresh a dashboard; freshness belongs to the dashboard JavaScript and to dataset producers, which regenerate data with no model call. The tab updates the moment you save.',
      category: 'file_write',
      inputSchema: z.object({
        path: z.string().min(1).max(240),
        content: z.string().min(1).max(200_000),
      }),
      execute: async ({ path, content }) => {
        const { saveDashboardFile } = await import('./chat-dashboard')
        const saved = await saveDashboardFile({
          tenantId,
          actorId: person.id,
          threadId: chatThreadId,
          runId,
          file: { path, content },
        })
        return {
          saved: saved.path,
          size: saved.size,
          note: 'It is live on the Dashboard tab now. Do not paste the file back into the conversation.',
        }
      },
    }),
    defineAbility({
      name: 'update_dashboard',
      description:
        'Change this conversation\'s dashboard settings: its name, description, icon, backend endpoints, or exact HTTPS public-data origins. An endpoint is a name plus the backend/*.js file that serves it (save the file first with save_dashboard_file); the frontend reaches it as appkit.callBackend(name, payload). Declaring dataOrigins requests the generic live-data capability but never grants it — an operator must review and enable it in Dashboard settings.',
      category: 'file_write',
      inputSchema: z.object({
        name: z.string().trim().min(1).max(120).optional(),
        description: z.string().max(2_000).optional(),
        icon: z.string().max(80).optional(),
        dataOrigins: z.array(z.string().url().max(500)).max(20).optional(),
        endpoints: z
          .array(z.object({ name: z.string(), file: z.string(), method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'ANY']).optional() }))
          .max(20)
          .optional(),
      }),
      execute: async (input) => {
        const { updateDashboardMeta } = await import('./chat-dashboard')
        await updateDashboardMeta({
          tenantId,
          actorId: person.id,
          threadId: chatThreadId,
          runId,
          update: input,
        })
        return { updated: true }
      },
    }),
    defineAbility({
      name: 'delete_dashboard_file',
      description:
        'Delete one file from this conversation\'s dashboard. The frontend entry and files a backend endpoint uses cannot be deleted — point the endpoint elsewhere (or remove it with update_dashboard) first.',
      category: 'file_write',
      inputSchema: z.object({ path: z.string().min(1).max(240) }),
      execute: async ({ path }) => {
        const { deleteDashboardFile } = await import('./chat-dashboard')
        await deleteDashboardFile({
          tenantId,
          actorId: person.id,
          threadId: chatThreadId,
          path,
          runId,
        })
        return { deleted: path }
      },
    }),
    defineAbility({
      name: 'publish_dataset',
      description:
        'Put data you produced onto this conversation\'s dashboard, as named rows the frontend reads with appkit.records.list(\'dataset.<name>\', { limit }). This is how your own working data reaches the dashboard: publish the file your script already writes (fromFile: "trades.csv" — CSV, TSV, JSON, or NDJSON, header row required for the delimited ones), or pass rows directly for a short list you already hold. Publishing replaces the dataset by default; use mode "append" with keyColumns to add rows and correct ones you have already sent. Attach a producer — the shell command that regenerates the file — and the dashboard re-runs it on its own whenever the rows go stale, with no run and no model call, so you never hand-edit numbers into a file again.',
      category: 'file_write',
      inputSchema: z.object({
        name: z.string().trim().min(1).max(48).describe('Lowercase name for the dataset, e.g. "trades"'),
        label: z.string().trim().max(120).optional().describe('Human title shown to the operator'),
        fromFile: z.string().max(400).optional().describe('A file on your machine to publish, e.g. "trades.csv"'),
        rows: z.array(z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()]))).max(5_000).optional()
          .describe('Rows to publish directly, when the data is not already in a file'),
        format: z.enum(['csv', 'tsv', 'json', 'ndjson']).optional().describe('Defaults to the file extension'),
        mode: z.enum(['replace', 'append']).optional(),
        keyColumns: z.array(z.string()).max(8).optional().describe('For append: the columns that identify a row, so re-sending it corrects rather than duplicates'),
        producer: z
          .object({
            command: z.string().min(1).max(2_000).describe('Shell command that rewrites the file, run on your machine'),
            cwd: z.string().max(400).optional(),
            staleAfterMinutes: z.number().int().min(0).max(10_080).describe('Re-run when the rows are older than this; 0 never re-runs'),
            enabled: z.boolean().optional(),
          })
          .optional(),
      }),
      execute: async ({ name, label, fromFile, rows, format, mode, keyColumns, producer }) => {
        const { publishDashboardDataset, datasetFormatFor } = await import('./chat-dashboard')
        if (producer && !fromFile) {
          return { published: false, reason: 'A producer regenerates a file, so publish fromFile when you attach one.' }
        }
        const summary = await publishDashboardDataset({
          tenantId,
          threadId: chatThreadId,
          name,
          label: label ?? null,
          fromFile: fromFile ?? null,
          rows,
          format: format ?? null,
          mode,
          keyColumns,
          publishedBy: person.name,
          producer: producer
            ? {
                command: producer.command,
                cwd: producer.cwd ?? null,
                path: fromFile!,
                format: datasetFormatFor(fromFile!, format ?? null),
                staleAfterMinutes: producer.staleAfterMinutes,
                enabled: producer.enabled ?? true,
              }
            : undefined,
        })
        return {
          published: true,
          name: summary.name,
          rows: summary.rowCount,
          columns: summary.columns.map((column) => column.name),
          revision: summary.revision,
          read: `appkit.records.list('dataset.${summary.name}', { limit: 50 })`,
          note: summary.producer
            ? `It refreshes itself every ${summary.producer.staleAfterMinutes} minutes from ${summary.producer.path}. Read it from the dashboard instead of writing the numbers into a file.`
            : 'Read it from the dashboard instead of writing the numbers into a file.',
        }
      },
    }),
    defineAbility({
      name: 'list_datasets',
      description:
        'List the datasets on this conversation\'s dashboard: name, columns, row count, where each came from, when it last refreshed, and any producer error. Check here before publishing so you extend a dataset instead of starting a second one beside it.',
      category: null,
      inputSchema: z.object({}),
      execute: async () => {
        const { listDashboardDatasets } = await import('./chat-dashboard')
        const datasets = await listDashboardDatasets(tenantId, chatThreadId)
        return {
          datasets: datasets.map((dataset) => ({
            name: dataset.name,
            label: dataset.label,
            columns: dataset.columns.map((column) => `${column.name}:${column.type}`),
            rows: dataset.rowCount,
            source: dataset.source,
            revision: dataset.revision,
            lastRefreshAt: dataset.lastRefreshAt,
            lastError: dataset.lastError,
            producer: dataset.producer
              ? { command: dataset.producer.command, everyMinutes: dataset.producer.staleAfterMinutes, enabled: dataset.producer.enabled }
              : null,
          })),
        }
      },
    }),
    defineAbility({
      name: 'delete_dataset',
      description:
        'Remove one dataset from this conversation\'s dashboard. Do this only when nothing on the dashboard still reads it — a frontend calling records.list for a dataset that is gone will show its error instead of its panel.',
      category: 'file_write',
      inputSchema: z.object({ name: z.string().trim().min(1).max(48) }),
      execute: async ({ name }) => {
        const { deleteDashboardDataset } = await import('./chat-dashboard')
        await deleteDashboardDataset(tenantId, chatThreadId, name)
        return { deleted: name }
      },
    }),
  ]
}

// ---------------------------------------------------------------------------
// MCP integrations — tenant-configured external systems
// ---------------------------------------------------------------------------

/**
 * Connect the tenant's MCP integrations and return their abilities. A server
 * that fails to connect is reported, not fatal — the agent works with what is
 * reachable and says so.
 */
/**
 * The credentials one saved system is reached with, whichever way it was
 * connected. OAuth grants mint a fresh access token per connection; pasted
 * headers are unsealed. Shared so that what an operator is shown on screen is
 * fetched over exactly the connection an agent would use, not an approximation
 * of it.
 */
export async function resolveIntegrationHeaders(
  tenantId: string,
  entry: McpIntegrationEntry,
): Promise<Record<string, string> | undefined> {
  // Before the OAuth grant: a connection that holds a certificate authenticates
  // as itself, and never falls back to a stored token set even if an older
  // sign-in left one behind.
  if (entry.m2m) return mcpM2mHeaders(tenantId, entry)
  if (entry.oauth) return mcpOauthHeaders(tenantId, entry)
  if (entry.sealedHeaders) {
    const raw = unsealSecret(entry.sealedHeaders)
    if (!raw) throw new Error('its credentials could not be unsealed — reconnect it under Resources → Systems.')
    return JSON.parse(raw) as Record<string, string>
  }
  return undefined
}

export async function connectIntegrationAbilities(
  tenantId: string,
  agent: AgentBinding,
): Promise<{
  abilities: Ability[]
  failures: string[]
  secrets: string[]
  close: () => Promise<void>
}> {
  // Only the systems this agent has been given. A connection nobody assigned to
  // it is not connected at all — an agent should no more carry the accounting
  // package's tools it was never granted than a person should hold the login.
  const entries = (await listMcpIntegrations(tenantId)).filter((entry) => bindsToAgent(entry.assignment, agent))
  const abilities: Ability[] = []
  const failures: string[] = []
  const secrets: string[] = []
  const closers: (() => Promise<void>)[] = []
  for (const entry of entries) {
    try {
      // Built in rather than reached over MCP: the same tools, called directly.
      if (entry.netsuite) {
        const connected = await connectNetsuiteAbilities(tenantId, entry)
        abilities.push(...connected.abilities)
        secrets.push(connected.authorization, connected.authorization.replace(/^\S+\s+/, ''))
        continue
      }
      const headers = await resolveIntegrationHeaders(tenantId, entry)
      for (const value of Object.values(headers ?? {})) {
        if (!value.trim()) continue
        secrets.push(value)
        const credential = value.match(/^\S+\s+(.+)$/)?.[1]?.trim()
        if (credential) secrets.push(credential)
      }
      const connection = await connectMcpServers([
        {
          slug: entry.slug,
          url: entry.url,
          category: entry.category as ActionCategory,
          ...(headers ? { headers } : {}),
        },
      ])
      abilities.push(...connection.abilities)
      closers.push(connection.close)
    } catch (error) {
      failures.push(`${entry.label}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  const authored = (await listAuthoredSystems(tenantId)).filter((record) =>
    bindsToAgent(record.system.assignment, agent),
  )
  for (const record of authored) {
    try {
      const connected = authoredSystemAbilities(record)
      abilities.push(...connected.abilities)
      secrets.push(...connected.secrets)
    } catch (error) {
      failures.push(`${record.system.name}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  return {
    abilities,
    failures,
    secrets,
    close: async () => {
      await Promise.allSettled(closers.map((close) => close()))
    },
  }
}

/**
 * Draft a constrained company-private integration after researching a system.
 * A draft grants no access and executes nothing; an operator still supplies
 * the credential, reviews the proposed tools, tests the connection, and
 * activates the immutable version from Resources → Systems.
 */
function systemAuthoringAbilities(args: {
  tenantId: string
  person: PersonRow
  runId: string
  chatThreadId?: string
  waitState?: GovernanceState
}): Ability[] {
  return [
    defineAbility({
      name: 'propose_system_integration',
      description:
        'Propose a company-private system integration after reading the provider’s official API documentation. Define only the operations needed for the work, use an HTTPS base URL, classify every operation under its real autonomy category, and choose a harmless GET operation as the health check. Never put credentials, tokens, customer data, or example secrets in the definition. This creates a proposal only; a human reviews, authenticates, tests, and activates it in Resources → Systems.',
      category: 'record_write',
      inputSchema: z.object({
        name: z.string().min(1).max(120),
        slug: z.string().min(1).max(64),
        description: z.string().min(1).max(2_000),
        definition: httpSystemDefinitionSchema,
        changeNote: z.string().max(1_000).optional(),
      }),
      execute: async ({ name, slug, description, definition, changeNote }) => {
        const proposed = await proposeAuthoredSystem({
          tenantId: args.tenantId,
          personId: args.person.id,
          runId: args.runId,
          name,
          slug,
          description,
          definition,
          ...(changeNote ? { changeNote } : {}),
        })
        return {
          proposed: true,
          system: proposed.slug,
          version: proposed.version,
          note: args.chatThreadId && definition.auth.kind !== 'none'
            ? 'The proposal is saved. Use request_system_credential next to show the operator a secure inline credential form; never ask them to paste a secret into chat.'
            : 'The proposal is visible in Resources → Systems. It cannot run until an operator reviews its abilities, supplies the credential if required, tests it, and activates it.',
        }
      },
    }),
    ...(args.chatThreadId ? [defineAbility({
      name: 'post_to_conversation',
      description:
        'Say something in the conversation this work belongs to, without being asked first. This is how scheduled and background work gets delivered: when you finish a standing deliverable, POST THE DELIVERABLE ITSELF here — the actual brief, the actual numbers — not a note saying it is ready somewhere. Nobody is watching a run summary at half past eight in the morning. Use it when you have something the person genuinely needs; a conversation is not a log, and narrating your progress into it is noise.',
      // Deliberately ungoverned. Writing into the reader's own conversation is
      // not an outward-facing act — it reaches nobody but the person who asked
      // for the work — and dialling it would let a scheduled delivery park on
      // an approval at 08:30 that nobody is awake to give, which recreates the
      // exact silence this ability exists to end.
      category: null,
      inputSchema: z.object({
        message: z
          .string()
          .min(1)
          .max(20_000)
          .describe('What to say, in full. Markdown renders. Put the deliverable here rather than describing it.'),
      }),
      execute: async ({ message }) => {
        const body = message.trim()
        if (!body) return { error: 'There is nothing to post — give the message some content.' }
        const { postAgentMessage } = await import('./chat-threads')
        const posted = await postAgentMessage({
          tenantId: args.tenantId,
          threadId: args.chatThreadId!,
          personId: args.person.id,
          runId: args.runId,
          body,
        })
        if (!posted) {
          return {
            error:
              'That conversation could not be posted into — it may have been deleted. '
              + 'The work stands; deliver it another way if it matters.',
          }
        }
        return {
          posted: true,
          note: 'It is in the conversation now. Do not repeat it in your final summary.',
        }
      },
    })] : []),
    ...(args.chatThreadId ? [defineAbility({
      name: 'request_system_credential',
      description:
        'Show the human a secure inline credential form for a system you proposed in this same run. Use this immediately after propose_system_integration when its auth kind requires a key or token. Explain exactly what the credential enables and link to the provider’s official credential page when known. The submitted value bypasses chat and model context, is tested server-side, and is stored encrypted. Never ask the human to paste a secret into a message or include a secret in any tool input.',
      // Showing a request grants nothing. The human's authenticated submit is
      // the gate that tests, seals, assigns and activates the integration.
      category: null,
      inputSchema: z.object({
        systemSlug: z.string().min(1).max(64),
        credentialLabel: z.string().min(1).max(120),
        purpose: z.string().min(1).max(500),
        helpUrl: z.string().url().startsWith('https://').optional(),
      }),
      execute: async ({ systemSlug, credentialLabel, purpose, helpUrl }) => {
        const requested = await requestSystemCredential({
          tenantId: args.tenantId,
          threadId: args.chatThreadId!,
          personId: args.person.id,
          runId: args.runId,
          systemSlug,
          credentialLabel,
          purpose,
          ...(helpUrl ? { helpUrl } : {}),
        })
        if (args.waitState) args.waitState.pendingCredentialRequestId = requested.id
        return {
          requestId: requested.id,
          status: requested.status,
          system: requested.systemName,
          note: 'The secure form is now in the conversation. The credential will not be included in the transcript or returned to you.',
        }
      },
    })] : []),
  ]
}

/**
 * Everything an agent can do, assembled for one run or call. `reply_to_thread`
 * stays with the email loop — it is bound to a live thread, not a capability.
 */
export async function assembleAbilities(args: {
  tenantId: string
  person: PersonRow
  runId: string
  /** Where this run's commitments would anchor (a call, a thread, an operator). */
  assignmentSource?: AssignmentSource
  /** Who the agent is talking to, when known — the default deliverable recipient. */
  counterparty?: { name?: string; address?: string }
  /**
   * Shared loop state for suspending runs. Async runs pass it and gain
   * ask_and_wait; live calls omit it (a call cannot pause on an email).
   */
  waitState?: GovernanceState
  /**
   * The human ask this run descends from. Carried onto everything handed to a
   * colleague, so what one request cost stays totalled in one place however
   * far the work spreads.
   */
  rootRunId?: string
  /** How many colleagues this work has already passed between before now. */
  handoffDepth?: number
  /** The first-party web conversation that can render secure inline requests. */
  chatThreadId?: string
}): Promise<{
  abilities: Ability[]
  integrationFailures: string[]
  secrets: string[]
  close: () => Promise<void>
}> {
  const { tenantId, person, runId } = args
  const integrations = await connectIntegrationAbilities(tenantId, agentBinding(person))
  // Who counts as a colleague, read once. Mail to one of these is internal
  // whichever tool sends it — see the category resolver in emailAbilities.
  const isInternalAddress = await loadInternalAddressTest(tenantId)
  // The desk feature gate, resolved once from the single source of truth
  // (desk-policy.ts). `desk` gates the machine; `desktop` — never available
  // without its parent — gates the screen. The runner being configured is
  // still required on top: a switched-on feature with no runner fails closed.
  const deskFeatures = await resolveDeskFeatures(tenantId)
  const abilities: Ability[] = [
    ...memoryAbilities({ tenantId, person, runId }),
    ...researchAbilities({ tenantId }),
    ...systemAuthoringAbilities({
      tenantId,
      person,
      runId,
      ...(args.chatThreadId ? { chatThreadId: args.chatThreadId } : {}),
      ...(args.waitState ? { waitState: args.waitState } : {}),
    }),
    ...emailAbilities({ tenantId, person, runId, isInternalAddress, ...(args.rootRunId ? { rootRunId: args.rootRunId } : {}) }),
    ...(args.waitState
      ? askAbilities({ tenantId, person, runId, waitState: args.waitState, ...(args.rootRunId ? { rootRunId: args.rootRunId } : {}) })
      : []),
    ...(await smsAbilities({ tenantId })),
    ...(await chatAbilities({ tenantId, person, runId })),
    ...outboundCallAbilities({ tenantId, person, runId }),
    ...meetingAbilities({ tenantId, person, runId }),
    ...delegationAbilities({
      tenantId,
      person,
      runId,
      ...(args.rootRunId ? { rootRunId: args.rootRunId } : {}),
      ...(args.handoffDepth ? { handoffDepth: args.handoffDepth } : {}),
    }),
    ...documentAbilities({ tenantId, person, runId }),
    ...templateAbilities({ tenantId, person, runId }),
    ...workspaceAbilities(),
    // The desk: run_shell, the workspace files, the screen. Fails closed
    // without a runner; the desktop family additionally rides the desktop
    // feature inside deskAbilities.
    ...deskAbilities({ tenantId, person, runId, features: deskFeatures }),
    ...(deskFeatures.desk ? toolAbilities({ tenantId, person, runId }) : []),
    // The browser lives in the desk (tier 1 — no screen needed), so it needs
    // the machine, not the desktop feature.
    ...(deskSupported() && deskFeatures.desk ? browserAbilities({ tenantId, person, runId }) : []),
    ...(deskFeatures.remoteComputers ? remoteComputerAbilities({ tenantId, person, runId }) : []),
    ...assignmentAbilities({
      tenantId,
      person,
      source: args.assignmentSource ?? { kind: 'manual' },
      ...(args.counterparty ? { counterparty: args.counterparty } : {}),
    }),
    // Self-scheduling follows the proactivity dial: an agent set to react only
    // answers what reaches it, and has no business booking its own future work.
    ...((person.proactivity ?? 'duties') !== 'reactive'
      ? schedulingAbilities({ tenantId, person, runId })
      : []),
    // The conversation's dashboard belongs to runs that have a conversation
    // to keep it in — chat turns, and duty runs with provenance. Without a
    // thread there is no tab, and the tools would provision orphans.
    ...(args.chatThreadId
      ? dashboardAbilities({ tenantId, person, runId, chatThreadId: args.chatThreadId })
      : []),
    ...integrations.abilities,
  ]
  return {
    abilities,
    integrationFailures: integrations.failures,
    secrets: integrations.secrets,
    close: integrations.close,
  }
}
