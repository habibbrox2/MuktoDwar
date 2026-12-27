/**
 * Outbound URL policy.
 *
 * The gateway is a client: every provider call is an outbound `fetch` whose
 * destination comes from configuration, and (for the connection test) from a
 * request body. Without a policy the process can be pointed at anything the
 * host can reach — cloud metadata endpoints, link-local devices, or an
 * internal admin console — which is server-side request forgery.
 *
 * The policy is intentionally narrow:
 *  - `http` or `https` only, and no endpoint may carry credentials in the URL.
 *  - Unspecified, link-local and cloud-metadata addresses are always refused.
 *  - Private ranges and loopback are refused unless the provider is one whose
 *    documented base URL lives there (Ollama, LM Studio, an explicit custom
 *    endpoint). The caller decides that, this module only enforces it.
 */

/** Raised when a URL is not acceptable as an outbound destination. */
export class UnsafeUrlError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'UnsafeUrlError';
    this.code = code;
  }
}

/** What a caller may reach. */
export interface OutboundUrlPolicy {
  /** Allow 127.0.0.0/8 and `localhost`. */
  readonly allowLoopback: boolean;
  /** Allow RFC1918 / ULA ranges. */
  readonly allowPrivateNetwork: boolean;
}

/** Defaults for a hosted provider: public internet only. */
export const PUBLIC_ONLY_POLICY: OutboundUrlPolicy = Object.freeze({
  allowLoopback: false,
  allowPrivateNetwork: false,
});

/** Policy for a provider that runs on this machine (Ollama, LM Studio). */
export const LOCAL_PROVIDER_POLICY: OutboundUrlPolicy = Object.freeze({
  allowLoopback: true,
  allowPrivateNetwork: false,
});

/** Policy for a self-hosted custom endpoint. */
export const SELF_HOSTED_POLICY: OutboundUrlPolicy = Object.freeze({
  allowLoopback: true,
  allowPrivateNetwork: true,
});

/** Longest URL the gateway will consider. */
const MAX_URL_LENGTH = 2048;

/** Host names that always identify a cloud metadata service. */
const METADATA_HOSTNAMES: readonly string[] = [
  'metadata',
  'metadata.google.internal',
  'metadata.goog',
  'instance-data',
  'instance-data.ec2.internal',
  '169.254.169.254',
];

/** Suffixes that resolve to a private or local zone. */
const PRIVATE_SUFFIXES: readonly string[] = ['.internal', '.local', '.localdomain', '.home.arpa', '.lan'];

/** Parse a dotted-quad IPv4 address into octets, or null. */
function parseIpv4(hostname: string): [number, number, number, number] | null {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(hostname);
  if (!match) return null;
  const octets = match.slice(1, 5).map((part) => Number(part));
  if (octets.some((octet) => !Number.isInteger(octet) || octet < 0 || octet > 255)) return null;
  return [octets[0]!, octets[1]!, octets[2]!, octets[3]!];
}

/** True when the host is an IPv6 literal (already stripped of brackets). */
function isIpv6Literal(hostname: string): boolean {
  return hostname.includes(':');
}

/** True for 127.0.0.0/8 and ::1. */
function isLoopbackAddress(hostname: string): boolean {
  if (hostname === '::1') return true;
  const octets = parseIpv4(hostname);
  return octets !== null && octets[0] === 127;
}

/** True for the unspecified address. */
function isUnspecifiedAddress(hostname: string): boolean {
  if (hostname === '::' || hostname === '0:0:0:0:0:0:0:0') return true;
  const octets = parseIpv4(hostname);
  return octets !== null && octets.every((octet) => octet === 0);
}

