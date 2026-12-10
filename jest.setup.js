import { TextEncoder, TextDecoder } from 'util';

if (typeof global.TextEncoder === 'undefined') {
  global.TextEncoder = TextEncoder;
}
if (typeof global.TextDecoder === 'undefined') {
  global.TextDecoder = TextDecoder;
}

// Keep OpenAI answer generation on the fake provider in unit tests.
process.env.OPENAI_ANSWER_PROVIDER = 'fake';
delete process.env.OPENAI_API_KEY;

// Protected AI routes require an internal token in middleware tests.
process.env.CAMP_SCOUT_API_TOKEN = 'test-api-token';

// One audit log file PER JEST WORKER. Test files run in parallel workers, and the audit log reads
// its file on first use after a reset, so a single shared file let one worker's entries show up in
// another worker's counts. Call resetAuditLog() with no argument so it clears this worker's file.
process.env.AI_AUDIT_LOG_PATH = `/tmp/camp-scout-ai-test-audit-${process.env.JEST_WORKER_ID ?? '0'}.jsonl`;
// AI budget persistence: in-memory SQLite for tests (no file, no dev-db bleed)
process.env.DATABASE_PATH = ':memory:';
