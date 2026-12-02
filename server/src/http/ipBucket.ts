import { isIP } from 'node:net';

// The key a client address is rate-limited under. A home connection controls a whole IPv6 /64,
// so every address in it must share one bucket; otherwise each attempt could come from a new
// address and never hit the limit. IPv4 and IPv4-mapped IPv6 (::ffff:a.b.c.d) are one client
// per address and stay as they are. Returns the input unchanged if it is not an IP literal.
export function ipBucketKey(ip: string): string {
  const addr = ip.split('%')[0]; // drop a zone id such as fe80::1%eth0
  if (isIP(addr) !== 6 || /^(?:0*:){2,5}ffff:/i.test(addr)) return ip;

  // Expand "::" and read the first four 16-bit groups.
  const [head, tail] = addr.split('::');
  const headGroups = head ? head.split(':') : [];
  const tailGroups = tail === undefined ? [] : tail ? tail.split(':') : [];
  const missing = 8 - headGroups.length - tailGroups.length;
  const groups = tail === undefined ? headGroups : [...headGroups, ...Array(missing).fill('0'), ...tailGroups];
  const prefix = groups.slice(0, 4).map((g) => parseInt(g, 16).toString(16));

  // Canonical spelling: drop trailing zero groups and close with "::".
  while (prefix.length > 0 && prefix[prefix.length - 1] === '0') prefix.pop();
  return prefix.length === 0 ? '::' : `${prefix.join(':')}::`;
}
