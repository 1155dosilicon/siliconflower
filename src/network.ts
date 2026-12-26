import { isIP } from "node:net";
import { Agent, EnvHttpProxyAgent, setGlobalDispatcher, type Dispatcher } from "undici";

/** `http://` goes to the proxy as a plain request; only `https://` needs a tunnel. */
const PROXY_OPTIONS = { proxyTunnel: false };

/**
 * Time to open a connection. The default of undici (10 s) is too short for a slow or busy
 * network: the request failed before reaching a provider that was working.
 */
const CONNECT = { timeout: 30_000 };

/**
 * Makes every `fetch` follow HTTP_PROXY, HTTPS_PROXY and NO_PROXY, which Node ignores on its own.
 * The other time limits of undici are off: a model may think for minutes without sending a byte, and
 * whoever calls already has limits of its own (`providers/http.ts`).
 */
export function applyNetworkSettings(): void {
  setGlobalDispatcher(new EnvHttpProxyAgent({ ...PROXY_OPTIONS, connect: CONNECT, proxyTls: CONNECT, headersTimeout: 0, bodyTimeout: 0 }));
}

function hasProxy(): boolean {
  return ["HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy"].some((name) => Boolean(process.env[name]));
}

/**
 * Connects to `address` whatever the DNS says, keeping the Host header and the name the TLS
 * certificate is checked against. It cannot be done from outside: the `fetch` of Node drops a
 * `Host` header. One per request: a connection kept open would be reused by address, even for
 * another host whose certificate was not checked.
 */
export function pinnedDispatcher(address: string): Dispatcher & { address: string } {
  const base = hasProxy() ? new EnvHttpProxyAgent({ ...PROXY_OPTIONS, pipelining: 0 }) : new Agent({ pipelining: 0 });
  const pinned = base.compose((dispatch) => (opts, handler) => {
    const target = new URL(String(opts.origin));
    const { host, hostname } = target;
    target.hostname = isIP(address) === 6 ? `[${address}]` : address;
    const headers = Array.isArray(opts.headers) ? [...opts.headers, "host", host] : { ...(opts.headers as Record<string, string>), host };
    return dispatch({ ...opts, origin: target.origin, servername: hostname, headers } as Dispatcher.DispatchOptions, handler);
  });
  return Object.assign(pinned, { address });
}
