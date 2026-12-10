// Child process used by tokenSession.test.ts: one independent CLI process asking for an access token.
import { openStore } from '../../src/auth/storage.js';
import { createTokenSession } from '../../src/auth/credentials.js';

const [apiUrl, profile] = process.argv.slice(2) as [string, string];
const env = process.env;
const store = openStore({ keyring: null, insecureStorage: true, warn: () => {}, env });
const session = createTokenSession({ profileId: profile, apiUrl, env, store, fetchImpl: fetch });
try {
  console.log(JSON.stringify({ token: await session.getAccessToken() }));
} catch (err) {
  console.log(JSON.stringify({ error: (err as { code?: string }).code ?? String(err) }));
  process.exitCode = 1;
}
