import { lookup, type LookupAddress, type LookupOptions } from "node:dns";
import { request as httpsRequest } from "node:https";
import { BlockList, isIP } from "node:net";
export type WebhookTransport = (url: string, options: RequestInit) => Promise<Response>;

const blockedIpv4 = new BlockList();
for (const [address, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8],
  ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24],
  ["192.0.2.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15],
  ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 4],
  ["240.0.0.0", 4]
] as const) blockedIpv4.addSubnet(address, prefix, "ipv4");
const blockedIpv6 = new BlockList();
for (const [address, prefix] of [
  ["2001::", 32], ["2001:10::", 28], ["2001:db8::", 32],
  ["2002::", 16], ["3fff::", 20]
] as const) blockedIpv6.addSubnet(address, prefix, "ipv6");

function publicIp(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return !blockedIpv4.check(address, "ipv4");
  if (family !== 6 || blockedIpv6.check(address, "ipv6")) return false;
  // Global unicast only; this excludes loopback, mapped IPv4, link-local,
  // unique-local, multicast and IPv6 translation ranges.
  const first = Number.parseInt(address.split(":", 1)[0]!, 16);
  return first >= 0x2000 && first <= 0x3fff;
}

type ResolveAll = (host: string, callback: (error: NodeJS.ErrnoException | null, addresses: LookupAddress[]) => void) => void;
const resolveAll: ResolveAll = (host, callback) => lookup(host, { all: true }, callback);

/** Node requests either a list or a scalar depending on its socket options. */
export function publicWebhookLookup(
  host: string,
  options: LookupOptions,
  callback: (error: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void,
  resolve: ResolveAll = resolveAll
): void {
  resolve(host, (error, addresses) => {
    if (error) return callback(error, options.all ? [] : "", 0);
    if (!addresses.length || addresses.some((entry) => !publicIp(entry.address))) {
      return callback(new Error("Webhook destination must be a public HTTPS endpoint"), options.all ? [] : "", 0);
    }
    if (options.all) callback(null, addresses);
    else callback(null, addresses[0]!.address, addresses[0]!.family);
  });
}

/** Resolve at connection time and pin the socket to a vetted public address. */
export async function secureWebhookFetch(rawUrl: string, options: RequestInit): Promise<Response> {
  const url = new URL(rawUrl);
  if (url.protocol !== "https:" || url.username || url.password) {
    throw new Error("Webhook destination must be a public HTTPS endpoint");
  }
  const hostname = url.hostname.replace(/^\[|\]$/g, "");
  if (isIP(hostname) && !publicIp(hostname)) {
    throw new Error("Webhook destination must be a public HTTPS endpoint");
  }
  return new Promise<Response>((resolve, reject) => {
    const req = httpsRequest(url, {
      method: "POST", agent: false, signal: options.signal ?? undefined,
      headers: Object.fromEntries(new Headers(options.headers).entries()),
      lookup: publicWebhookLookup
    }, (response) => {
      const status = response.statusCode ?? 502;
      response.destroy();
      resolve(new Response(null, { status: status >= 200 && status <= 599 ? status : 502 }));
    });
    req.once("error", reject);
    req.end(options.body as string | undefined);
  });
}

export function allowedWebhookUrl(rawUrl: string): boolean {
  try {
    const url = new URL(rawUrl);
    if (url.protocol !== "https:" || url.username || url.password) return false;
    const hostname = url.hostname.replace(/^\[|\]$/g, "");
    return !isIP(hostname) || publicIp(hostname);
  } catch { return false; }
}
