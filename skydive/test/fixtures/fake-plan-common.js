/**
 * Shared by the fake `claude` and `codex` programs: log the invocation, then act through the MCP
 * endpoint like the real CLIs would (screenshot, then click). Tags in the goal choose a behaviour:
 * [not-signed-in], [hang], [usage-limit].
 */
import { appendFileSync } from 'node:fs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

export function logInvocation(args) {
  if (!process.env.FAKE_PLAN_LOG) return;
  const keys = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'OPENAI_API_KEY', 'CODEX_API_KEY', 'SKYDIVE_TOKEN', 'SKYDIVE_MCP_TOKEN'];
  const env = Object.fromEntries(keys.map((k) => [k, k in process.env]));
  appendFileSync(process.env.FAKE_PLAN_LOG, `${JSON.stringify({ args, cwd: process.cwd(), env })}\n`);
}

export async function actThroughMcp(url, headers) {
  const client = new Client({ name: 'fake-plan-cli', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers } }));
  const shot = await client.callTool({ name: 'screenshot', arguments: {} });
  const click = await client.callTool({ name: 'click', arguments: { x: 5, y: 5 } });
  await client.close();
  return { shot, click };
}

/** Resolve on SIGINT (the turn ends), like the real CLIs. */
export const hang = () => new Promise((resolve) => { process.on('SIGINT', resolve); setInterval(() => {}, 1000); });
