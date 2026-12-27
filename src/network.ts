import { isIP } from "node:net";
import { Agent, EnvHttpProxyAgent, setGlobalDispatcher, type Dispatcher } from "undici";

/** `http://` goes to the proxy as a plain request; only `https://` needs a tunnel. */
const PROXY_OPTIONS = { proxyTunnel: false };

/**
 * Time to open a connection. The default of undici (10 s) is too short for a slow or busy
 * network: the request failed before reaching a provider that was working.
 */
const CONNECT = { timeout: 30_000 };

/** Code of the error of every request while a proxy variable holds something that is not an address. */
export const INVALID_PROXY = "ERR_INVALID_PROXY";

/** `127.0.0.1:8080`, without a scheme, is how many programs accept it: it means `http://`. */
function proxyAddress(...names: [string, string]): string | undefined {
  const value = (process.env[names[0]] ?? process.env[names[1]])?.trim();
  return !value || /^[a-z][a-z\d+.-]*:\/\//i.test(value) ? value : `http://${value}`;
}

function proxyAgent(options: EnvHttpProxyAgent.Options): EnvHttpProxyAgent {
  try {
    return new EnvHttpProxyAgent({
      ...PROXY_OPTIONS,
      connect: CONNECT,
      proxyTls: CONNECT,
      httpProxy: proxyAddress("http_proxy", "HTTP_PROXY"),
      httpsProxy: proxyAddress("https_proxy", "HTTPS_PROXY"),
      ...options,
    });
  } catch {
    // Without the value: it may carry a password.
    throw Object.assign(new Error("o endereço em HTTP_PROXY ou HTTPS_PROXY é inválido"), { code: INVALID_PROXY });
  }
}

/**
 * Makes every `fetch` follow HTTP_PROXY, HTTPS_PROXY and NO_PROXY, which Node ignores on its own.
 * The other time limits of undici are off: a model may think for minutes without sending a byte, and
 * whoever calls already has limits of its own (`providers/http.ts`).
 * With an invalid proxy the requests fail, instead of leaving without it; the program still opens.
 */
export function applyNetworkSettings(): void {
  try {
    setGlobalDispatcher(proxyAgent({ headersTimeout: 0, bodyTimeout: 0 }));
  } catch (error) {
    setGlobalDispatcher(new Agent().compose(() => () => { throw error; }));
  }
}

function hasProxy(): boolean {
  return ["HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy"].some((name) => Boolean(process.env[name]));
}

/** Whether NO_PROXY covers the host of `url`, by the same rules as undici. */
function skipsProxy(url: URL): boolean {
  const host = url.hostname.toLowerCase();
  const port = url.port || (url.protocol === "https:" ? "443" : "80");
  return (process.env.no_proxy ?? process.env.NO_PROXY ?? "").split(/[,\s]+/).filter(Boolean).some((entry) => {
    if (entry === "*") return true;
    const [, name = entry, only] = /^(.+):(\d+)$/.exec(entry) ?? [];
    const suffix = name.replace(/^\*?\./, "").toLowerCase();
    return (!only || only === port) && (host === suffix || host.endsWith(`.${suffix}`));
  });
}

/**
 * Connects to `address` whatever the DNS says, keeping the Host header and the name the TLS
 * certificate is checked against. It cannot be done from outside: the `fetch` of Node drops a
 * `Host` header. One per request: a connection kept open would be reused by address, even for
 * another host whose certificate was not checked.
 */
export function pinnedDispatcher(address: string): Dispatcher & { address: string } {
  const direct = new Agent({ pipelining: 0, connect: CONNECT });
  const base = hasProxy() ? proxyAgent({ pipelining: 0 }) : direct;
  const pinned = base.compose((dispatch) => (opts, handler) => {
    const target = new URL(String(opts.origin));
    // Decided here, by the name: after this the agent only sees the IP.
    const send: typeof dispatch = skipsProxy(target) ? (o, h) => direct.dispatch(o, h) : dispatch;
    const { host, hostname } = target;
    target.hostname = isIP(address) === 6 ? `[${address}]` : address;
    const headers = Array.isArray(opts.headers) ? [...opts.headers, "host", host] : { ...(opts.headers as Record<string, string>), host };
    return send({ ...opts, origin: target.origin, servername: hostname, headers } as Dispatcher.DispatchOptions, handler);
  });
  return Object.assign(pinned, { address });
}
