import { issueService } from './auth.mjs';
import { delay, unavailable } from './http.mjs';

export function peerClient({ secret, name, peers, fetcher = fetch, clock = Date.now }) {
  const failures = new Map();
  return async (target, path, scope, correlationId) => {
    if (!peers[target]) throw unavailable();
    const state = failures.get(target) ?? { count: 0, until: 0 };
    if (state.until > clock()) throw unavailable();
    if (state.until) {
      state.count = 0;
      state.until = 0;
    }
    const headers = {
      authorization: 'Bearer ' + issueService(secret, name, target, scope),
      'x-correlation-id': correlationId
    };
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const res = await fetcher(peers[target] + path, { headers, signal: AbortSignal.timeout(250) });
        if (res.status !== 503) {
          const result = { status: res.status, data: await res.json() };
          failures.delete(target);
          return result;
        }
        await res.body?.cancel();
      } catch {
        // Network errors and timeouts are retried once.
      }
      if (attempt === 0) await delay(50);
    }
    state.count += 1;
    if (state.count >= 5) state.until = clock() + 30_000;
    failures.set(target, state);
    throw unavailable();
  };
}
