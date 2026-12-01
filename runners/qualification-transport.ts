import { AsyncLocalStorage } from 'node:async_hooks';

/** Scope target traffic to this run before sending even a fixture credential. */
type Permit = { origin: string; expiresAt: number };
const active = new AsyncLocalStorage<Permit>();
export function withControlledTarget<T>(origin: string, expiresAt: string, operation: () => Promise<T>): Promise<T> {
  return active.run({ origin, expiresAt: Date.parse(expiresAt) }, operation);
}
export const qualificationFetch: typeof fetch = async (input, options) => {
  const permit = active.getStore();
  if (!permit) return fetch(input, options);
  const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
  const remaining = permit.expiresAt - Date.now();
  if (url.origin !== permit.origin || url.username || url.password || !(remaining > 0)) throw new Error('Request outside the controlled qualification target or window.');
  const deadline = AbortSignal.timeout(Math.min(remaining, 2147483647));
  const signal = options?.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
  return fetch(input, { ...options, redirect: 'error', signal });
};
