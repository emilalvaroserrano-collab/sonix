#!/usr/bin/env node
/** A stand-in for `claude -p ... --output-format stream-json --verbose --mcp-config <json>`. */
import { actThroughMcp, hang, logInvocation } from './fake-plan-common.js';

const args = process.argv.slice(2);
if (!args.length) process.exit(0); // `node --test` also runs fixtures; only plan tests pass arguments
logInvocation(args);
const out = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);
const goal = args[args.indexOf('-p') + 1];
const config = JSON.parse(args[args.indexOf('--mcp-config') + 1]);
const server = config.mcpServers.skydive;
const headers = Object.fromEntries(Object.entries(server.headers).map(([k, v]) => [k, v.replace(/\$\{(\w+)\}/g, (_, n) => process.env[n] ?? '')]));

out({ type: 'system', subtype: 'init', model: 'fake', mcp_servers: [{ name: 'skydive', status: 'connected' }], tools: ['mcp__skydive__click'] });
if (goal.includes('[not-signed-in]')) {
  out({ type: 'result', subtype: 'success', is_error: true, result: 'Not logged in · Please run /login' });
  process.exit(1);
}
if (goal.includes('[usage-limit]')) {
  out({ type: 'system', subtype: 'api_retry', error: 'rate_limit', attempt: 1 });
  out({ type: 'result', subtype: 'error_during_execution', is_error: true, result: 'Claude usage limit reached. Your limit will reset at 5pm.' });
  process.exit(1);
}
out({ type: 'assistant', message: { content: [{ type: 'text', text: 'Looking at the screen.' }] } });
if (goal.includes('[hang]')) { await hang(); process.exit(130); }
const { click } = await actThroughMcp(server.url, headers);
out({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name: 'mcp__skydive__click', input: { x: 5, y: 5 } }] } });
out({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: click.content }] } });
out({ type: 'assistant', message: { content: [{ type: 'text', text: 'Clicked the corner.' }] } });
out({ type: 'result', subtype: 'success', is_error: false, result: 'Clicked the corner.', num_turns: 3 });
