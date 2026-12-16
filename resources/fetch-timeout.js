export const REQUEST_TIMEOUT_MS = 10 * 1000;

/** fetch() that gives up (rejecting with a TimeoutError) instead of hanging when the server is unresponsive */
export function fetchWithTimeout(url, init = {}, timeoutMs = REQUEST_TIMEOUT_MS) {
  return fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
}
