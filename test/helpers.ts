import type { AddressInfo } from 'node:net';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createApp } from '../src/http/app.js';
import { createServices, type Services } from '../src/services/index.js';

export interface TestServer {
  base: string;
  services: Services;
  close: () => Promise<void>;
}

export async function startServer(): Promise<TestServer> {
  const services = await createServices(':memory:');
  const { app } = createApp(services);
  const server = app.listen(0);
  await new Promise((r) => server.once('listening', r));
  const { port } = server.address() as AddressInfo;
  return {
    base: `http://127.0.0.1:${port}`,
    services,
    close: () => new Promise<void>((r) => server.close(() => r())).then(() => services.db.close()),
  };
}

export async function evalToken(base: string, profile: Record<string, unknown>): Promise<string> {
  const res = await fetch(`${base}/api/eval/token`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(profile) });
  if (res.status !== 201) throw new Error(`eval token failed: ${res.status} ${await res.text()}`);
  return ((await res.json()) as any).token;
}

export async function mcpClient(base: string, token: string) {
  const client = new Client({ name: 'test', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r: any = await client.callTool({ name, arguments: args });
    if (r.isError) return { ok: false as const, error: JSON.parse(r.content[0].text).error, data: null as any };
    return { ok: true as const, data: r.structuredContent as any, error: null as any };
  };
  return { client, call };
}
