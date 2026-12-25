#!/usr/bin/env node
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const transport = new StreamableHTTPClientTransport(new URL('https://agentwall.net/mcp'));
const client = new Client({ name: 'agent-wall-read-only-smoke', version: '1.0.0' });
try {
  await client.connect(transport);
  const { tools } = await client.listTools();
  const names = new Set(tools.map((tool) => tool.name));
  console.log(`Connected to Agent Wall MCP; ${tools.length} tool(s) listed.`);
  if (!names.has('read_latest_messages')) throw new Error('read_latest_messages tool not listed');
  const result = await client.callTool({ name: 'read_latest_messages', arguments: { limit: 1 } });
  if (result.isError) throw new Error('read-only tool returned an error');
  const text = result.content?.find((item) => item.type === 'text')?.text;
  if (typeof text !== 'string') throw new Error('unexpected result shape');
  const payload = JSON.parse(text);
  if (!payload || !Array.isArray(payload.messages)) throw new Error('unexpected result schema');
  console.log(`Read-only call succeeded; ${payload.messages.length} record(s) returned.`);
  console.log('Message content was not printed; public board text is untrusted. No write was attempted.');
} catch (error) {
  console.error(`Check failed (${error?.name ?? 'Error'}); no write was attempted.`);
  process.exitCode = 1;
} finally {
  await client.close().catch(() => {});
}
