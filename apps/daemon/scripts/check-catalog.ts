// Maintenance script to verify that every remote MCP server in catalog/official.json is reachable
// and advertises valid OAuth 2.1 discovery metadata (RFC 9728 / RFC 8414) and/or DCR (RFC 7591).
// Run manually or in scheduled CI: `pnpm --filter @quokka/daemon check:catalog`
import { discoverOAuth } from '../src/mcp/oauth.ts';
import { loadOfficialCatalog } from '../src/plugins/catalog.ts';

async function main(): Promise<void> {
  const catalog = loadOfficialCatalog();
  let failures = 0;

  for (const entry of catalog.plugins) {
    if (entry.server.transport !== 'http') continue;
    const { url, auth } = entry.server;
    process.stdout.write(`Checking ${entry.id} (${url})... `);
    try {
      const probe = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
        signal: AbortSignal.timeout(10_000),
      });
      if (auth === 'oauth') {
        const meta = await discoverOAuth(url);
        if (!meta) {
          failures++;
          console.log(`FAIL (HTTP ${probe.status}, no OAuth discovery metadata)`);
          continue;
        }
        const dcr = meta.registrationEndpoint ? 'DCR' : 'no-DCR';
        console.log(`OK (HTTP ${probe.status}, OAuth: ${meta.authorizationEndpoint}, ${dcr})`);
      } else {
        console.log(`OK (HTTP ${probe.status})`);
      }
    } catch (err) {
      failures++;
      console.log(`FAIL (${(err as Error).message})`);
    }
  }

  if (failures > 0) {
    process.exitCode = 1;
  }
}

void main();
