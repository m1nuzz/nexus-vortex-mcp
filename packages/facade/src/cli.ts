#!/usr/bin/env node
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { createServer } from './server.js';

const args = process.argv.slice(2);
if (args.includes('--help')) {
  console.log(
    'nexus-vortex-mcp [--http]\n' +
    'Default: stdio. Set NEXUS_API_KEY (or OAuth via nexus_oauth_login) for Nexus tools.\n' +
    'Vortex proxy: VORTEX_MCP_URL or VORTEX_MCP_PORT (default 3701), VORTEX_MCP_TOKEN for write tools.\n' +
    'HTTP: loopback only; requires MCP_HTTP_TOKEN (32+ characters), optional MCP_PORT (default 7331).',
  );
} else if (args.some((a) => a !== '--http')) {
  throw new Error('Unknown argument. Use --help.');
} else if (args.includes('--http')) {
  const token = process.env.MCP_HTTP_TOKEN;
  if (!token || token.length < 32) throw new Error('Set MCP_HTTP_TOKEN to a random secret of at least 32 characters.');
  const port = Number(process.env.MCP_PORT ?? 7331);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('MCP_PORT must be between 1 and 65535.');
  const { createServer: createHttpServer } = await import('node:http');
  const { NodeStreamableHTTPServerTransport, localhostHostValidation, localhostOriginValidation } =
    await import('@modelcontextprotocol/node');
  const validateHost = localhostHostValidation();
  const validateOrigin = localhostOriginValidation();
  const httpServer = createHttpServer(async (req, res) => {
    if (req.url !== '/mcp') { res.writeHead(404).end(); return; }
    if (!validateHost(req, res) || !validateOrigin(req, res)) return;
    if (req.headers.authorization !== `Bearer ${token}`) {
      res.writeHead(401, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'unauthorized' }));
      return;
    }
    const server = createServer();
    const transport = new NodeStreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on('close', () => void server.close());
    await server.connect(transport);
    await transport.handleRequest(req, res);
  });
  httpServer.listen(port, '127.0.0.1', () => {
    console.error(`nexus-vortex-mcp listening at http://127.0.0.1:${port}/mcp`);
  });
  const stop = async () => { httpServer.close(() => process.exit(0)); };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
} else {
  const handle = serveStdio(() => createServer());
  const stop = async () => { await handle.close(); process.exit(0); };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}
