// Polite fetching: identify ourselves, respect robots.txt, back off on errors.

export const USER_AGENT = "TopFloorFlatsBot/0.1 (+https://topfloorflats.com/bot; listings link back to the agent)";

export interface RobotsRule {
  allow: boolean;
  path: string;
}

const robotsCache = new Map<string, { rules: RobotsRule[]; sitemaps: string[] }>();

async function robots(origin: string): Promise<{ rules: RobotsRule[]; sitemaps: string[] }> {
  if (robotsCache.has(origin)) return robotsCache.get(origin)!;
  let parsed = { rules: [] as RobotsRule[], sitemaps: [] as string[] };
  try {
    const res = await fetch(`${origin}/robots.txt`, { headers: { "user-agent": USER_AGENT } });
    if (res.ok) {
      const txt = await res.text();
      parsed = { rules: parseRobots(txt), sitemaps: parseSitemapLines(txt) };
    }
  } catch {
    /* no robots.txt → allowed */
  }
  robotsCache.set(origin, parsed);
  return parsed;
}

/** Sitemap URLs a site advertises in robots.txt. */
export async function robotsSitemaps(origin: string): Promise<string[]> {
  return (await robots(origin)).sitemaps;
}

export function parseSitemapLines(txt: string): string[] {
  return [...txt.matchAll(/^\s*sitemap\s*:\s*(\S+)/gim)].map((m) => m[1]);
}

export function parseRobots(txt: string, agent = "topfloorflatsbot"): RobotsRule[] {
  const groups: Array<{ agents: string[]; rules: RobotsRule[] }> = [];
  let cur: { agents: string[]; rules: RobotsRule[] } | undefined;
  let lastWasAgent = false;
  for (const raw of txt.split(/\r?\n/)) {
    const line = raw.replace(/#.*/, "").trim();
    const m = /^([a-z-]+)\s*:\s*(.*)$/i.exec(line);
    if (!m) continue;
    const [, key, value] = m;
    const k = key.toLowerCase();
    if (k === "user-agent") {
      if (!cur || !lastWasAgent) groups.push((cur = { agents: [], rules: [] }));
      cur.agents.push(value.toLowerCase());
      lastWasAgent = true;
    } else {
      lastWasAgent = false;
      // An empty Disallow means "nothing is disallowed", so it adds no rule.
      if (cur && (k === "disallow" || k === "allow") && value) cur.rules.push({ allow: k === "allow", path: value });
    }
  }
  const mine = groups.filter((g) => g.agents.some((a) => agent.includes(a) && a !== "*"));
  const chosen = mine.length ? mine : groups.filter((g) => g.agents.includes("*"));
  return chosen.flatMap((g) => g.rules);
}

/** Does a robots.txt path pattern match? "*" is any run of characters, a trailing "$" anchors the end. */
export function robotsMatch(pattern: string, path: string): boolean {
  const anchored = pattern.endsWith("$");
  const body = anchored ? pattern.slice(0, -1) : pattern;
  const re = body
    .split("*")
    .map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
    .join(".*");
  return new RegExp(`^${re}${anchored ? "$" : ""}`).test(path);
}

/** RFC 9309: the longest matching rule wins, and Allow wins a tie. */
export function isAllowed(rules: RobotsRule[], path: string): boolean {
  let best: RobotsRule | undefined;
  for (const r of rules) {
    if (!robotsMatch(r.path, path)) continue;
    if (!best || r.path.length > best.path.length || (r.path.length === best.path.length && r.allow)) best = r;
  }
  return !best || best.allow;
}

export async function allowed(url: string): Promise<boolean> {
  const u = new URL(url);
  return isAllowed((await robots(u.origin)).rules, u.pathname + u.search);
}

export class Blocked extends Error {}
/** The page no longer exists (404/410): the listing has gone, so don't retry. */
export class Gone extends Error {}

export async function politeFetch(url: string): Promise<{ html: string; finalUrl: string; contentType: string }> {
  if (!(await allowed(url))) throw new Blocked(`robots.txt disallows ${url}`);
  const res = await fetch(url, {
    headers: { "user-agent": USER_AGENT, accept: "text/html,application/xhtml+xml,application/json;q=0.9,application/xml;q=0.9,*/*;q=0.5" },
    redirect: "follow",
    cf: { cacheTtl: 3600 },
  } as RequestInit);
  if (res.status === 403 || res.status === 429) throw new Blocked(`${res.status} from ${url}`);
  if (res.status === 404 || res.status === 410) throw new Gone(`${res.status} from ${url}`);
  if (!res.ok) throw new Error(`${res.status} fetching ${url}`);
  return { html: await res.text(), finalUrl: res.url || url, contentType: (res.headers.get("content-type") ?? "").split(";")[0] };
}

export async function fetchImageBase64(url: string, maxBytes = 3_500_000): Promise<{ content_type: string; base64: string } | undefined> {
  if (!(await allowed(url))) return undefined;
  const res = await fetch(url, { headers: { "user-agent": USER_AGENT } });
  if (!res.ok) return undefined;
  const type = (res.headers.get("content-type") ?? "").split(";")[0];
  if (!["image/png", "image/jpeg", "image/webp"].includes(type)) return undefined;
  const buf = new Uint8Array(await res.arrayBuffer());
  if (buf.byteLength > maxBytes) return undefined;
  let bin = "";
  for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode(...buf.subarray(i, i + 0x8000));
  return { content_type: type, base64: btoa(bin) };
}

export async function sha256(s: string): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
