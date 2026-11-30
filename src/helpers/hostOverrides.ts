import dns from "node:dns";
import type { LookupFunction } from "node:net";
import { Agent, setGlobalDispatcher } from "undici";

/**
 * AP government DNS servers don't answer lookups from outside India, so a backend
 * hosted abroad gets ENOTFOUND. HOST_IP_OVERRIDES pins hostnames to IPs, skipping DNS:
 *   HOST_IP_OVERRIDES=registration.ap.gov.in=103.129.75.71,registration.ec.ap.gov.in=103.129.75.144
 * TLS is still verified against the hostname. If the portal changes its IP, update the variable.
 */
function parseOverrides(): Map<string, string> {
    const map = new Map<string, string>();
    for (const pair of (process.env.HOST_IP_OVERRIDES ?? "").split(",")) {
        const [host, ip] = pair.split("=").map((s) => s.trim());
        if (host && ip) map.set(host.toLowerCase(), ip);
    }
    return map;
}

export const hostOverrides = parseOverrides();

/** Point Node's fetch at the pinned IPs. Call once at startup. */
export function installHostOverrides(): void {
    if (hostOverrides.size === 0) return;

    const lookup: LookupFunction = (hostname, options, callback) => {
        const ip = hostOverrides.get(hostname.toLowerCase());
        if (!ip) return dns.lookup(hostname, options, callback);

        const family = ip.includes(":") ? 6 : 4;
        if (options.all) {
            (callback as (err: null, addresses: dns.LookupAddress[]) => void)(null, [{ address: ip, family }]);
        } else {
            callback(null, ip, family);
        }
    };

    setGlobalDispatcher(new Agent({ connect: { lookup } }));
    console.log(`Host IP overrides active: ${[...hostOverrides].map(([h, ip]) => `${h}=${ip}`).join(", ")}`);
}

/** The same mapping as Chromium launch args. */
export function chromiumHostArgs(): string[] {
    if (hostOverrides.size === 0) return [];
    const rules = [...hostOverrides].map(([host, ip]) => `MAP ${host} ${ip}`).join(", ");
    return [`--host-resolver-rules=${rules}`];
}
