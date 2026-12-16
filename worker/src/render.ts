// Browser Rendering fallback, for agent sites that draw their listings with JavaScript.
// Only used when plain fetches (the index page and the site's sitemaps) find no listing
// links. Browser time costs more than a fetch, so the crawler keeps rendering to index pages
// and to listings that can't be read any other way, and caps it per crawl.

import puppeteer, { type BrowserWorker } from "@cloudflare/puppeteer";
import { Blocked, Gone, USER_AGENT, allowed } from "./fetcher";

/** Resources a listing page doesn't need for its links and text. Not downloading them is
 *  quicker and lighter on the agent's server. */
const SKIP = new Set(["image", "media", "font", "stylesheet"]);

export async function renderPage(browserBinding: BrowserWorker | undefined, url: string): Promise<{ html: string; finalUrl: string }> {
  if (!browserBinding) throw new Error("Browser Rendering is not set up (no BROWSER binding)");
  if (!(await allowed(url))) throw new Blocked(`robots.txt disallows ${url}`);
  const browser = await puppeteer.launch(browserBinding);
  try {
    const page = await browser.newPage();
    await page.setUserAgent(USER_AGENT);
    await page.setRequestInterception(true);
    page.on("request", (req) => {
      // The page's own requests follow robots.txt too, as a crawler's would: a site that
      // disallows /api/ to crawlers doesn't get its API called by ours.
      if (SKIP.has(req.resourceType())) return void req.abort();
      allowed(req.url())
        .then((ok) => (ok ? req.continue() : req.abort()))
        .catch(() => req.abort());
    });
    const res = await page.goto(url, { waitUntil: "networkidle0", timeout: 30_000 });
    const status = res?.status() ?? 0;
    if (status === 403 || status === 429) throw new Blocked(`${status} from ${url} (rendered)`);
    if (status === 404 || status === 410) throw new Gone(`${status} from ${url} (rendered)`);
    if (status >= 400) throw new Error(`${status} rendering ${url}`);
    return { html: await page.content(), finalUrl: page.url() };
  } finally {
    await browser.close();
  }
}
