import { runProcess, startTestDatabase } from './test-database.mts'

const database = await startTestDatabase()

try {
  const env = {
    BUNKHOUSE_TEST_DB_URL: database.adminUrl,
    BUNKHOUSE_TEST_APP_URL: database.appUrl,
    BUNKHOUSE_TEST_SUPER_URL: database.superUrl,
  }
  await runProcess('pnpm', ['exec', 'tsx', 'scripts/db-claims.test.mts'], env)
  await runProcess(
    process.execPath,
    ['scripts/run-tsx.mjs', '--node-option=--conditions=react-server', 'scripts/netsuite-connection.test.mts'],
    env,
  )
} finally {
  await database.stop()
}
