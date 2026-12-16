// Polite fetching: identify ourselves, respect robots.txt, back off on errors.

export const USER_AGENT = "TopFloorFlatsBot/0.1 (+https://topfloorflats.com/bot; listings link back to the agent)";

const robotsCache = new Map<string, string[]>();

/** Disallow rules that apply to us (our UA or "*"). Simple prefix matching, which covers agent sites. */
async function disallowRules(origin: string): Promise<string[]> {
  if (robotsCache.has(origin)) return robotsCache.get(origin)!;
  let rules: string[] = [];
  try {
    const res = await fetch(`${origin}/robots.txt`, { headers: { "user-agent": USER_AGENT } });
    if (res.ok) rules = parseRobots(await res.text());
  } catch {
    /* no robots.txt → allowed */
  }
  robotsCache.set(origin, rules);
  return rules;
}

export function parseRobots(txt: string, agent = "topfloorflatsbot"): string[] {
  const groups: Array<{ agents: string[]; disallow: string[] }> = [];
  let cur: { agents: string[]; disallow: string[] } | undefined;
  let lastWasAgent = false;
  for (const raw of txt.split(/\r?\n/)) {
    const line = raw.replace(/#.*/, "").trim();
    const m = /^([a-z-]+)\s*:\s*(.*)$/i.exec(line);
    if (!m) continue;
    const [, key, value] = m;
    if (key.toLowerCase() === "user-agent") {
      if (!cur || !lastWasAgent) groups.push((cur = { agents: [], disallow: [] }));
      cur.agents.push(value.toLowerCase());
      lastWasAgent = true;
    } else {
      lastWasAgent = false;
      if (cur && key.toLowerCase() === "disallow" && value) cur.disallow.push(value);
    }
  }
  const mine = groups.filter((g) => g.agents.some((a) => agent.includes(a) && a !== "*"));
  const chosen = mine.length ? mine : groups.filter((g) => g.agents.includes("*"));
  return chosen.flatMap((g) => g.disallow);
}

export async function allowed(url: string): Promise<boolean> {
  const u = new URL(url);
  const rules = await disallowRules(u.origin);
  const path = u.pathname + u.search;
  return !rules.some((r) => path.startsWith(r.replace(/\*.*$/, "")));
}

export class Blocked extends Error {}

export async function politeFetch(url: string): Promise<{ html: string; finalUrl: string }> {
  if (!(await allowed(url))) throw new Blocked(`robots.txt disallows ${url}`);
  const res = await fetch(url, {
    headers: { "user-agent": USER_AGENT, accept: "text/html,application/xhtml+xml" },
    redirect: "follow",
    cf: { cacheTtl: 3600 },
  } as RequestInit);
  if (res.status === 403 || res.status === 429) throw new Blocked(`${res.status} from ${url}`);
  if (!res.ok) throw new Error(`${res.status} fetching ${url}`);
  return { html: await res.text(), finalUrl: res.url || url };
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
