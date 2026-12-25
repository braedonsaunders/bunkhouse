import { runTsx } from './run-tsx.mjs'

const tests = [
  'authorization',
  'redaction',
  'pg-json',
  'mcp-token-renewal',
  'governance',
  'approval-presentation',
  'compaction',
  'breaker',
  'call-tones',
  'duties',
  'org',
  'assignment',
  'tools',
  'mailbox',
  'netsuite-shim',
  'netsuite-rest',
  'http-system',
  'system-credentials',
  'internal-addresses',
  'call-speech-gate',
  'memory-query',
  'memory-resilience',
  'call-speech-acts',
  'skills',
  'backdrop',
  'page-reading',
  'desk',
  'desk-marks',
  'chat-replay',
  'duty-delivery',
  'subagents',
  'delivery-targets',
  'chat',
  'chat-dispatch',
  'chat-dashboard',
  'lifecycle',
  'product-ui',
  'acp-boundary',
  'release-discipline',
]

for (const name of tests) {
  const code = await runTsx([`scripts/${name}.test.mts`], {
    nodeOptions: ['--import=./scripts/pin-test-env.mjs', '--conditions=react-server'],
  })
  if (code !== 0) process.exit(code)
}
