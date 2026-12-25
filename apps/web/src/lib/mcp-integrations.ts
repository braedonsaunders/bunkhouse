import 'server-only'
import { and, eq, sql } from 'drizzle-orm'
import {
  tenantSettings,
  MCP_HEALTH_KEY,
  MCP_INTEGRATIONS_KEY,
  type McpIntegrationEntry,
  type McpSystemHealth,
} from '../db/schema'
import { db } from '../db/client'

/**
 * Where the tenant's MCP connections live. Kept apart from the ability
 * assembly and the OAuth flow so both can read and write the same record
 * without importing each other.
 */

export async function listMcpIntegrations(tenantId: string): Promise<McpIntegrationEntry[]> {
  const app = db()
  const [row] = await app.db
    .select({ value: tenantSettings.value })
    .from(tenantSettings)
    .where(and(eq(tenantSettings.tenantId, tenantId), eq(tenantSettings.key, MCP_INTEGRATIONS_KEY)))
  return (row?.value as McpIntegrationEntry[] | undefined) ?? []
}

export async function saveMcpIntegrations(tenantId: string, entries: McpIntegrationEntry[]): Promise<void> {
  const app = db()
  await app.db
    .insert(tenantSettings)
    .values({ tenantId, key: MCP_INTEGRATIONS_KEY, value: entries })
    .onConflictDoUpdate({
      target: [tenantSettings.tenantId, tenantSettings.key],
      set: { value: entries, updatedAt: new Date() },
    })
}

/**
 * Change the list from what it says at the moment of writing.
 *
 * The list is one row, so saving a copy read earlier undoes whatever anyone
 * else saved in between — and a sign-in being renewed holds its copy across a
 * request to the provider. The row is locked and read again here instead. Call
 * inside `withTenant`, which is what holds the lock until the write commits.
 */
export async function updateMcpIntegrations(
  tenantId: string,
  change: (entries: McpIntegrationEntry[]) => McpIntegrationEntry[],
): Promise<void> {
  const app = db()
  const [row] = await app.db
    .select({ value: tenantSettings.value })
    .from(tenantSettings)
    .where(and(eq(tenantSettings.tenantId, tenantId), eq(tenantSettings.key, MCP_INTEGRATIONS_KEY)))
    .for('update')
  await saveMcpIntegrations(tenantId, change((row?.value as McpIntegrationEntry[] | undefined) ?? []))
}

/**
 * Advisory-lock namespace for connection credentials. Paired with a hash of the
 * connection's key so two features cannot collide on the same lock id.
 */
const CREDENTIAL_LOCK_NAMESPACE = 0x6d63

/** Hold one connection's credential until the surrounding `withTenant` ends, across every copy of the app. */
export async function lockConnectionCredential(tenantId: string, slug: string): Promise<void> {
  const key = `${tenantId}:${slug}`
  await db().db.execute(sql`select pg_advisory_xact_lock(${CREDENTIAL_LOCK_NAMESPACE}, hashtext(${key}))`)
}

export type McpHealthBySlug = Record<string, McpSystemHealth>

export async function readMcpHealth(tenantId: string): Promise<McpHealthBySlug> {
  const app = db()
  const [row] = await app.db
    .select({ value: tenantSettings.value })
    .from(tenantSettings)
    .where(and(eq(tenantSettings.tenantId, tenantId), eq(tenantSettings.key, MCP_HEALTH_KEY)))
  return (row?.value as McpHealthBySlug | undefined) ?? {}
}

/**
 * Record how one system answered, merging in the database rather than in this
 * process. Two checks finishing together — the housekeeping pass and an
 * operator opening the Tools tab — would otherwise each write the whole map
 * from its own stale copy and drop the other's result. `jsonb ||` merges the
 * one key server-side, so neither has to have read the other first.
 */
export async function recordMcpHealth(
  tenantId: string,
  slug: string,
  health: McpSystemHealth,
): Promise<void> {
  const app = db()
  const patch = JSON.stringify({ [slug]: health })
  await app.db
    .insert(tenantSettings)
    .values({ tenantId, key: MCP_HEALTH_KEY, value: { [slug]: health } })
    .onConflictDoUpdate({
      target: [tenantSettings.tenantId, tenantSettings.key],
      set: {
        value: sql`coalesce(${tenantSettings.value}, '{}'::jsonb) || ${patch}::jsonb`,
        updatedAt: new Date(),
      },
    })
}

/** Drop a disconnected system's health so a later reconnect starts unjudged. */
export async function forgetMcpHealth(tenantId: string, slug: string): Promise<void> {
  const app = db()
  await app.db
    .update(tenantSettings)
    .set({ value: sql`coalesce(${tenantSettings.value}, '{}'::jsonb) - ${slug}`, updatedAt: new Date() })
    .where(and(eq(tenantSettings.tenantId, tenantId), eq(tenantSettings.key, MCP_HEALTH_KEY)))
}
