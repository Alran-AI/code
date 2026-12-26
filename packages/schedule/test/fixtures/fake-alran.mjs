/** Stands in for `alran exec` in the runner tests. The prompt says what happens. */
import { appendFileSync } from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
let prompt = '';
for await (const chunk of process.stdin) prompt += chunk;
appendFileSync(path.join(process.env.ALRAN_DATA_DIR, 'fake-alran.jsonl'), `${JSON.stringify({ args, prompt, scheduled: process.env.ALRAN_SCHEDULED_RUN })}\n`);

const result = (status, extra) =>
  process.stdout.write(
    `${JSON.stringify({
      schemaVersion: 1,
      type: 'exec.result',
      sessionId: 'session-1',
      status,
      model: { providerId: 'custom_provider:mock', modelId: 'm' },
      usage: { inputTokens: 1_000_000, outputTokens: 500_000, totalTokens: 1_500_000 },
      ...extra,
    })}\n`,
  );

if (prompt === 'succeed') result('succeeded', { output: 'all done' });
else if (prompt === 'fail') {
  result('failed', { error: { message: 'the model refused' } });
  process.exitCode = 4;
} else if (prompt === 'run out') result('timeout', { error: { message: 'Run timeout' } });
else if (prompt === 'crash') {
  process.stderr.write('something broke\n');
  process.exitCode = 70;
} else setInterval(() => {}, 1_000);
