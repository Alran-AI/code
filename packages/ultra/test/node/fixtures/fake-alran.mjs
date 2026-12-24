// Stands in for `alran exec`: does what the prompt says, then asks its model once.
import { execSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const flag = (name) => process.argv[process.argv.indexOf(name) + 1];
const { script, ask = true, exit = 0 } = JSON.parse(readFileSync(0, 'utf8'));
let output = '';
try {
  output = execSync(script, { cwd: flag('--cwd'), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
} catch (error) {
  output = `${error.stdout}${error.stderr}`;
}
if (ask) {
  const config = JSON.parse(readFileSync(flag('--config'), 'utf8'));
  const { baseURL, apiKey } = config.custom_provider.ultra.options;
  const answer = await fetch(`${baseURL}/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({ messages: [] }),
  });
  if (!answer.ok) {
    console.log(JSON.stringify({ error: { message: `upstream ${answer.status}` } }));
    process.exit(4);
  }
}
console.log(JSON.stringify({ output: JSON.stringify({ output, args: process.argv.slice(2), env: Object.keys(process.env) }) }));
process.exit(exit);
