#!/usr/bin/env node
/** A stand-in for `codex exec --json ... -c mcp_servers.skydive.url=... <goal>`. */
import { actThroughMcp, hang, logInvocation } from './fake-plan-common.js';

const args = process.argv.slice(2);
if (!args.length) process.exit(0); // `node --test` also runs fixtures; only plan tests pass arguments
logInvocation(args);
const out = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);
const goal = args.at(-1);
const cfg = Object.fromEntries(args.flatMap((a, i) => (args[i - 1] === '-c' ? [a.split('=')] : []))
  .map(([k, ...v]) => [k, JSON.parse(v.join('='))]));
const url = cfg['mcp_servers.skydive.url'];
const token = process.env[cfg['mcp_servers.skydive.bearer_token_env_var']];

if (goal.includes('[not-signed-in]')) {
  process.stderr.write('Error: Not logged in. Run `codex login` or set CODEX_API_KEY.\n');
  process.exit(1);
}
out({ type: 'thread.started', thread_id: 'th1' });
out({ type: 'turn.started' });
if (goal.includes('[usage-limit]')) {
  out({ type: 'turn.failed', error: { message: 'You have hit your usage limit. Try again later.' } });
  process.exit(1);
}
out({ type: 'item.completed', item: { id: 'i0', type: 'agent_message', text: 'Looking at the screen.' } });
if (goal.includes('[hang]')) { await hang(); process.exit(130); }
await actThroughMcp(url, { authorization: `Bearer ${token}` });
out({ type: 'item.completed', item: { id: 'i1', type: 'mcp_tool_call', server: 'skydive', tool: 'click', status: 'completed' } });
out({ type: 'item.completed', item: { id: 'i2', type: 'agent_message', text: 'Clicked the corner.' } });
out({ type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } });
