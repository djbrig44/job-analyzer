require("dotenv").config();
const express = require("express");
const cors = require("cors");
const axios = require("axios");
const cheerio = require("cheerio");
const crypto = require("crypto");

function jobId(prefix, text) {
  return `${prefix}-${crypto.createHash("md5").update(text).digest("hex").slice(0, 12)}`;
}
const cron = require("node-cron");
const { Resend } = require("resend");
const fs = require("fs");
const path = require("path");
const { chromium: pwChromium } = require("playwright");

async function getBrowser() {
  return pwChromium.launch({
    headless: true,
    args: ["--no-sandbox", "--disable-setuid-sandbox"],
  });
}


const app = express();
const PORT = process.env.PORT || 8080;
// Lives on a persistent volume when DATA_DIR is set (Railway volume at /data
// with DATA_DIR=/data) — otherwise the container filesystem, which is wiped on
// every deploy, taking statuses and notes with it.
const CACHE_FILE = path.join(process.env.DATA_DIR || __dirname, "jobs_cache.json");

app.use(cors({ origin: process.env.CLIENT_URL || "*" }));
app.use(express.json());

// Serve built frontend in production
if (process.env.NODE_ENV === "production") {
  app.use(express.static(path.join(__dirname, "../dist")));
}

// ─── Job Cache ───────────────────────────────────────────────────────────────
function loadCache() {
  try {
    if (fs.existsSync(CACHE_FILE)) {
      return JSON.parse(fs.readFileSync(CACHE_FILE, "utf8"));
    }
  } catch (e) {}
  return { jobs: [], lastUpdated: null };
}

function saveCache(data) {
  try {
    fs.writeFileSync(CACHE_FILE, JSON.stringify(data, null, 2));
  } catch (e) {
    console.error("Cache write error:", e.message);
  }
}

// ─── Scrapers ─────────────────────────────────────────────────────────────────
// Audit logging for the aggregator scrapers: candidate-element counts and the
// first 3 parsed jobs (set SCRAPER_DEBUG=0 to silence once selectors are
// verified), plus a WARN with URL + HTTP status whenever a scraper returns 0.
function auditScraper(name, url, status, candidates, jobs, dump = true) {
  if (dump && process.env.SCRAPER_DEBUG !== "0") {
    const first3 = jobs.slice(0, 3).map(j => ({ title: j.title, company: j.company, location: j.location }));
    console.log(`🔎 ${name}: ${candidates} candidate elements, ${jobs.length} jobs parsed. First 3: ${JSON.stringify(first3)}`);
  }
  if (jobs.length === 0) {
    console.warn(`⚠️ WARN: ${name} returned 0 jobs — url=${url} status=${status ?? "n/a"} candidateElements=${candidates}`);
  }
}
const MBW_URL = "https://www.musicbusinessworldwide.com/jobs/";
async function scrapeMBW() {
  try {
    const { data, status } = await axios.get(MBW_URL, {
      headers: { "User-Agent": "Mozilla/5.0 (compatible; JobTracker/1.0)" },
      timeout: 15000,
    });
    const $ = cheerio.load(data);
    const jobs = [];
    $("ul li").each((_, el) => {
      const titleEl = $(el).find("a strong").first();
      if (!titleEl.length) return;
      const title = titleEl.text().trim();
      const href = titleEl.closest("a").attr("href") || "";
      const url = href.startsWith("http") ? href : "https://www.musicbusinessworldwide.com" + href;
      // Company and location are sibling <a> tags after the title link
      const links = $(el).find("a");
      let company = "";
      let location = "";
      links.each((i, link) => {
        const text = $(link).text().trim();
        const linkHref = $(link).attr("href") || "";
        if (linkHref.includes("/company/")) company = text;
        if (linkHref.includes("/location/") || linkHref.includes("/jobs/?location")) location = text;
      });
      if (title && title.length > 3) {
        jobs.push({
          title,
          company: company || "Unknown",
          location,
          url,
          source: "mbw",
          id: jobId("mbw", title + company),
        });
      }
    });
    const seen = new Set();
    const unique = jobs.filter(j => { if (seen.has(j.id)) return false; seen.add(j.id); return true; });
    console.log(`MBW: scraped ${unique.length} jobs`);
    auditScraper("MBW", MBW_URL, status, $("ul li a strong").length, unique, false);
    return unique;
  } catch (e) {
    console.warn(`⚠️ WARN: MBW returned 0 jobs — url=${MBW_URL} status=${e.response?.status || "ERR"}: ${e.message}`);
    return [];
  }
}

async function scrapeROSTR() {
  let browser = null;
  try {
    browser = await getBrowser();
    const context = await browser.newContext({
      userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
    });
    const page = await context.newPage();
    // networkidle timed out at 45s on this site (long-polling/analytics keep
    // the network busy) — wait for DOM, then for the job cards themselves
    const rostrResp = await page.goto("https://jobs.rostr.cc/", {
      waitUntil: "domcontentloaded",
      timeout: 45000,
    });
    const rostrStatus = rostrResp ? rostrResp.status() : "n/a";
    try {
      await page.waitForSelector('a[href^="/job/"]', { timeout: 20000 });
    } catch (waitErr) {
      const pageTitle = await page.title().catch(() => "?");
      const bodyText = await page.evaluate(() => (document.body?.innerText || "").slice(0, 500)).catch(() => "");
      console.warn(`⚠️ WARN: ROSTR job cards never appeared — status=${rostrStatus} pageTitle=${JSON.stringify(pageTitle)} body=${JSON.stringify(bodyText)}`);
    }
    const jobs = [];
    const jobCards = await page.$$('a[href^="/job/"]');
    for (const card of jobCards) {
      const title = await card.$eval(".position", el => el.textContent.trim()).catch(() => "");
      const company = await card.$eval(".company", el => el.textContent.trim()).catch(() => "");
      const location = await card.$eval(".location, .meta span:not(.position):not(.company)", el => el.textContent.trim()).catch(() => "");
      const href = await card.getAttribute("href") || "";
      const url = href.startsWith("http") ? href : `https://jobs.rostr.cc${href}`;
      if (title && title.length > 3 && title.length < 200) {
        jobs.push({ title, company: company || "Unknown", location, url, source: "rostr" });
      }
    }
    const withIds = jobs.map((j) => ({
      ...j,
      id: jobId("ros", j.title + j.company),
    }));
    const seen = new Set();
    const unique = withIds.filter((j) => { if (seen.has(j.id)) return false; seen.add(j.id); return true; });
    console.log(`ROSTR: scraped ${unique.length} jobs`);
    auditScraper("ROSTR", "https://jobs.rostr.cc/", rostrStatus, jobCards.length, unique);
    return unique;
  } catch (e) {
    console.warn(`⚠️ WARN: ROSTR returned 0 jobs — url=https://jobs.rostr.cc/ status=${e.response?.status || "ERR"}: ${e.message}`);
    return [];
  } finally {
    if (browser) await browser.close().catch(() => {});
  }
}

const DOORS_OPEN_URL = "https://www.doorsopen.co/jobs/";
async function scrapeDoorsOpen() {
  try {
    const { data, status } = await axios.get(DOORS_OPEN_URL, {
      headers: { "User-Agent": "Mozilla/5.0 (compatible; JobTracker/1.0)" },
      timeout: 10000,
    });
    const $ = cheerio.load(data);
    const jobs = [];
    $("article.listing-item, .listing-item, article.media").each((_, el) => {
      const titleEl = $(el).find(".listing-item__title a, h3 a, h4 a, .title a").first();
      const title = titleEl.text().trim();
      const href = titleEl.attr("href") || "";
      const url = href.startsWith("http") ? href : "https://www.doorsopen.co" + href;
      const company = $(el).find(".listing-item__info--item, .company, [class*='company']").first().text().trim();
      const location = $(el).find(".listing-item__info--item, [class*='location']").eq(1).text().trim();
      if (title && title.length > 3) {
        jobs.push({ title, company: company || "Unknown", location, url, source: "doorsopen", id: jobId("do", title + company) });
      }
    });
    const seen = new Set();
    const unique = jobs.filter(j => { if (seen.has(j.id)) return false; seen.add(j.id); return true; });
    console.log(`Doors Open: scraped ${unique.length} jobs`);
    auditScraper("Doors Open", DOORS_OPEN_URL, status, $("article.listing-item, .listing-item, article.media").length, unique, false);
    return unique;
  } catch (e) {
    console.warn(`⚠️ WARN: Doors Open returned 0 jobs — url=${DOORS_OPEN_URL} status=${e.response?.status || "ERR"}: ${e.message}`);
    return [];
  }
}

const DIGILOGUE_URL = "https://www.thedigilogue.com/career-listings";
async function scrapeDigilogue() {
  try {
    const { data, status } = await axios.get(DIGILOGUE_URL, {
      headers: { "User-Agent": "Mozilla/5.0 (compatible; JobTracker/1.0)" },
      timeout: 10000,
    });
    const $ = cheerio.load(data);
    const jobs = [];
    $("a[href*='apply'], .w-dyn-item, [class*='job']").each((_, el) => {
      const title = $(el).find("h2, h3, h4, [class*='title']").first().text().trim();
      const company = $(el).find("[class*='company'], strong").first().text().trim();
      const location = $(el).find("[class*='location']").first().text().trim();
      const href = $(el).attr("href") || $(el).find("a").attr("href") || "";
      const url = href.startsWith("http") ? href : "https://www.thedigilogue.com" + href;
      if (title && title.length > 3) {
        jobs.push({ title, company: company || "Unknown", location, url, source: "digilogue", id: jobId("dg", title + company) });
      }
    });
    const seen = new Set();
    const unique = jobs.filter(j => { if (seen.has(j.id)) return false; seen.add(j.id); return true; });
    console.log(`Digilogue: scraped ${unique.length} jobs`);
    auditScraper("Digilogue", DIGILOGUE_URL, status, $("a[href*='apply'], .w-dyn-item, [class*='job']").length, unique, false);
    return unique;
  } catch (e) {
    console.warn(`⚠️ WARN: Digilogue returned 0 jobs — url=${DIGILOGUE_URL} status=${e.response?.status || "ERR"}: ${e.message}`);
    return [];
  }
}

async function scrapeSony() {
  try {
    const { data } = await axios.get("https://boards-api.greenhouse.io/v1/boards/sonymusicentertainment/jobs", {
      headers: { "Accept": "application/json" },
      timeout: 15000,
    });
    const jobs = (data.jobs || [])
      .filter(j => j.title && j.title.length > 3)
      .map(j => {
        const location = j.location?.name || "";
        // Extract label from title suffix: "Director, Marketing - AWAL" → "AWAL"
        const labelMatch = j.title.match(/\s*-\s*([A-Za-z\s&']+)$/);
        const company = labelMatch ? `Sony Music / ${labelMatch[1].trim()}` : "Sony Music Entertainment";
        return {
          title: j.title,
          company,
          location: location.replace(/^United States,?\s*/i, "").replace(/,?\s*Remote$/i, ", Remote").trim(),
          url: j.absolute_url || "https://job-boards.greenhouse.io/sonymusicentertainment",
          source: "sony",
          id: jobId("sony", j.title + location),
        };
      });
    const seen = new Set();
    const unique = jobs.filter(j => { if (seen.has(j.id)) return false; seen.add(j.id); return true; });
    console.log(`Sony Music: ${unique.length} jobs via Greenhouse API`);
    return unique;
  } catch (e) {
    console.error("Sony Music Greenhouse API error:", e.message);
    return [];
  }
}

// ─── Generic Ashby board scraper ─────────────────────────────────────────────
// Public JSON posting API: api.ashbyhq.com/posting-api/job-board/<slug>
async function scrapeAshby({ slug, source, company }) {
  const url = `https://api.ashbyhq.com/posting-api/job-board/${slug}`;
  try {
    const { data, status } = await axios.get(url, { headers: { "Accept": "application/json" }, timeout: 15000 });
    const raw = data.jobs || [];
    const jobs = raw
      .filter(p => p.title && p.title.length > 3 && p.isListed !== false)
      .map(p => {
        let location = p.location || "";
        if (!location && p.isRemote) location = "Remote";
        let description = (p.descriptionPlain || "").trim();
        if (!description && p.descriptionHtml) {
          try { description = cheerio.load(p.descriptionHtml).text(); } catch (err) { /* JD fetch fills it */ }
        }
        return {
          title: p.title,
          company,
          location,
          url: p.jobUrl || url,
          source,
          id: jobId(source, p.title + location),
          description: description.replace(/\s+/g, " ").trim().substring(0, 3000),
        };
      });
    const seen = new Set();
    const unique = jobs.filter(j => { if (seen.has(j.id)) return false; seen.add(j.id); return true; });
    console.log(`${company}: ${unique.length} jobs via Ashby API`);
    auditScraper(company, url, status, raw.length, unique);
    return unique;
  } catch (e) {
    console.warn(`⚠️ WARN: ${company} (Ashby) returned 0 jobs — url=${url} status=${e.response?.status || "ERR"}: ${e.message}`);
    return [];
  }
}

// ─── Generic Greenhouse board scraper ────────────────────────────────────────
async function scrapeGreenhouse({ slug, source, company }) {
  const url = `https://boards-api.greenhouse.io/v1/boards/${slug}/jobs?content=true`;
  try {
    const { data, status } = await axios.get(url, { headers: { "Accept": "application/json" }, timeout: 15000 });
    const raw = data.jobs || [];
    const jobs = raw
      .filter(j => j.title && j.title.length > 3)
      .map(j => {
        const location = j.location?.name || "";
        let description = "";
        if (j.content) {
          try {
            // content is HTML-escaped HTML: decode once, then strip tags
            description = cheerio.load(cheerio.load(j.content).text()).text().replace(/\s+/g, " ").trim().substring(0, 3000);
          } catch (err) { /* description stays empty; JD fetch will fill it */ }
        }
        return {
          title: j.title,
          company,
          location,
          url: j.absolute_url || url,
          source,
          id: jobId(source, j.title + location),
          description,
        };
      });
    const seen = new Set();
    const unique = jobs.filter(j => { if (seen.has(j.id)) return false; seen.add(j.id); return true; });
    console.log(`${company}: ${unique.length} jobs via Greenhouse API`);
    auditScraper(company, url, status, raw.length, unique);
    return unique;
  } catch (e) {
    console.warn(`⚠️ WARN: ${company} (Greenhouse) returned 0 jobs — url=${url} status=${e.response?.status || "ERR"}: ${e.message}`);
    return [];
  }
}

// ─── Built In LA aggregator (entertainment-ai lane) ──────────────────────────
// Marketing category × AI industry filter, LA city scope — structured filters
// instead of free-text search
const BUILTINLA_URLS = [
  "https://www.builtinla.com/jobs/marketing/artificial-intelligence",
];
async function scrapeBuiltInLA() {
  const all = [];
  const seen = new Set();
  let candidates = 0;
  let lastStatus = null;
  try {
    for (const url of BUILTINLA_URLS) {
      const { data, status } = await axios.get(url, {
        headers: { "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36" },
        timeout: 20000,
      });
      lastStatus = status;
      const $ = cheerio.load(data);
      const anchors = $("a[href*='/job/']");
      candidates += anchors.length;
      anchors.each((_, el) => {
        const href = $(el).attr("href") || "";
        // Job detail links end in a numeric id: /job/<slug>/<id>
        if (!/\/job\/[\w-]+\/\d+/.test(href)) return;
        const link = href.startsWith("http") ? href : "https://www.builtinla.com" + href;
        const card = $(el).closest("[data-id], article, li, [class*='card' i], div");
        let title = $(el).text().replace(/\s+/g, " ").trim();
        if (!title || title.length < 4) {
          title = card.find("h2, h3, [class*='title' i]").first().text().replace(/\s+/g, " ").trim();
        }
        const company = card.find("a[href*='/company/'], [data-cy*='company' i], [class*='company' i]").first().text().replace(/\s+/g, " ").trim();
        const cardText = card.text().replace(/\s+/g, " ");
        const location = (card.find("[class*='location' i]").first().text().replace(/\s+/g, " ").trim()
          || cardText.match(/\b(?:Greater )?(?:Los Angeles|Santa Monica|Culver City|Burbank|Hollywood|Remote|Hybrid)\b[^|•·]{0,30}?(?:,\s*CA)?/i)?.[0]
          || "").trim();
        const salary = cardText.match(/\$[\d,.]+K?\s*[-–]\s*\$?[\d,.]+K?(?:\s*Annually)?/i)?.[0] || "";
        if (title && title.length > 3 && title.length < 200 && company) {
          const id = jobId("bila", title + company);
          if (!seen.has(id)) {
            seen.add(id);
            all.push({ title, company, location, url: link, source: "builtinla", id, salary });
          }
        }
      });
      await new Promise(r => setTimeout(r, 300));
    }
    console.log(`Built In LA: scraped ${all.length} jobs`);
    auditScraper("Built In LA", BUILTINLA_URLS[0], lastStatus, candidates, all);
    return all;
  } catch (e) {
    console.warn(`⚠️ WARN: Built In LA returned ${all.length} jobs (fetch error) — url=${BUILTINLA_URLS[0]} status=${e.response?.status || "ERR"}: ${e.message}`);
    return all;
  }
}

// ─── AI Human Jobs aggregator (public JSON + Atom fallback) ──────────────────
// Non-engineering roles aggregated from ~33 AI companies' own ATS boards.
// Global and mostly remote — the title/location filters do the cutting.
const AHJ_JSON_URL = "https://aihumanjobs.com/api/jobs.json";
const AHJ_FEED_URLS = ["https://aihumanjobs.com/feed.xml", "https://aihumanjobs.com/atom.xml", "https://aihumanjobs.com/feed"];

function ahjJob(title, company, location, url, description) {
  return {
    title: String(title).replace(/\s+/g, " ").trim(),
    company: String(company || "Unknown").replace(/\s+/g, " ").trim(),
    location: String(location || "").replace(/\s+/g, " ").trim(),
    url: String(url || "https://aihumanjobs.com"),
    source: "aihumanjobs",
    id: jobId("ahj", String(title) + String(company || "") + String(location || "")),
    description: String(description || "").replace(/\s+/g, " ").trim().substring(0, 3000),
  };
}

async function scrapeAIHumanJobs() {
  // Primary: public JSON file; tolerate a few plausible shapes
  try {
    const { data, status } = await axios.get(AHJ_JSON_URL, { headers: { "Accept": "application/json" }, timeout: 20000 });
    const rows = Array.isArray(data) ? data : (data?.jobs || data?.data || data?.items || data?.listings);
    if (Array.isArray(rows) && rows.length) {
      const jobs = [];
      const seen = new Set();
      for (const r of rows) {
        const title = r.title || r.position || r.role || "";
        const company = r.company || r.company_name || r.companyName || r.employer || "";
        const location = r.location || r.region || r.city || (Array.isArray(r.locations) ? r.locations.join(" / ") : "") || "";
        const url = r.url || r.link || r.apply_url || r.applyUrl || r.job_url || "";
        const category = r.category || r.department || r.team || "";
        if (!title || String(title).length < 4) continue;
        const job = ahjJob(title, company, location, url, r.description || r.summary || (category ? `Category: ${category}` : ""));
        if (!seen.has(job.id)) { seen.add(job.id); jobs.push(job); }
      }
      console.log(`AI Human Jobs: ${jobs.length} jobs via JSON API`);
      auditScraper("AI Human Jobs", AHJ_JSON_URL, status, rows.length, jobs);
      return jobs;
    }
    console.warn(`⚠️ WARN: AI Human Jobs JSON had unexpected shape (top-level keys: ${Object.keys(data || {}).slice(0, 8).join(", ") || typeof data}) — trying Atom feed`);
  } catch (e) {
    console.warn(`⚠️ WARN: AI Human Jobs JSON fetch failed [${e.response?.status || "ERR"}]: ${e.message} — trying Atom feed`);
  }
  // Fallback: Atom/RSS feed; titles commonly "Role at Company"
  for (const feedUrl of AHJ_FEED_URLS) {
    try {
      const { data, status } = await axios.get(feedUrl, { headers: { "Accept": "application/atom+xml, application/rss+xml, */*" }, timeout: 20000 });
      const $ = cheerio.load(data, { xmlMode: true });
      const entries = $("entry, item");
      if (!entries.length) continue;
      const jobs = [];
      const seen = new Set();
      entries.each((_, el) => {
        const raw = $(el).find("title").first().text().trim();
        const link = $(el).find("link").attr("href") || $(el).find("link").first().text().trim();
        if (!raw || raw.length < 4) return;
        const m = raw.match(/^(.+?)\s+at\s+(.+?)(?:\s*[\(—–|-]\s*(.+?)\)?)?$/i);
        const job = m ? ahjJob(m[1], m[2], m[3] || "", link, "") : ahjJob(raw, "", "", link, "");
        if (!seen.has(job.id)) { seen.add(job.id); jobs.push(job); }
      });
      console.log(`AI Human Jobs: ${jobs.length} jobs via Atom feed (${feedUrl})`);
      auditScraper("AI Human Jobs", feedUrl, status, entries.length, jobs);
      return jobs;
    } catch (e) { /* try next feed path */ }
  }
  console.warn(`⚠️ WARN: AI Human Jobs returned 0 jobs — url=${AHJ_JSON_URL} (JSON and feed paths all failed)`);
  return [];
}

// ─── AIJobs.ai marketing-tag aggregator (cheerio, paginated) ─────────────────
async function scrapeAIJobsAI() {
  const all = [];
  const seen = new Set();
  let candidates = 0;
  let lastStatus = null;
  try {
    for (let page = 1; page <= 4; page++) {
      const url = `https://aijobs.ai/marketing?page=${page}`;
      const { data, status } = await axios.get(url, {
        headers: { "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36" },
        timeout: 20000,
      });
      lastStatus = status;
      const $ = cheerio.load(data);
      const anchors = $('a[href^="/job/"]');
      if (!anchors.length) break; // stop paginating on an empty page
      candidates += anchors.length;
      let added = 0;
      anchors.each((_, el) => {
        const href = $(el).attr("href") || "";
        const link = "https://aijobs.ai" + href;
        const card = $(el).closest("article, li, [class*='card' i], div");
        let title = $(el).find("h2, h3, [class*='title' i]").first().text().replace(/\s+/g, " ").trim()
          || $(el).text().replace(/\s+/g, " ").trim();
        const company = card.find("[class*='company' i], a[href^='/company/']").first().text().replace(/\s+/g, " ").trim();
        const location = card.find("[class*='location' i]").first().text().replace(/\s+/g, " ").trim();
        if (title && title.length > 3 && title.length < 200) {
          const id = jobId("aij", title + (company || ""));
          if (!seen.has(id)) {
            seen.add(id);
            all.push({ title, company: company || "Unknown", location, url: link, source: "aijobsai", id });
            added++;
          }
        }
      });
      if (!added) break;
      await new Promise(r => setTimeout(r, 300));
    }
    console.log(`AIJobs.ai: scraped ${all.length} jobs`);
    auditScraper("AIJobs.ai", "https://aijobs.ai/marketing", lastStatus, candidates, all);
    return all;
  } catch (e) {
    console.warn(`⚠️ WARN: AIJobs.ai returned ${all.length} jobs (fetch error) — url=https://aijobs.ai/marketing status=${e.response?.status || "ERR"}: ${e.message}`);
    return all;
  }
}

// Sources that have no public JSON board: HYBE America runs its own Offercent
// portal (careers.hybecorp.com), Spotify and Red Bull run their own platforms
// (lifeatspotify.com, jobs.redbull.com) with no documented feed, and Audiomack
// and Create Music Group expose no ATS board at all. Logged once at boot
// instead of 404ing every scrape cycle.
const UNSCRAPEABLE_SOURCES = [
  { name: "Netflix", reason: "jobs.netflix.com runs on Eightfold; the jobs API needs OAuth and no anonymous endpoint could be confirmed" },
  { name: "HYBE America", reason: "own Offercent portal at careers.hybecorp.com" },
  { name: "Create Music Group", reason: "no public ATS board found" },
  { name: "Spotify", reason: "own platform at lifeatspotify.com, no documented JSON feed" },
  { name: "Audiomack", reason: "no public ATS board found (aggregator listings only)" },
  { name: "Red Bull", reason: "own platform at jobs.redbull.com, no documented JSON feed" },
];

// ─── Shared Workday CXS API scraper (paginated) ─────────────────────────────
async function scrapeWorkdayAPI({ apiUrl, portalBase, source, company, idPrefix, searchTerms }) {
  const LIMIT = 20;
  const allJobs = [];
  const seenIds = new Set();
  // Run blank search + any supplementary keyword searches
  const searches = ["", ...(searchTerms || [])];
  try {
    for (const searchText of searches) {
      let offset = 0;
      let total = 0;
      while (true) {
        const { data } = await axios.post(apiUrl, {
          limit: LIMIT, offset, appliedFacets: {}, searchText,
        }, {
          headers: {
            "Content-Type": "application/json",
            "Accept": "application/json",
            "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36",
            "Accept-Language": "en-US,en;q=0.9",
          },
          timeout: 15000,
        });
        if (offset === 0) total = data.total || 0;
        const postings = data.jobPostings || [];
        for (const p of postings) {
          const title = p.title || "";
          let location = p.locationsText || "";
          location = location
            .replace(/^locations?/i, "")
            .replace(/USA\s*-\s*/i, "")
            .replace(/\s*-\s*\d+.*$/, "")
            .trim();
          const extPath = p.externalPath || "";
          const url = extPath ? `${portalBase}${extPath}` : portalBase;
          const id = jobId(idPrefix, title + location);
          if (title && title.length > 5 && !seenIds.has(id)) {
            seenIds.add(id);
            allJobs.push({ title, company, location, url, source, id });
          }
        }
        offset += LIMIT;
        if (postings.length < LIMIT || offset >= total) break;
        await new Promise(r => setTimeout(r, 300));
      }
      if (searchText) console.log(`  ${company} +search "${searchText}": ${total} results`);
    }
    console.log(`${company}: ${allJobs.length} unique jobs via Workday API`);
    return allJobs;
  } catch (e) {
    console.error(`${company} Workday API error:`, e.message);
    return [];
  }
}

async function scrapeUMG() {
  // Primary: Workday CXS API (paginated, may be IP-filtered on server)
  const apiJobs = await scrapeWorkdayAPI({
    apiUrl: "https://umusic.wd5.myworkdayjobs.com/wday/cxs/umusic/UMGUS/jobs",
    portalBase: "https://umusic.wd5.myworkdayjobs.com",
    source: "umg", company: "Universal Music Group", idPrefix: "umg",
  });
  // Supplementary: umusiccareers.com __NEXT_DATA__ (has department names, not IP-filtered)
  let siteJobs = [];
  try {
    const { data } = await axios.get("https://www.umusiccareers.com/", {
      headers: { "User-Agent": "Mozilla/5.0 (compatible; JobTracker/1.0)" },
      timeout: 15000,
    });
    const m = data.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
    if (m) {
      const nextData = JSON.parse(m[1]);
      const posts = nextData.props?.pageProps?.data?.workdayPosts || [];
      siteJobs = posts
        .filter(p => p.title && p.title.length > 3)
        .map(p => ({
          title: p.title,
          company: p.department || "Universal Music Group",
          location: p.location || "",
          url: p.externalApplyURL || "https://www.umusiccareers.com",
          source: "umg",
          id: jobId("umg", p.title + (p.location || "")),
        }));
      console.log(`  UMG microsite: ${siteJobs.length} jobs from __NEXT_DATA__`);
    }
  } catch (e) {
    console.error("UMG microsite error:", e.message);
  }
  // Merge and deduplicate (microsite jobs fill gaps from IP-filtered API)
  const seen = new Set(apiJobs.map(j => j.id));
  const merged = [...apiJobs];
  for (const j of siteJobs) {
    if (!seen.has(j.id)) { seen.add(j.id); merged.push(j); }
  }
  if (siteJobs.length > 0) console.log(`  UMG merged: ${merged.length} unique (${merged.length - apiJobs.length} from microsite)`);
  return merged;
}

const CONCORD_URL = "https://careers-concord.icims.com/jobs/search?ss=1&searchKeyword=marketing&in_iframe=1";
async function scrapeConcord() {
  try {
    const { data, status } = await axios.get(CONCORD_URL, {
      headers: { "User-Agent": "Mozilla/5.0 (compatible; JobTracker/1.0)" },
      timeout: 10000,
    });
    const $ = cheerio.load(data);
    const jobs = [];
    // iCIMS markup drifted: postings are card-style anchors (job detail links
    // carry a numeric id) whose text can include the "Title" header cell.
    // Match anywhere in the doc, prefer explicit title/location elements
    // inside the card, and fall back to text patterns.
    $("a[href*='/jobs/']").each((_, el) => {
      const href = $(el).attr("href") || "";
      if (!/\/jobs\/\d+/.test(href)) return;
      const url = (href.startsWith("http") ? href : "https://careers-concord.icims.com" + href).replace("&in_iframe=1", "");
      // Prefer a heading that is a real title, not a header-label cell
      const headerLabel = /^(title|job locations?|location|id|posted date|category|type|department)$/i;
      let title = "";
      $(el).find("h1, h2, h3, h4, .iCIMS_JobTitle, [class*='title' i]").each((_, t) => {
        const txt = $(t).text().replace(/\s+/g, " ").trim();
        if (!title && txt && !headerLabel.test(txt)) title = txt;
      });
      if (!title) title = $(el).text().trim();
      // Strip a leading "Title" header cell and trailing field sections
      title = title.replace(/^\s*title\s*[\r\n]+/i, "").replace(/\s+/g, " ").trim();
      title = title.split(/\s*(?:job locations?|posted date|requisition id|job id)/i)[0].trim();
      const card = $(el).closest("tr, li, .row, [class*='JobsTable' i], div");
      let location = $(el).find("[class*='location' i]").first().text().trim()
        || card.find("[class*='location' i]").first().text().trim()
        || ($(el).text() + " " + card.text()).match(/US-[A-Z]{2}(?:-[\w .]+)?/)?.[0]
        || "";
      location = location.replace(/^\s*location\s*[\r\n]+/i, "").replace(/^US-/, "").replace(/-/g, ", ").replace(/\s+/g, " ").trim();
      if (title && title.length > 3 && title.length < 200 && !title.match(/^ID\s/i) && !/^(search|view|next|previous|more)\b/i.test(title)) {
        jobs.push({
          title,
          company: "Concord",
          location,
          url,
          source: "concord",
          id: jobId("con", title),
        });
      }
    });
    const seen = new Set();
    const unique = jobs.filter(j => { if (seen.has(j.id)) return false; seen.add(j.id); return true; });
    console.log(`Concord: scraped ${unique.length} jobs`);
    auditScraper("Concord", CONCORD_URL, status, $(".iCIMS_JobsTable a[href*='/jobs/']").length, unique);
    return unique;
  } catch (e) {
    console.warn(`⚠️ WARN: Concord returned 0 jobs — url=${CONCORD_URL} status=${e.response?.status || "ERR"}: ${e.message}`);
    return [];
  }
}

async function scrapeBMG() {
  let browser = null;
  try {
    browser = await getBrowser();
    const context = await browser.newContext({
      userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
    });
    const page = await context.newPage();
    await page.goto("https://www.bmg.com/us/careers/", {
      waitUntil: "networkidle",
      timeout: 30000,
    });
    await page.waitForTimeout(5000);
    const jobs = await page.evaluate(() => {
      const results = [];
      const cityPattern = /(?:Los Angeles|New York|Nashville|Berlin|London|Sydney|Toronto|Paris|Amsterdam|Stockholm|Hamburg|Munich|Copenhagen|Madrid|Milan|Seoul|Tokyo|São Paulo|Mexico City|Buenos Aires|Singapore|Melbourne|Miami|Atlanta|Chicago|Austin|Denver|Portland|Seattle|Phoenix|San Francisco|San Diego|San Jose|Sacramento)(,\s*[\w\s]+)?/i;
      const cards = document.querySelectorAll(
        "a[href*='career'], a[href*='job'], [class*='job'] a, [class*='career'] a, [class*='position'], [class*='listing'], li a[href*='greenhouse'], li a[href*='workday']"
      );
      cards.forEach((el) => {
        const fullText = el.textContent?.trim() || "";
        const url = el.href || "";
        if (!url.includes("http") || fullText.length < 10 || fullText.length > 300) return;
        // Split concatenated title+location using city pattern
        const cityMatch = fullText.match(cityPattern);
        const location = cityMatch ? cityMatch[0].trim() : "";
        const title = cityMatch ? fullText.replace(cityMatch[0], "").trim() : fullText;
        if (title && title.length > 10) {
          results.push({ title, location, url, source: "bmg" });
        }
      });
      return results;
    });
    const junk = /^careers$|^here$|^apply|^learn more|^view|^see all|^back/i;
    const filtered = jobs.filter(j => !junk.test(j.title));
    const withIds = filtered.map((j) => ({
      ...j,
      company: "BMG",
      id: jobId("bmg", j.title),
    }));
    const seen = new Set();
    const unique = withIds.filter((j) => { if (seen.has(j.id)) return false; seen.add(j.id); return true; });
    console.log(`BMG: scraped ${unique.length} jobs`);
    return unique;
  } catch (e) {
    console.error("BMG scrape error:", e.message);
    return [];
  } finally {
    if (browser) await browser.close().catch(() => {});
  }
}

async function scrapeLiveNation() {
  return scrapeWorkdayAPI({
    apiUrl: "https://livenation.wd503.myworkdayjobs.com/wday/cxs/livenation/LNExternalSite/jobs",
    portalBase: "https://livenation.wd503.myworkdayjobs.com",
    source: "livenation", company: "Live Nation", idPrefix: "ln",
  });
}

async function scrapeWMG() {
  return scrapeWorkdayAPI({
    apiUrl: "https://wmg.wd1.myworkdayjobs.com/wday/cxs/wmg/WMGUS/jobs",
    portalBase: "https://wmg.wd1.myworkdayjobs.com",
    source: "wmg", company: "Warner Music Group", idPrefix: "wmg",
  });
}

// ─── JD Fetching & Scoring ────────────────────────────────────────────────────
// ─── Search tracks ───────────────────────────────────────────────────────────
// Every job carries a track: "label" (music-label marketing, the original
// lane) or "entertainment-ai" (AI companies serving entertainment/creators,
// streaming platforms, entertainment cos modernizing marketing). Assigned at
// ingest by source default, with a company/title override that can flip a
// label-source job into the entertainment-ai lane.
const SOURCE_TRACKS = {
  mbw: "label", rostr: "label", doorsopen: "label", digilogue: "label",
  umg: "label", concord: "label", bmg: "label", livenation: "label",
  wmg: "label", sony: "label",
  suno: "entertainment-ai",
  elevenlabs: "entertainment-ai",
  runway: "entertainment-ai",
  higgsfield: "entertainment-ai",
  circle: "entertainment-ai",
  lumaai: "entertainment-ai",
  tubi: "entertainment-ai",
  builtinla: "entertainment-ai",
  aihumanjobs: "entertainment-ai",
  aijobsai: "entertainment-ai",
  // Entertainment data & insights (music, film, TV) — closer to the
  // entertainment-ai profile than to label marketing
  luminate: "entertainment-ai",
};
const ENT_AI_COMPANY_RE = /spotify|youtube|tiktok|meta|google|apple|amazon|netflix|tubi|roku|snap|adobe/i;
const ENT_AI_TITLE_RE = /\b(AI|GTM|go-to-market|product marketing|creator|partnerships|growth)\b/i;

function assignTrack(job) {
  const base = SOURCE_TRACKS[job.source] || "label";
  if (base === "label" && (ENT_AI_COMPANY_RE.test(job.company || "") || ENT_AI_TITLE_RE.test(job.title || ""))) {
    return "entertainment-ai";
  }
  return base;
}

const SYSTEM_PROMPT_LABEL = `You are a music industry recruiter AI scoring job postings against a candidate profile.

CANDIDATE: Brian Gaffey
TITLE: Music Industry Executive | Data-Driven Marketing & Artist Growth Strategy
EXPERIENCE: 15+ years in music industry
EDUCATION: MBA Marketing Analytics & AI Strategy (UC Davis 2026)
LOCATION: Los Angeles, CA

CORE SKILLS: artist development, brand positioning, marketing analytics, streaming strategy, algorithm strategy, ai strategy, campaign strategy, influencer partnerships, cultural partnerships, radio promotion, budget leadership, performance optimization, playlist strategy, tiktok, instagram, chartmetric, luminate, mediabase, spotify, youtube analytics, meta ads, predictive modeling, business intelligence, data analytics, kpi, label marketing, promotional strategy, a&r adjacent, sync licensing, distribution strategy, roster management, executive reporting, stakeholder alignment, cross-platform marketing, release strategy, tour marketing, audience growth, chart performance, grammy, interscope, def jam, independent
TARGET TITLES: marketing director, marketing manager, vp marketing, director of marketing, promotions director, brand director, growth director, head of marketing, artist marketing, label marketing, digital marketing, music marketing, marketing strategy, campaign director, managing director

SCORING RULES:
- Score 0-100 based on fit
- 85-100 = Excellent Match: Director/VP level music label marketing, streaming analytics, artist marketing campaigns at major or indie labels. These are dream roles.
- 70-84 = Good Match: Manager level digital marketing at music companies, streaming platforms, music tech. Strong alignment with candidate skills.
- 50-69 = Partial Match: Marketing roles tangentially related to music industry — adjacent companies, junior-mid roles at relevant companies.
- 25-49 = Weak Match: Some music industry connection but wrong function or seniority.
- Below 25 = No Match: Non-music roles (HR, design, admin, tech intern, warehouse, engineering). These should score very low.

IMPORTANT: Weight heavily toward music industry + marketing alignment. A Manager or Director of Digital Marketing at a major music label (BMG, UMG, Sony, Warner, Interscope, Def Jam, Republic, Atlantic, Columbia) should score 85 or higher — these are exact-fit roles. A "Director of Marketing" or "VP Marketing" at any music company should score 90+. Marketing manager roles at music tech/streaming companies (Spotify, Apple Music, YouTube Music, SoundCloud, DistroKid, UnitedMasters) should score 75+. Non-marketing roles at music companies (admin, HR, engineering, design) should score below 30. Non-music companies should score below 25 regardless of title.

Respond ONLY with valid JSON, no markdown:
{
  "score": number,
  "tier": "Excellent Match" | "Good Match" | "Partial Match" | "Weak Match",
  "matchedSkills": ["skill1", "skill2"],
  "gaps": ["gap1"],
  "headline": "one sentence summary of fit",
  "recommend": true | false
}`;

const SYSTEM_PROMPT_ENT_AI = `You are an executive recruiter AI scoring job postings against a candidate profile for an ENTERTAINMENT + AI search track.

CANDIDATE: Brian Gaffey
TITLE: Entertainment Marketing Executive | AI-Enabled Growth & Partnerships
EXPERIENCE: 20+ years in entertainment marketing, including Interscope and Def Jam
LOCATION: Los Angeles, CA (Remote US acceptable)

PROFILE: Cross-channel campaign leadership at major entertainment brands; creator and influencer partnership programs; six-figure campaign budget ownership; a self-built marketing analytics and automation system (SIA) spanning data pipelines, scoring models and reporting; streaming and audience-growth strategy; executive stakeholder management.

SCORING RULES:
- Score 0-100 based on fit
- 85-100 = Excellent Match: creator/entertainment/strategic partnerships, growth or audience strategy, AI-enabled marketing strategy, marketing operations or marketing transformation, or entertainment GTM roles — at AI companies serving creative industries, streaming platforms, or entertainment companies.
- 70-84 = Good Match: product marketing at those same companies. Strong overlap, but where the posting demands consumer-GTM or SaaS lifecycle experience the candidate lacks, say so explicitly in "gaps".
- 50-69 = Partial Match: creative technology or AI production roles that require hands-on visual production or engineering skills.
- Below 30 = No Match: enterprise sales quota roles, software engineering, research science.

LOCATION: Remote US is fully acceptable in this track. If a role implies East Coast or Europe hours overlap, note it as a gap — it is NOT a disqualifier and should not lower the score band.

Respond ONLY with valid JSON, no markdown:
{
  "score": number,
  "tier": "Excellent Match" | "Good Match" | "Partial Match" | "Weak Match",
  "matchedSkills": ["skill1", "skill2"],
  "gaps": ["gap1"],
  "headline": "one sentence summary of fit",
  "recommend": true | false
}`;

function systemPromptFor(job) {
  return job.track === "entertainment-ai" ? SYSTEM_PROMPT_ENT_AI : SYSTEM_PROMPT_LABEL;
}

async function fetchJobDescription(url) {
  try {
    const { data } = await axios.get(url, {
      headers: { "User-Agent": "Mozilla/5.0 (compatible; JobTracker/1.0)" },
      timeout: 10000,
    });
    const $ = cheerio.load(data);
    $("nav, footer, script, style, header, [class*='nav'], [class*='footer'], [class*='cookie'], [class*='banner']").remove();
    const selectors = [
      "[class*='description']", "[class*='job-detail']", "[class*='posting']",
      "[class*='content']", "article", "main", ".job-body", "#job-description",
    ];
    for (const sel of selectors) {
      const text = $(sel).first().text().replace(/\s+/g, " ").trim();
      if (text && text.length > 100) return text.substring(0, 3000);
    }
    const bodyText = $("body").text().replace(/\s+/g, " ").trim();
    return bodyText.length > 100 ? bodyText.substring(0, 3000) : "";
  } catch (e) {
    console.warn(`JD fetch failed for ${url} [${e.response?.status || "no-status"}]: ${e.message}`);
    return "";
  }
}

// Model used for auto-scoring. Pinned dated models get retired over time — a
// retired model 404s and every score comes back null (all jobs show a spinner).
// Overridable via env so a model swap doesn't need a code deploy.
const SCORING_MODEL = process.env.SCORING_MODEL || "claude-sonnet-5-5";

// Rolling health of the scoring pipeline, exposed at /api/score-health.
// Counters cover the current/most recent scoring run (reset at run start).
const _scoreHealth = {
  lastAttemptAt: null,
  successCount: 0,
  failureCount: 0,
  lastError: null,
};
function resetScoreHealthRun() {
  _scoreHealth.successCount = 0;
  _scoreHealth.failureCount = 0;
  _scoreHealth.lastError = null;
}

async function scoreJob(job) {
  const prompt = `Analyze this job posting:\nTITLE: ${job.title}\nCOMPANY: ${job.company}\nLOCATION: ${job.location || "Not specified"}\nDESCRIPTION: ${job.description || "No description — score based on title and company only."}\nReturn ONLY the JSON object.`;
  try {
    const res = await axios.post("https://api.anthropic.com/v1/messages", {
      model: SCORING_MODEL,
      max_tokens: 1000,
      system: systemPromptFor(job),
      messages: [{ role: "user", content: prompt }],
    }, {
      headers: {
        "Content-Type": "application/json",
        "x-api-key": process.env.ANTHROPIC_API_KEY,
        "anthropic-version": "2023-06-01",
      },
      timeout: 30000,
    });
    const text = res.data.content?.find(b => b.type === "text")?.text || "{}";
    const parsed = JSON.parse(text.replace(/```json|```/g, "").trim());
    // Record which lane's profile produced this result
    parsed.track = job.track === "entertainment-ai" ? "entertainment-ai" : "label";
    _scoreHealth.lastAttemptAt = new Date().toISOString();
    _scoreHealth.successCount++;
    return parsed;
  } catch (e) {
    const status = e.response?.status;
    const apiErr = JSON.stringify(e.response?.data?.error || e.response?.data) || e.message;
    _scoreHealth.lastAttemptAt = new Date().toISOString();
    _scoreHealth.failureCount++;
    _scoreHealth.lastError = `[${status || "no-status"}] ${e.response?.data?.error?.message || e.message}`;
    console.error(`Score error for "${job.title}" [${status || "no-status"}]: ${apiErr}`);
    return null;
  }
}

// ─── Pipeline statuses & seed entries ────────────────────────────────────────
const PIPELINE_STATUSES = ["none", "saved", "applied", "screen", "interview", "offer", "rejected", "closed"];

// Applications made outside the scrapers (recruiters, direct outreach).
// Seeded idempotently at boot; firstSeen is backdated to the status date so
// they don't show as NEW.
const SEED_PIPELINE = [
  { title: "Director, Artist Marketing", company: "AWAL / Sony Music", location: "Los Angeles, CA", status: "applied", statusDate: "2026-03-01" },
  { title: "Director, Global Catalog Recordings", company: "BMG", location: "Los Angeles, CA", status: "rejected", statusDate: "2026-04-01" },
  { title: "Senior Manager/Director of Digital Marketing", company: "Nice Life Recording Company", location: "Los Angeles, CA", status: "rejected", statusDate: "2026-09-01" },
  { title: "Sr. Manager, Culture Marketing", company: "Red Bull North America", location: "Santa Monica, CA", status: "applied", statusDate: "2026-09-01" },
  { title: "Manager, Music Marketing", company: "Suno", location: "", status: "applied", statusDate: "2026-10-01" },
  { title: "VP/Director of Marketing, West", company: "Audiomack", location: "Remote", status: "applied", statusDate: "2026-10-01" },
  { title: "M&A Marketing Manager", company: "Create Music Group", location: "Los Angeles, CA", status: "applied", statusDate: "2026-10-01" },
  { title: "Influencer Marketer", company: "ElevenLabs", location: "Remote", status: "saved", statusDate: "2026-11-11", track: "entertainment-ai" },
  { title: "Director, Creator Growth", company: "Tubi", location: "Los Angeles, CA", status: "saved", statusDate: "2026-11-11", track: "entertainment-ai" },
];

function seedPipelineEntries() {
  const cache = loadCache();
  const byId = new Set(cache.jobs.map((j) => j.id));
  // A seed whose posting is already tracked from a live source (it was merged
  // into that posting on a scrape) must not be re-created as a duplicate
  const byKey = new Set(cache.jobs.map((j) => dedupKey(j)));
  let added = 0;
  for (const seed of SEED_PIPELINE) {
    const id = jobId("manual", seed.title + seed.company);
    if (byId.has(id) || byKey.has(dedupKey(seed))) continue;
    cache.jobs.push({
      ...seed,
      id,
      url: "",
      source: "manual",
      track: seed.track || "label",
      firstSeen: seed.statusDate,
      notes: "",
      result: null,
    });
    added++;
  }
  if (added > 0) {
    cache.lastUpdated = cache.lastUpdated || new Date().toISOString();
    saveCache(cache);
    console.log(`🌱 Seeded ${added} manual pipeline entries`);
  }
}

// ─── Email digest (Resend HTTP API — Railway blocks outbound SMTP) ───────────
const DIGEST_TO = process.env.DIGEST_TO;
// resend.dev sender works before a domain is verified
const DIGEST_FROM = process.env.DIGEST_FROM || "Job Tracker <onboarding@resend.dev>";
const RESEND_API_KEY = process.env.RESEND_API_KEY;
const digestEnabled = !!(DIGEST_TO && RESEND_API_KEY);

let _resend = null;
function getResend() {
  if (!_resend) _resend = new Resend(RESEND_API_KEY);
  return _resend;
}

const esc = (s) => String(s || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

function buildDigestHtml(jobs) {
  const rows = jobs.map((j) => {
    const r = j.result || {};
    const link = j.url ? `<a href="${esc(j.url)}">${esc(j.title)}</a>` : esc(j.title);
    return `<tr>
      <td style="padding:6px 10px;font-weight:bold;color:${(r.score || 0) >= 85 ? "#0a7d33" : "#555"}">${r.score ?? "—"}</td>
      <td style="padding:6px 10px">${link}</td>
      <td style="padding:6px 10px">${esc(j.company)}</td>
      <td style="padding:6px 10px">${esc(j.location)}</td>
      <td style="padding:6px 10px">${esc(j.source)}</td>
      <td style="padding:6px 10px;color:#555">${esc(r.headline || "")}</td>
    </tr>`;
  }).join("\n");
  return `<table style="border-collapse:collapse;font-family:Arial,sans-serif;font-size:13px">
    <tr style="text-align:left;border-bottom:1px solid #ccc">
      <th style="padding:6px 10px">Score</th><th style="padding:6px 10px">Title</th>
      <th style="padding:6px 10px">Company</th><th style="padding:6px 10px">Location</th>
      <th style="padding:6px 10px">Source</th><th style="padding:6px 10px">Fit</th>
    </tr>
    ${rows}
  </table>`;
}

// Jobs worth emailing after a scrape: seen in the last 24h and scored >= 70
function digestCandidates(jobs) {
  const now = Date.now();
  return jobs.filter(
    (j) => j.result && j.result.score >= 70 &&
      j.firstSeen && now - new Date(j.firstSeen).getTime() < 24 * 60 * 60 * 1000
  );
}

async function sendDigest(jobs, reason) {
  if (!digestEnabled || jobs.length === 0) return false;
  const sorted = [...jobs].sort((a, b) => (b.result?.score || 0) - (a.result?.score || 0));
  const excellent = sorted.filter((j) => (j.result?.score || 0) >= 85).length;
  const labelJobs = sorted.filter((j) => j.track !== "entertainment-ai");
  const entJobs = sorted.filter((j) => j.track === "entertainment-ai");
  const subject = `Job tracker: ${sorted.length} new matches (${excellent} excellent) · ${labelJobs.length} label / ${entJobs.length} ent-AI`;
  const section = (heading, list) => list.length
    ? `<h3 style="font-family:Arial,sans-serif;margin:18px 0 6px">${heading}</h3>` + buildDigestHtml(list)
    : "";
  const html = section("Label", labelJobs) + section("Entertainment + AI", entJobs);
  try {
    // 15s cap so a hung request can't stall callers (e.g. /api/digest/test)
    const result = await Promise.race([
      getResend().emails.send({ from: DIGEST_FROM, to: DIGEST_TO, subject, html }),
      new Promise((_, reject) => setTimeout(() => reject(new Error("Resend send timed out after 15s")), 15000)),
    ]);
    if (result.error) {
      console.error(`📧 Digest send failed (${reason}): ${JSON.stringify(result.error)}`);
      return false;
    }
    console.log(`📧 Digest sent (${reason}): ${sorted.length} jobs, ${excellent} excellent → ${DIGEST_TO} (message id ${result.data?.id})`);
    return true;
  } catch (e) {
    const body = e.response?.data ? JSON.stringify(e.response.data) : e.message;
    console.error(`📧 Digest send failed (${reason}): ${body}`);
    return false;
  }
}

// ─── Location filter (two-stage) ──────────────────────────────────────────────
// Stage 1 rejects anything that names a non-California place, regardless of
// what else the string says. Stage 2 then requires a positive California
// signal, or a bare country-wide "Remote" with no location qualifier.

// Full names of the other 49 US states (plus DC)
const NON_CA_STATE_NAMES = /\b(Alabama|Alaska|Arizona|Arkansas|Colorado|Connecticut|Delaware|Florida|Georgia|Hawaii|Idaho|Illinois|Indiana|Iowa|Kansas|Kentucky|Louisiana|Maine|Maryland|Massachusetts|Michigan|Minnesota|Mississippi|Missouri|Montana|Nebraska|Nevada|New Hampshire|New Jersey|New Mexico|New York|North Carolina|North Dakota|Ohio|Oklahoma|Oregon|Pennsylvania|Rhode Island|South Carolina|South Dakota|Tennessee|Texas|Utah|Vermont|Virginia|Washington|West Virginia|Wisconsin|Wyoming|District of Columbia)\b/i;
// State abbreviations only when comma-prefixed ("Nashville, TN") so that
// standalone "LA" (Los Angeles), "OR"/"IN"/"HI" as words, etc. don't false-hit
const NON_CA_STATE_ABBRS = /,\s*(AL|AK|AZ|AR|CO|CT|DE|FL|GA|HI|ID|IL|IN|IA|KS|KY|LA|ME|MD|MA|MI|MN|MS|MO|MT|NE|NV|NH|NJ|NM|NY|NC|ND|OH|OK|OR|PA|RI|SC|SD|TN|TX|UT|VT|VA|WA|WV|WI|WY|DC)\b/;
const NON_US_PLACES = /\b(UK|United Kingdom|England|Scotland|Wales|Ireland|EU|Europe|London|Italy|France|Germany|Spain|Portugal|Netherlands|Belgium|Austria|Switzerland|Sweden|Norway|Denmark|Finland|Poland|Czechia|Czech Republic|Hungary|Romania|Greece|Malaysia|Philippines|Singapore|Indonesia|Thailand|Vietnam|India|China|Japan|Korea|Taiwan|Hong Kong|Australia|New Zealand|Brazil|Mexico|Argentina|Chile|Colombia|Peru|Canada|South Africa|Nigeria|Egypt|Israel|Turkey|UAE|Dubai|Saudi Arabia)\b/i;
// Canadian "City, XX, CA" (province, country) false positives
const CANADA_PATTERN = /,\s*(?:ON|BC|AB|QC|MB|SK|NS|NB|NL|PE|YT|NT|NU),\s*CA\b/i;

// Positive California signal
const CA_PATTERN = /\bCA\b|California|Los Angeles|San Francisco|San Diego|Sacramento|Oakland|San Jose|Burbank|Hollywood|Santa Monica|Culver City|Beverly Hills|Calabasas|Irvine|Pasadena|Glendale|Venice/i;
// Country-wide remote with no narrower qualifier: "Remote", "Remote, Remote",
// "Remote - US", "United States", "Remote - United States"
const BARE_REMOTE_PATTERN = /^\s*(remote([\s,\/–—-]+(remote|us|usa|u\.s\.a?\.?|united states))?|(us|usa|united states)([\s,\/–—-]+remote)?)\s*$/i;

// TODO: set to false (or delete the sampling) once the filter rules have been
// verified against real scrapes — kept on for the first few deploys.
const LOG_REJECTED_LOCATIONS = true;

function filterByLocation(jobs) {
  const kept = [];
  const rejected = [];
  for (const j of jobs) {
    const loc = j.location || "";
    const stage1Reject =
      !loc ||
      NON_CA_STATE_NAMES.test(loc) ||
      NON_CA_STATE_ABBRS.test(loc) ||
      NON_US_PLACES.test(loc) ||
      CANADA_PATTERN.test(loc);
    const stage2Accept = CA_PATTERN.test(loc) || BARE_REMOTE_PATTERN.test(loc);
    if (!stage1Reject && stage2Accept) kept.push(j);
    else rejected.push(j);
  }
  return { kept, rejected };
}

// ─── Cross-source dedup ───────────────────────────────────────────────────────
// Same posting often arrives from an employer's own ATS and an aggregator.
// Key = normalize(title) + "|" + normalize(company); a leading brand prefix in
// the title ("Insomniac - Marketing Campaign Specialist" at Live Nation) is
// stripped and used as the effective company so it collides with the
// aggregator's copy (company "Insomniac", title "Marketing Campaign
// Specialist"). On collision the employer-ATS copy wins and the loser's URL is
// kept in altUrls.
const ATS_SOURCES = new Set([
  "umg", "wmg", "sony", "livenation", "bmg", "concord",
  "suno", "elevenlabs", "runway", "higgsfield", "circle", "lumaai", "tubi", "luminate",
]);
// Guard so a dash inside an ordinary title ("Sr. Manager - Digital Marketing")
// is not mistaken for a brand prefix
const ROLE_WORDS = /\b(manager|director|coordinator|vp|vice|president|head|chief|senior|sr|jr|junior|lead|principal|executive|specialist|analyst|assistant|associate|intern|officer|producer|engineer|designer|representative|supervisor)\b/i;

function normalizeDedup(s) {
  return (s || "").toLowerCase().replace(/[^\w\s]/g, " ").replace(/\s+/g, " ").trim();
}

function dedupKey(job) {
  let title = job.title || "";
  let company = job.company || "";
  const m = title.match(/^\s*([A-Za-z0-9&.'\s]{2,40}?)\s*[-–—:|]\s+(.{5,})$/);
  if (m && !ROLE_WORDS.test(m[1])) {
    title = m[2];
    company = m[1];
  }
  return normalizeDedup(title) + "|" + normalizeDedup(company);
}

function dedupJobs(jobs) {
  const byKey = new Map();
  let merged = 0;
  for (const job of jobs) {
    const key = dedupKey(job);
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, job);
      continue;
    }
    merged++;
    const jobIsATS = ATS_SOURCES.has(job.source);
    const existingIsATS = ATS_SOURCES.has(existing.source);
    const keeper = jobIsATS && !existingIsATS ? job : existing;
    const loser = keeper === job ? existing : job;
    keeper.altUrls = [...new Set([...(keeper.altUrls || []), ...(loser.altUrls || []), loser.url])].filter(
      (u) => u && u !== keeper.url
    );
    byKey.set(key, keeper);
  }
  return { jobs: [...byKey.values()], merged };
}

// ─── Run All Scrapers ─────────────────────────────────────────────────────────
// Lock auto-releases after this long, so a hung/crashed scrape can't block
// future runs forever (the stuck-lock bug that froze the tracker).
const SCRAPE_LOCK_TIMEOUT_MS = 30 * 60 * 1000; // 30 minutes
let _scrapeStartedAt = null;

// Below this many characters a description is a stub, not a JD
const THIN_JD_CHARS = 200;

// Carries cached jobs that the scrape did not return into the new cache:
// - a manual entry whose posting is now scraped live is merged into that
//   posting (which inherits its status/notes) instead of living on as a
//   duplicate;
// - other manual entries are kept as-is;
// - a scraped job that has a pipeline status is kept even after its posting
//   is taken down, flagged delisted, so applications don't vanish.
function carryOverUnscraped(enrichedJobs, existingJobs) {
  const scrapedIds = new Set(enrichedJobs.map((j) => j.id));
  const scrapedByKey = new Map(enrichedJobs.map((j) => [dedupKey(j), j]));
  let adopted = 0;
  let delisted = 0;
  for (const j of existingJobs) {
    if (scrapedIds.has(j.id)) continue;
    if (j.source === "manual") {
      const twin = scrapedByKey.get(dedupKey(j));
      if (twin) {
        if (!twin.status && j.status) {
          twin.status = j.status;
          twin.statusDate = j.statusDate;
        }
        if (!twin.notes && j.notes) twin.notes = j.notes;
        adopted++;
      } else {
        enrichedJobs.push(j);
      }
    } else if (j.status && j.status !== "dismissed") {
      enrichedJobs.push({ ...j, delisted: true });
      delisted++;
    }
  }
  return { adopted, delisted };
}

// The scrapers run on every scheduled scrape (order matches Promise.all below)
const SCRAPER_SOURCES = [
  "mbw", "rostr", "doorsopen", "digilogue", "umg", "concord", "bmg", "livenation", "wmg", "sony",
  "suno", "elevenlabs", "runway", "higgsfield", "circle", "lumaai", "tubi", "builtinla",
  "aihumanjobs", "aijobsai", "luminate",
];

async function scrapeAllJobs() {
  if (_scrapeStartedAt) {
    const heldMs = Date.now() - _scrapeStartedAt;
    if (heldMs < SCRAPE_LOCK_TIMEOUT_MS) {
      console.log(`⏳ Scrape already in progress (started ${Math.round(heldMs / 1000)}s ago), skipping...`);
      return loadCache();
    }
    console.warn(`⚠️ Stale scrape lock held for ${Math.round(heldMs / 60000)}m — auto-releasing and continuing.`);
  }
  _scrapeStartedAt = Date.now();
  try {
    console.log("🎵 Starting job scrape...", new Date().toISOString());
    const scraperResults = await Promise.all([
      scrapeMBW(), scrapeROSTR(), scrapeDoorsOpen(), scrapeDigilogue(), scrapeUMG(),
      scrapeConcord(), scrapeBMG(), scrapeLiveNation(), scrapeWMG(), scrapeSony(),
      scrapeAshby({ slug: "suno", source: "suno", company: "Suno" }),
      scrapeAshby({ slug: "elevenlabs", source: "elevenlabs", company: "ElevenLabs" }),
      scrapeAshby({ slug: "runway-ml", source: "runway", company: "Runway" }),
      scrapeAshby({ slug: "higgsfieldai", source: "higgsfield", company: "Higgsfield AI" }),
      scrapeAshby({ slug: "circle", source: "circle", company: "Circle" }),
      scrapeAshby({ slug: "lumaai", source: "lumaai", company: "Luma AI" }),
      scrapeGreenhouse({ slug: "tubitv", source: "tubi", company: "Tubi" }),
      scrapeBuiltInLA(),
      scrapeAIHumanJobs(),
      scrapeAIJobsAI(),
      scrapeGreenhouse({ slug: "luminate", source: "luminate", company: "Luminate" }),
    ]);
    const allJobs = scraperResults.flat();
    // Filter out junk CTA entries
    const junkPattern = /have an open position|post a job|submit your|sign up|subscribe/i;
    const realJobs = allJobs.filter((j) => !junkPattern.test(j.title));

    // Title pre-filter: drop hourly venue/crew roles (bulk of Live Nation's
    // feed) and sub-manager titles before location filtering and scoring.
    // Excluded jobs are not stored at all.
    const venueCrewPattern = /\b(security|bartender|barback|server|cook|chef|usher|ticket (taker|seller|agent)|stagehand|stage hand|janitorial|porter|cleaning|custodial|parking|dispatcher|merch(andise)? (staff|seller|cashier)|concessions|seasonal|intern(ship)?|runner|loader|maintenance|box office|guest services|hospitality|catering|food (runner|and beverage|& beverage))\b/i;
    const juniorTitlePattern = /^\s*(coordinator|assistant|analyst|specialist|associate)\b/i;
    // AI boards are heavy on quota roles
    const salesQuotaPattern = /\b(account executive|sales development|sdr|bdr|solutions engineer|forward deployed)\b/i;
    // Seniority allowlist: these are never excluded by the junior-prefix or
    // sales rules (venue-crew still applies)
    const seniorAllowPattern = /\b(senior|staff|head of|lead|principal)\b/i;
    const titleKept = realJobs.filter((j) => {
      if (venueCrewPattern.test(j.title)) return false;
      if (seniorAllowPattern.test(j.title)) return true;
      return !juniorTitlePattern.test(j.title) && !salesQuotaPattern.test(j.title);
    });
    console.log(`Title filter: ${realJobs.length - titleKept.length} excluded, ${titleKept.length} remaining`);

    // Two-stage location filter: reject anything naming a non-CA place, then
    // require a positive CA signal or a bare country-wide Remote
    const { kept: caJobs, rejected: locRejected } = filterByLocation(titleKept);
    console.log(`📍 Location filter: ${caJobs.length}/${titleKept.length} jobs kept`);
    if (LOG_REJECTED_LOCATIONS && locRejected.length) {
      const sample = locRejected.slice(0, 10).map((j) => JSON.stringify(j.location || ""));
      console.log(`📍 Rejected location samples (${locRejected.length} total): ${sample.join(", ")}`);
    }

    // AI Human Jobs is global/mostly-remote by design — report how hard the
    // filters cut it
    const ahjFetched = allJobs.filter((j) => j.source === "aihumanjobs").length;
    if (ahjFetched) {
      const ahjKept = caJobs.filter((j) => j.source === "aihumanjobs").length;
      console.log(`AI Human Jobs: ${ahjFetched} fetched, ${ahjKept} after filters`);
    }

    // Collapse the same posting arriving from multiple sources
    const { jobs: dedupedJobs, merged } = dedupJobs(caJobs);
    console.log(`Dedup: ${merged} merged`);

    // Assign the search track at ingest
    for (const job of dedupedJobs) job.track = assignTrack(job);

    // Preserve existing scores, statuses and firstSeen from cache
    const existingCache = loadCache();
    const existingById = new Map();
    for (const j of existingCache.jobs || []) existingById.set(j.id, j);

    // Identify new/unscored jobs; stamp firstSeen on insert and never
    // overwrite it on later scrapes (legacy jobs without one are backdated to
    // the cache's lastUpdated so they don't all light up as "New")
    const nowIso = new Date().toISOString();
    const enrichedJobs = [];
    const toScore = [];
    for (const job of dedupedJobs) {
      const prev = existingById.get(job.id);
      job.firstSeen = prev ? (prev.firstSeen || existingCache.lastUpdated || nowIso) : nowIso;
      // A job reassigned into the entertainment-ai lane whose existing score
      // came from the label profile gets rescored; label-track results are
      // never rescored here.
      const reassigned = job.track === "entertainment-ai" && prev?.result && prev.result.track !== "entertainment-ai";
      if (prev && (prev.result || prev.status) && !reassigned) {
        enrichedJobs.push({
          ...job,
          description: prev.description,
          result: prev.result,
          status: prev.status,
          statusDate: prev.statusDate,
          notes: prev.notes,
          jdAttempted: prev.jdAttempted,
        });
      } else {
        const carried = prev
          ? { ...job, description: prev.description || job.description, status: prev.status, statusDate: prev.statusDate, notes: prev.notes, jdAttempted: prev.jdAttempted }
          : job;
        enrichedJobs.push(carried);
        toScore.push(carried);
      }
    }

    const carry = carryOverUnscraped(enrichedJobs, existingCache.jobs || []);
    if (carry.adopted || carry.delisted) {
      console.log(`Pipeline carry-over: ${carry.adopted} manual entries merged into live postings, ${carry.delisted} delisted postings kept`);
    }

    // One-time retry for entertainment-ai jobs that were scored on a thin
    // description (title + category only): refetch the JD and rescore only if
    // a real description comes back. Label-track results are never rescored.
    if (process.env.ANTHROPIC_API_KEY) {
      const thin = enrichedJobs.filter(
        (j) => j.track === "entertainment-ai" && j.result && !j.jdAttempted && j.url &&
          (j.description || "").length < THIN_JD_CHARS
      );
      let refetched = 0;
      for (const job of thin) {
        const fetched = await fetchJobDescription(job.url);
        job.jdAttempted = true;
        if (fetched && fetched.length >= THIN_JD_CHARS) {
          job.description = fetched;
          job.result = null;
          toScore.push(job);
          refetched++;
        }
        await new Promise(r => setTimeout(r, 300));
      }
      if (thin.length) console.log(`Thin-JD retry: ${refetched} refetched for rescoring, ${thin.length - refetched} still thin`);
    }

    // Fetch JDs and score new jobs
    if (toScore.length > 0 && !process.env.ANTHROPIC_API_KEY) {
      console.warn(`⚠️ ${toScore.length} new jobs need scoring but ANTHROPIC_API_KEY is not set — leaving them unscored.`);
    }
    if (toScore.length > 0 && process.env.ANTHROPIC_API_KEY) {
      console.log(`📝 Fetching JDs for ${toScore.length} new jobs...`);
      for (const job of toScore) {
        // ATS APIs already deliver full descriptions — only fetch when the
        // job has none or just a stub (e.g. an aggregator's "Category: X"),
        // and keep the stub if the fetch comes back with less
        if (!job.jdAttempted && (job.description || "").length < THIN_JD_CHARS) {
          const fetched = await fetchJobDescription(job.url);
          if (fetched.length > (job.description || "").length) job.description = fetched;
          job.jdAttempted = true;
          await new Promise(r => setTimeout(r, 300));
        }
      }
      const withJD = toScore.filter(j => j.description).length;
      console.log(`📄 JDs fetched: ${withJD}/${toScore.length} had extractable descriptions`);

      resetScoreHealthRun();
      console.log(`🤖 Scoring ${toScore.length} new jobs with ${SCORING_MODEL}...`);
      for (let i = 0; i < toScore.length; i += 3) {
        const batch = toScore.slice(i, i + 3);
        const results = await Promise.all(batch.map(j => scoreJob(j)));
        for (let k = 0; k < batch.length; k++) {
          const job = batch[k];
          job.result = results[k];
          // Update in enrichedJobs array
          const idx = enrichedJobs.findIndex(j => j.id === job.id);
          if (idx !== -1) enrichedJobs[idx] = job;
        }
        console.log(`  Scored ${Math.min(i + 3, toScore.length)}/${toScore.length}`);
      }
    }

    // sourcesSig records which scraper list produced this cache, so a deploy
    // that adds or removes sources can be detected at boot
    const cache = { jobs: enrichedJobs, lastUpdated: new Date().toISOString(), sourcesSig: SCRAPER_SOURCES.join(",") };
    saveCache(cache);
    const scored = enrichedJobs.filter(j => j.result).length;
    console.log(`✅ Total saved: ${enrichedJobs.length} jobs (${scored} scored)`);
    // Fire-and-forget: email new strong matches from this scrape
    sendDigest(digestCandidates(enrichedJobs), "scrape").catch(() => {});
    return cache;
  } finally {
    _scrapeStartedAt = null;
  }
}

// ─── Routes ───────────────────────────────────────────────────────────────────

// Anthropic API proxy (fixes CORS). The model is forced server-side so a
// stale hardcoded model in the frontend bundle can never break scoring.
app.post("/api/analyze", async (req, res) => {
  try {
    const response = await axios.post(
      "https://api.anthropic.com/v1/messages",
      { ...req.body, model: SCORING_MODEL },
      {
        headers: {
          "Content-Type": "application/json",
          "x-api-key": process.env.ANTHROPIC_API_KEY,
          "anthropic-version": "2023-06-01",
        },
      }
    );
    res.json(response.data);
  } catch (e) {
    console.error("Anthropic proxy error:", e.response?.data || e.message);
    res.status(500).json({ error: e.response?.data || e.message });
  }
});

// Get cached jobs
app.get("/api/jobs", (req, res) => {
  const cache = loadCache();
  res.json(cache);
});

// Force refresh scrape
app.post("/api/scrape", async (req, res) => {
  try {
    const cache = await scrapeAllJobs();
    const scored = cache.jobs.filter(j => j.result).length;
    res.json({ success: true, count: cache.jobs.length, scored, lastUpdated: cache.lastUpdated });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Update pipeline fields on a job
app.patch("/api/jobs/:id", (req, res) => {
  const { status, statusDate, notes } = req.body;
  if (status !== undefined && !PIPELINE_STATUSES.includes(status)) {
    return res.status(400).json({ error: `status must be one of: ${PIPELINE_STATUSES.join(", ")}` });
  }
  const cache = loadCache();
  const job = cache.jobs.find((j) => j.id === req.params.id);
  if (!job) return res.status(404).json({ error: "Job not found" });
  if (status !== undefined) job.status = status === "none" ? null : status;
  if (statusDate !== undefined) job.statusDate = statusDate;
  if (notes !== undefined) job.notes = notes;
  saveCache(cache);
  res.json({ success: true, job });
});

// Create a manual pipeline entry (recruiter/direct-outreach applications)
app.post("/api/jobs", (req, res) => {
  const { title, company, location, url, description, status, statusDate, notes, result, track } = req.body;
  if (!title || !company) return res.status(400).json({ error: "title and company are required" });
  if (track !== undefined && !["label", "entertainment-ai"].includes(track)) {
    return res.status(400).json({ error: "track must be \"label\" or \"entertainment-ai\"" });
  }
  if (status && !PIPELINE_STATUSES.includes(status)) {
    return res.status(400).json({ error: `status must be one of: ${PIPELINE_STATUSES.join(", ")}` });
  }
  const cache = loadCache();
  const id = jobId("manual", title + company);
  if (cache.jobs.some((j) => j.id === id)) {
    return res.status(409).json({ error: "A manual entry with this title + company already exists." });
  }
  const job = {
    id,
    title,
    company,
    location: location || "",
    url: url || "",
    description: description || "",
    source: "manual",
    track: track || assignTrack({ source: "manual", title, company }),
    firstSeen: new Date().toISOString(),
    status: status && status !== "none" ? status : null,
    statusDate: statusDate || new Date().toISOString().slice(0, 10),
    notes: notes || "",
    result: result || null,
  };
  cache.jobs.push(job);
  saveCache(cache);
  res.json({ success: true, job });
});

// Update job pipeline status (legacy endpoint kept for cached frontends)
app.post("/api/job-status", (req, res) => {
  const { jobId, status } = req.body;
  const cache = loadCache();
  const job = cache.jobs.find(j => j.id === jobId);
  if (!job) return res.status(404).json({ error: "Job not found" });
  job.status = status || null;
  saveCache(cache);
  res.json({ success: true });
});

// Clear cache (forces full rescore on next scrape)
app.post("/api/clear-cache", (req, res) => {
  try {
    if (fs.existsSync(CACHE_FILE)) fs.unlinkSync(CACHE_FILE);
    res.json({ success: true, message: "Cache cleared." });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Manually release a stuck scrape lock (without redeploying)
app.post("/api/clear-lock", (req, res) => {
  const wasHeld = _scrapeStartedAt !== null;
  const heldMs = wasHeld ? Date.now() - _scrapeStartedAt : 0;
  _scrapeStartedAt = null;
  console.log(`🔓 Scrape lock cleared via /api/clear-lock (was ${wasHeld ? `held ${Math.round(heldMs / 1000)}s` : "not held"})`);
  res.json({ success: true, wasHeld, heldSeconds: Math.round(heldMs / 1000) });
});

// Send the digest for the current cache regardless of recency (delivery test)
app.post("/api/digest/test", async (req, res) => {
  if (!digestEnabled) {
    return res.status(500).json({ error: "Digest disabled: set RESEND_API_KEY and DIGEST_TO (DIGEST_FROM optional)." });
  }
  const cache = loadCache();
  const jobs = cache.jobs.filter((j) => j.result && j.result.score >= 70);
  if (jobs.length === 0) return res.json({ sent: false, message: "No scored jobs >= 70 in cache." });
  const ok = await sendDigest(jobs, "test");
  res.json({ sent: ok, count: jobs.length, to: DIGEST_TO });
});

// Debug: inspect raw UMG jobs before CA filter
app.get("/api/debug-umg", async (req, res) => {
  try {
    const raw = await scrapeUMG();
    const marketing = raw.filter(j => /market|catalog|artist|promo|brand/i.test(j.title));
    res.json({
      total: raw.length,
      marketingCount: marketing.length,
      marketingJobs: marketing.map(j => ({ title: j.title, location: j.location })),
      allJobs: raw.map(j => ({ title: j.title, location: j.location })),
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Health check
app.get("/api/health", (req, res) => {
  const cache = loadCache();
  res.json({
    status: "ok",
    cachedJobs: cache.jobs.length,
    scoredJobs: cache.jobs.filter(j => j.result).length,
    sources: SCRAPER_SOURCES.length,
    lastUpdated: cache.lastUpdated,
  });
});

// Counts by lane and tier for the dashboard stats bar
app.get("/api/stats", (req, res) => {
  const cache = loadCache();
  const activeStatuses = ["saved", "applied", "screen", "interview", "offer"];
  const byTrack = {};
  for (const t of ["label", "entertainment-ai"]) {
    const jobs = cache.jobs.filter((j) => (j.track === "entertainment-ai" ? "entertainment-ai" : "label") === t);
    byTrack[t] = {
      total: jobs.length,
      scored: jobs.filter((j) => j.result).length,
      pipeline: jobs.filter((j) => activeStatuses.includes(j.status)).length,
      tiers: {
        excellent: jobs.filter((j) => j.result?.tier === "Excellent Match").length,
        good: jobs.filter((j) => j.result?.tier === "Good Match").length,
        partial: jobs.filter((j) => j.result?.tier === "Partial Match").length,
        weak: jobs.filter((j) => j.result?.tier === "Weak Match").length,
      },
    };
  }
  res.json({ total: cache.jobs.length, lastUpdated: cache.lastUpdated, tracks: byTrack });
});

// Scoring pipeline health: last attempt, success/failure counts for the most
// recent run, and the last error seen
app.get("/api/score-health", (req, res) => {
  const cache = loadCache();
  res.json({
    model: SCORING_MODEL,
    lastAttemptAt: _scoreHealth.lastAttemptAt,
    successCount: _scoreHealth.successCount,
    failureCount: _scoreHealth.failureCount,
    lastError: _scoreHealth.lastError,
    unscoredJobs: cache.jobs.filter(j => !j.result).length,
  });
});

// Re-score only jobs with result: null — avoids a full re-scrape when scoring
// was broken but the scrape data is fine. Runs async; poll /api/score-health.
app.post("/api/rescore", (req, res) => {
  if (_scrapeStartedAt) {
    return res.status(409).json({ error: "A scrape/rescore is already in progress." });
  }
  const cache = loadCache();
  const toScore = cache.jobs.filter(j => !j.result);
  // Older cached jobs may predate tracks — assign before scoring so the
  // right profile is used
  for (const j of toScore) if (!j.track) j.track = assignTrack(j);
  if (toScore.length === 0) {
    return res.json({ started: false, message: "All jobs already scored." });
  }
  if (!process.env.ANTHROPIC_API_KEY) {
    return res.status(500).json({ error: "ANTHROPIC_API_KEY is not set — cannot score." });
  }
  res.json({ started: true, toScore: toScore.length, model: SCORING_MODEL });
  // Run in background under the scrape lock so a cron scrape can't collide
  _scrapeStartedAt = Date.now();
  (async () => {
    try {
      resetScoreHealthRun();
      console.log(`🔁 Rescore: ${toScore.length} unscored jobs with ${SCORING_MODEL}...`);
      for (const job of toScore) {
        if (!job.description) {
          job.description = await fetchJobDescription(job.url);
          await new Promise(r => setTimeout(r, 300));
        }
      }
      for (let i = 0; i < toScore.length; i += 3) {
        const batch = toScore.slice(i, i + 3);
        const results = await Promise.all(batch.map(j => scoreJob(j)));
        for (let k = 0; k < batch.length; k++) batch[k].result = results[k];
        if ((i / 3) % 10 === 0) console.log(`  Rescored ${Math.min(i + 3, toScore.length)}/${toScore.length}`);
      }
      // toScore entries reference the same objects as cache.jobs, so saving
      // the cache persists the new results
      cache.lastUpdated = new Date().toISOString();
      saveCache(cache);
      console.log(`🔁 Rescore done: ${_scoreHealth.successCount} scored, ${_scoreHealth.failureCount} failed`);
      // Email jobs that just moved into the 85+ tier (all were unscored before)
      sendDigest(toScore.filter((j) => j.result && j.result.score >= 85), "rescore").catch(() => {});
    } catch (e) {
      console.error("Rescore error:", e.message);
    } finally {
      _scrapeStartedAt = null;
    }
  })();
});

// Catch-all for frontend in production
if (process.env.NODE_ENV === "production") {
  app.get("*splat", (req, res) => {
    res.sendFile(path.join(__dirname, "../dist/index.html"));
  });
}

// ─── Process-level error handlers (keep server alive) ────────────────────────
process.on("uncaughtException", (err) => {
  console.error("Uncaught exception (server staying alive):", err.message);
});
process.on("unhandledRejection", (reason) => {
  console.error("Unhandled rejection (server staying alive):", reason);
});

// ─── Heartbeat (proves process is alive) ─────────────────────────────────────
setInterval(() => {
  console.log("💓 heartbeat", new Date().toISOString());
}, 60000);

// ─── Cron: scrape every 6 hours ───────────────────────────────────────────────
cron.schedule("0 */6 * * *", () => {
  console.log("⏰ Cron: running scheduled scrape");
  scrapeAllJobs().catch((e) => console.error("Cron scrape error:", e.message));
});

// ─── Start ────────────────────────────────────────────────────────────────────
app.listen(PORT, () => {
  console.log(`🚀 Server running on port ${PORT}`);
  console.log(`🤖 Scoring model: ${SCORING_MODEL}`);
  try { seedPipelineEntries(); } catch (e) { console.error("Seed error (non-fatal):", e.message); }
  for (const s of UNSCRAPEABLE_SOURCES) {
    console.warn(`⚠️ WARN: ${s.name} is not scrapeable (${s.reason}) — check manually; not in the active scrape list.`);
  }
  if (!digestEnabled) {
    console.log("📧 Email digest disabled — set RESEND_API_KEY and DIGEST_TO to enable (DIGEST_FROM optional).");
  } else {
    console.log(`📧 Email digest enabled via Resend → ${DIGEST_TO} (from: ${DIGEST_FROM})`);
  }
  if (!process.env.ANTHROPIC_API_KEY) {
    console.error("🚨 ANTHROPIC_API_KEY IS NOT SET — jobs will be scraped but NEVER scored. Set it in Railway variables.");
  } else {
    // Probe the key + model once so auth/model problems are visible at boot
    axios.post("https://api.anthropic.com/v1/messages", {
      model: SCORING_MODEL, max_tokens: 1, messages: [{ role: "user", content: "ping" }],
    }, {
      headers: {
        "Content-Type": "application/json",
        "x-api-key": process.env.ANTHROPIC_API_KEY,
        "anthropic-version": "2023-06-01",
      },
      timeout: 15000,
    }).then(() => {
      console.log(`✅ Anthropic API key + model "${SCORING_MODEL}" verified`);
    }).catch((e) => {
      const status = e.response?.status;
      const msg = e.response?.data?.error?.message || e.message;
      if (status === 401 || status === 403) {
        console.error(`🚨 ANTHROPIC_API_KEY IS INVALID [${status}]: ${msg} — scoring will fail until the key is fixed.`);
      } else {
        console.error(`🚨 Scoring probe failed [${status || "no-status"}]: ${msg}`);
      }
    });
  }
  console.log("Waiting 30s before initial scrape to let Railway health check pass...");

  // Delay scrape so Railway's health check can confirm the server is alive first
  setTimeout(() => {
    try {
      const cache = loadCache();
      const age = cache.lastUpdated
        ? (Date.now() - new Date(cache.lastUpdated)) / 1000 / 60 / 60
        : 999;
      // A fresh cache with only the seeded entries means the volume is empty
      // (or missing) — scrape regardless of age in that case
      // ...and a cache written by a different scraper list means this deploy
      // changed the sources, which would otherwise wait up to 6h for the cron
      const sourcesChanged = cache.sourcesSig !== SCRAPER_SOURCES.join(",");
      if (age > 6 || cache.jobs.length < 20 || sourcesChanged) {
        const why = sourcesChanged ? "source list changed since last scrape" : "stale or thin";
        console.log(`Cache ${why} (${cache.jobs.length} jobs, ${age.toFixed(1)}h old) — running initial scrape...`);
        scrapeAllJobs().catch((e) =>
          console.error("Initial scrape error (non-fatal):", e.message)
        );
      } else {
        console.log(`Cache is ${age.toFixed(1)}h old with ${cache.jobs.length} jobs — skipping scrape.`);
      }
    } catch (e) {
      console.error("Startup scrape check error (non-fatal):", e.message);
    }
  }, 30000);
});
