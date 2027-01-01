import { startCollabTestServer } from './collabTestServer';

const port = Number(process.env.COLLAB_TEST_PORT ?? 8787);

const server = await startCollabTestServer(port);
console.log(`[collab-test-server] listening on http://127.0.0.1:${server.port}`);

let closing = false;
const shutdown = () => {
  if (closing) return;
  closing = true;
  const forceExit = setTimeout(() => process.exit(0), 1500);
  forceExit.unref();
  void server.close().finally(() => process.exit(0));
};

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
