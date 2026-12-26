/** The web server with a mock ACP agent, for tests that need data no real turn could make quickly. */
import { fileURLToPath } from 'node:url';

import { startWebServer } from '../../src/server/server.ts';

const [dataDir, assetsDir] = process.argv.slice(2);
const server = await startWebServer({
  dataDir,
  host: '127.0.0.1',
  port: 0,
  version: 'test',
  assetsDir,
  alran: [process.execPath, fileURLToPath(new URL('../fixtures/mock-acp-agent.mjs', import.meta.url))],
  env: process.env,
});
process.stdout.write(`${server.port} ${server.token}\n`);
process.on('SIGTERM', () => void server.close().then(() => process.exit(0)));