/** True for 169.254.0.0/16, fe80::/10 and the IPv4-mapped variants. */
function isLinkLocalAddress(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  if (lower.startsWith('fe8') || lower.startsWith('fe9') || lower.startsWith('fea') || lower.startsWith('feb')) {
    return true;
  }
  if (lower.startsWith('::ffff:')) {
    const mapped = parseIpv4(lower.slice('::ffff:'.length));
    return mapped !== null && mapped[0] === 169 && mapped[1] === 254;
  }
  const octets = parseIpv4(hostname);
  return octets !== null && octets[0] === 169 && octets[1] === 254;
}

/** True for RFC1918, CGNAT and IPv6 unique-local ranges. */
function isPrivateAddress(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  if (lower.startsWith('fc') || lower.startsWith('fd')) return true;
  if (lower.startsWith('::ffff:')) {
    const mapped = parseIpv4(lower.slice('::ffff:'.length));
    if (mapped) return isPrivateOctets(mapped);
  }
  const octets = parseIpv4(hostname);
  if (octets === null) return false;
  return isPrivateOctets(octets);
}

function isPrivateOctets([a, b]: [number, number, number, number]): boolean {
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  return false;
}

/**
 * Validate an outbound URL against a policy.
 *
 * @throws {UnsafeUrlError} when the URL must not be fetched.
 */
export function assertSafeOutboundUrl(rawUrl: string, policy: OutboundUrlPolicy): URL {
  if (rawUrl.length > MAX_URL_LENGTH) {
    throw new UnsafeUrlError('url_too_long', 'The provider URL is too long.');
  }
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new UnsafeUrlError('url_invalid', 'The provider URL is not a valid absolute URL.');
  }

  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new UnsafeUrlError('url_scheme', 'Only http and https provider URLs are allowed.');
  }
  if (url.username || url.password) {
    throw new UnsafeUrlError('url_credentials', 'A provider URL must not embed credentials.');
  }
  if (url.hash) {
    throw new UnsafeUrlError('url_fragment', 'A provider URL must not contain a fragment.');
  }

  // Node's URL keeps IPv6 literals bracketed inside `hostname`; normalise.
  const hostname = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!hostname) {
    throw new UnsafeUrlError('url_no_host', 'The provider URL has no host.');
  }

  if (METADATA_HOSTNAMES.includes(hostname)) {
    throw new UnsafeUrlError('url_metadata', 'Cloud metadata endpoints are never allowed.');
  }
  if (isUnspecifiedAddress(hostname)) {
    throw new UnsafeUrlError('url_unspecified', 'The provider URL points at an unspecified address.');
  }
  if (isLinkLocalAddress(hostname)) {
    throw new UnsafeUrlError('url_link_local', 'Link-local and metadata addresses are never allowed.');
  }

  const loopback = isLoopbackAddress(hostname) || hostname === 'localhost' || hostname.endsWith('.localhost');
  if (loopback && !policy.allowLoopback) {
    throw new UnsafeUrlError('url_loopback', 'This provider must use a public endpoint, not loopback.');
  }

  const privateAddress = isPrivateAddress(hostname) || PRIVATE_SUFFIXES.some((suffix) => hostname.endsWith(suffix));
  if (privateAddress && !policy.allowPrivateNetwork && !loopback) {
    throw new UnsafeUrlError('url_private', 'This provider must use a public endpoint, not a private network address.');
  }

  if (url.protocol === 'http:' && !loopback && !privateAddress) {
    // A cleartext call to a public host would expose the API key in transit.
    throw new UnsafeUrlError('url_cleartext', 'A public provider endpoint must use https.');
  }

  if (isIpv6Literal(hostname) && !loopback && !isPrivateAddress(hostname) && !isLinkLocalAddress(hostname)) {
    // Global IPv6 is allowed; the checks above already excluded the bad ranges.
  }

  return url;
}

/** Non-throwing form, for UI and diagnostics. */
export function isSafeOutboundUrl(rawUrl: string, policy: OutboundUrlPolicy): boolean {
  try {
    assertSafeOutboundUrl(rawUrl, policy);
    return true;
  } catch {
    return false;
  }
}
