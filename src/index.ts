const SIX_MONTHS_SECONDS = 180 * 24 * 60 * 60;
const REFILL_THRESHOLD = 10;
const IMAGES_PER_REQUEST = 4;

export default {
  async fetch(request, env) {
    if (!env.GALLERY_KV) {
      return new Response(
        JSON.stringify({ error: "Missing GALLERY_KV binding in wrangler.toml" }),
        {
          status: 500,
          headers: { "Content-Type": "application/json; charset=utf-8" },
        }
      );
    }

    const url = new URL(request.url);
    let userQuery = (url.searchParams.get("q") || "").trim();
    let forceRefresh = url.searchParams.get("refresh") === "true";

    if (request.method === "POST") {
      try {
        const body = await request.json();
        if (body.query) userQuery = String(body.query).trim();
        if (body.refresh === true) forceRefresh = true;
      } catch (_) {}
    }

    if (!userQuery) {
      return new Response(
        JSON.stringify({ error: "Missing query parameter" }),
        {
          status: 400,
          headers: { "Content-Type": "application/json; charset=utf-8" },
        }
      );
    }

    try {
      const responseData = await processGalleryToolRequest(
        userQuery,
        forceRefresh,
        env
      );

      return new Response(JSON.stringify(responseData, null, 2), {
        headers: { "Content-Type": "application/json; charset=utf-8" },
      });
    } catch (err) {
      return new Response(JSON.stringify({ error: err.message }), {
        status: 500,
        headers: { "Content-Type": "application/json; charset=utf-8" },
      });
    }
  },
};

function fastHash(str) {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < str.length; i++) {
    const ch = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}

async function isKeyMarked(env, prefix, cleanQuery, targetUrl) {
  const key = `${prefix}:${cleanQuery}:${fastHash(targetUrl)}`;
  const val = await env.GALLERY_KV.get(key);
  return val !== null;
}

async function markKeyFor6Months(env, prefix, cleanQuery, targetUrl) {
  const key = `${prefix}:${cleanQuery}:${fastHash(targetUrl)}`;
  await env.GALLERY_KV.put(key, "1", { expirationTtl: SIX_MONTHS_SECONDS });
}

async function filterUnmarkedUrls(env, prefix, cleanQuery, items, urlExtractor) {
  if (items.length === 0) return [];
  const checks = await Promise.all(
    items.map(async (item) => {
      const targetUrl = urlExtractor(item);
      const marked = await isKeyMarked(env, prefix, cleanQuery, targetUrl);
      return marked ? null : item;
    })
  );
  return checks.filter(Boolean);
}

function computeBayesianDomainScore(stats) {
  if (!stats) return 0;
  const scanned = stats.pages_scanned || 0;
  const hits = stats.valid_galleries || 0;
  const subGalleries = stats.sub_gallery_links || 0;
  const staticRatio = scanned > 0 ? (stats.static_html_pages || 0) / scanned : 0.5;

  if (scanned >= 4 && hits === 0) {
    return -50;
  }

  const priorWeight = 3;
  const priorMean = 0.25;
  const bayesianHitRate = (hits + priorWeight * priorMean) / (scanned + priorWeight);
  const subGalleryBonus = Math.min(subGalleries * 0.5, 15);
  const staticBonus = staticRatio * 10;

  return Math.round((bayesianHitRate * 100 + subGalleryBonus + staticBonus) * 10) / 10;
}

async function getDomainProfiles(env, hostnames) {
  const uniqueHosts = Array.from(new Set(hostnames));
  const entries = await Promise.all(
    uniqueHosts.map(async (host) => {
      const data = await env.GALLERY_KV.get(`dom:${host}`, { type: "json" });
      return [
        host,
        data || { pages_scanned: 0, valid_galleries: 0, sub_gallery_links: 0, static_html_pages: 0 },
      ];
    })
  );
  return Object.fromEntries(entries);
}

async function updateDomainProfilesAndLeaderboard(env, domainDeltas) {
  const hosts = Object.keys(domainDeltas);
  if (hosts.length === 0) return;

  const existing = await getDomainProfiles(env, hosts);
  let eliteList = (await env.GALLERY_KV.get("elite_domains", { type: "json" })) || [];
  const eliteMap = new Map(eliteList.map((e) => [e.host, e.score]));

  const writeTasks = [];

  for (const host of hosts) {
    const prev = existing[host];
    const delta = domainDeltas[host];

    const updated = {
      pages_scanned: (prev.pages_scanned || 0) + (delta.pages_scanned || 0),
      valid_galleries: (prev.valid_galleries || 0) + (delta.valid_galleries || 0),
      sub_gallery_links: (prev.sub_gallery_links || 0) + (delta.sub_gallery_links || 0),
      static_html_pages: (prev.static_html_pages || 0) + (delta.static_html_pages || 0),
    };

    const score = computeBayesianDomainScore(updated);
    updated.score = score;

    writeTasks.push(env.GALLERY_KV.put(`dom:${host}`, JSON.stringify(updated)));

    if (score >= 40 && updated.valid_galleries >= 2) {
      eliteMap.set(host, score);
    } else if (score < 20) {
      eliteMap.delete(host);
    }
  }

  const sortedElite = Array.from(eliteMap.entries())
    .map(([host, score]) => ({ host, score }))
    .sort((a, b) => b.score - a.score)
    .slice(0, 15);

  writeTasks.push(env.GALLERY_KV.put("elite_domains", JSON.stringify(sortedElite)));
  await Promise.all(writeTasks);
}

async function fetchCandidateSiteUrls(userQuery, env) {
  const searchQuery = `${userQuery} gallery`;

  // 1. עדיפות ראשונה: שימוש פנימי ב-Worker החיפוש הסטנדרטי שכבר קיים אצלך (Service Binding)
  if (env.SEARCH_WORKER) {
    try {
      const res = await env.SEARCH_WORKER.fetch(
        `https://internal/?q=${encodeURIComponent(searchQuery)}`,
        { signal: AbortSignal.timeout(8000) }
      );
      if (res.ok) {
        const data = await res.json();
        const results = Array.isArray(data) ? data : data.results || data.urls || [];
        const urls = results
          .map((item) => (typeof item === "string" ? item : item.url))
          .filter(Boolean);
        if (urls.length > 0) return urls;
      }
    } catch (_) {}
  }

  // 2. גיבוי: פנייה ישירה ל-Tavily אם ה-Binding לא הוגדר או לא החזיר תוצאות
  if (env.TAVILY_API_KEY) {
    try {
      const searchResponse = await fetch("https://api.tavily.com/search", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${env.TAVILY_API_KEY}`,
        },
        body: JSON.stringify({
          query: searchQuery,
          search_depth: "basic",
          max_results: 8,
        }),
        signal: AbortSignal.timeout(8000),
      });

      if (searchResponse.ok) {
        const searchData = await searchResponse.json();
        return (searchData.results || []).map((r) => r.url).filter(Boolean);
      }
    } catch (_) {}
  }

  return [];
}

async function processGalleryToolRequest(userQuery, forceRefresh, env) {
  const cleanQuery = userQuery.toLowerCase().replace(/\s+/g, "_");
  const poolKey = `pool:${cleanQuery}`;

  let poolRaw = await env.GALLERY_KV.get(poolKey, { type: "json" });
  let pool = Array.isArray(poolRaw) ? poolRaw : [];

  pool = await filterUnmarkedUrls(env, "u", cleanQuery, pool, (item) => item.url);

  let triggeredNewSearch = false;

  if (forceRefresh || pool.length < REFILL_THRESHOLD) {
    triggeredNewSearch = true;

    const eliteList = (await env.GALLERY_KV.get("elite_domains", { type: "json" })) || [];
    const topEliteHosts = eliteList.slice(0, 3).map((e) => e.host);

    const scrapeResult = await runRankedGalleryScraper(
      userQuery,
      cleanQuery,
      env,
      topEliteHosts
    );

    const existingPoolUrls = new Set(pool.map((i) => i.url));
    for (const gallery of scrapeResult.galleries) {
      const freshImages = await filterUnmarkedUrls(
        env,
        "u",
        cleanQuery,
        gallery.images,
        (imgUrl) => imgUrl
      );

      for (const imgUrl of freshImages) {
        if (!existingPoolUrls.has(imgUrl)) {
          pool.push({
            url: imgUrl,
            source: gallery.gallery_url,
          });
          existingPoolUrls.add(imgUrl);
        }
      }
    }
  }

  const selectedBatch = pool.slice(0, IMAGES_PER_REQUEST);
  const remainingPool = pool.slice(IMAGES_PER_REQUEST);

  if (selectedBatch.length > 0) {
    await Promise.all([
      env.GALLERY_KV.put(poolKey, JSON.stringify(remainingPool)),
      ...selectedBatch.map((item) => markKeyFor6Months(env, "u", cleanQuery, item.url)),
    ]);
  }

  return {
    status: selectedBatch.length > 0 ? "ok" : "empty",
    query: userQuery,
    refilled: triggeredNewSearch,
    remaining_in_pool: remainingPool.length,
    images: selectedBatch.map((item) => item.url),
    sources: Array.from(new Set(selectedBatch.map((item) => item.source))),
  };
}

function scoreLink(linkUrl) {
  try {
    const path = new URL(linkUrl).pathname.toLowerCase();
    let score = 0;

    if (/(gallery|galleries|album|set|photos|pics|shoot|portfolio|collection)/i.test(path)) {
      score += 12;
    }
    if (/\/\d+/.test(path) || /-\d+/.test(path)) {
      score += 5;
    }
    const segments = path.split("/").filter(Boolean);
    if (segments.length >= 2 && segments.length <= 4) {
      score += 3;
    }
    if (/(page\/\d+|archive|search|feed|author)/i.test(path)) {
      score -= 10;
    }
    return score;
  } catch (_) {
    return 0;
  }
}

async function streamParsePage(targetUrl) {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 5500);

  try {
    const res = await fetch(targetUrl, {
      signal: controller.signal,
      headers: {
        "User-Agent": "Mozilla/5.0 (compatible; GalleryBot/1.0)",
        Accept: "text/html",
      },
    });
    clearTimeout(timeoutId);

    const contentType = (res.headers.get("content-type") || "").toLowerCase();
    if (!res.ok || !contentType.includes("text/html")) {
      return { images: [], links: [], isStaticFriendly: false, highValueLinksCount: 0 };
    }

    const baseUrl = new URL(targetUrl);
    const imagesSet = new Set();
    const linksSet = new Set();
    let rawImgTagsCount = 0;

    const badKeywords = [
      "logo",
      "icon",
      "avatar",
      "banner",
      "spinner",
      "pixel",
      "ads",
      "button",
      "thumb",
      "thumbnail",
      "small",
    ];
    const validExt = /\.(jpg|jpeg|png|webp)$/i;
    const ignoreLinkWords = [
      "contact",
      "about",
      "login",
      "register",
      "cart",
      "checkout",
      "privacy",
      "terms",
      "policy",
      "tag",
      "category",
      "wp-json",
      "feed",
    ];

    const rewriter = new HTMLRewriter()
      .on("body img", {
        element(el) {
          rawImgTagsCount++;
          const rawSrc =
            el.getAttribute("data-src") ||
            el.getAttribute("data-lazy-src") ||
            el.getAttribute("data-original") ||
            el.getAttribute("src");

          if (!rawSrc || rawSrc.startsWith("data:")) return;

          try {
            const fullUrl = new URL(rawSrc, baseUrl).href;
            const cleanPath = fullUrl.split("?")[0].toLowerCase();

            if (
              validExt.test(cleanPath) &&
              !badKeywords.some((kw) => cleanPath.includes(kw))
            ) {
              imagesSet.add(fullUrl);
            }
          } catch (_) {}
        },
      })
      .on("a[href]", {
        element(el) {
          const href = el.getAttribute("href");
          if (!href || href.startsWith("#") || href.startsWith("javascript:")) return;

          try {
            const fullLink = new URL(href, baseUrl);
            if (
              fullLink.hostname === baseUrl.hostname &&
              fullLink.pathname !== baseUrl.pathname &&
              !validExt.test(fullLink.pathname) &&
              !ignoreLinkWords.some((w) => fullLink.pathname.toLowerCase().includes(w))
            ) {
              linksSet.add(fullLink.origin + fullLink.pathname);
            }
          } catch (_) {}
        },
      });

    const transformed = rewriter.transform(res);
    await transformed.arrayBuffer();

    const sortedLinks = Array.from(linksSet).sort(
      (a, b) => scoreLink(b) - scoreLink(a)
    );
    const highValueLinksCount = sortedLinks.filter((l) => scoreLink(l) >= 10).length;
    const isStaticFriendly = rawImgTagsCount >= 5 && imagesSet.size >= 3;

    return {
      images: Array.from(imagesSet),
      links: sortedLinks,
      isStaticFriendly,
      highValueLinksCount,
    };
  } catch (_) {
    clearTimeout(timeoutId);
    return { images: [], links: [], isStaticFriendly: false, highValueLinksCount: 0 };
  }
}

async function runRankedGalleryScraper(userQuery, cleanQuery, env, topEliteHosts) {
  const TARGET_GALLERIES = 4;
  const validGalleries = [];
  let subrequestsCount = 0;
  const MAX_SUBREQUESTS = 40;

  subrequestsCount++;
  const searchUrls = await fetchCandidateSiteUrls(userQuery, env);

  const eliteEntryUrls = topEliteHosts.map((host) => `https://${host}/`);
  const combinedCandidates = Array.from(new Set([...eliteEntryUrls, ...searchUrls]));

  const candidateHosts = combinedCandidates
    .map((u) => {
      try {
        return new URL(u).hostname;
      } catch (_) {
        return null;
      }
    })
    .filter(Boolean);

  const domainProfiles = await getDomainProfiles(env, candidateHosts);

  const rankedSites = combinedCandidates
    .map((siteUrl) => {
      let host = "";
      try {
        host = new URL(siteUrl).hostname;
      } catch (_) {}
      const score = computeBayesianDomainScore(domainProfiles[host]);
      return { siteUrl, host, score };
    })
    .filter((item) => item.host && item.score > -40)
    .sort((a, b) => b.score - a.score);

  const domainDeltas = {};
  const recordDelta = (host, pages, hits, subLinks, staticPages) => {
    if (!domainDeltas[host]) {
      domainDeltas[host] = {
        pages_scanned: 0,
        valid_galleries: 0,
        sub_gallery_links: 0,
        static_html_pages: 0,
      };
    }
    domainDeltas[host].pages_scanned += pages;
    domainDeltas[host].valid_galleries += hits;
    domainDeltas[host].sub_gallery_links += subLinks;
    domainDeltas[host].static_html_pages += staticPages;
  };

  for (const { siteUrl, host } of rankedSites) {
    if (
      validGalleries.length >= TARGET_GALLERIES ||
      subrequestsCount >= MAX_SUBREQUESTS
    ) {
      break;
    }

    subrequestsCount++;
    const mainPage = await streamParsePage(siteUrl);

    recordDelta(
      host,
      1,
      0,
      mainPage.highValueLinksCount,
      mainPage.isStaticFriendly ? 1 : 0
    );

    const isMainPageScanned = await isKeyMarked(env, "s", cleanQuery, siteUrl);
    if (
      !isMainPageScanned &&
      mainPage.images.length >= 12 &&
      mainPage.images.length <= 35
    ) {
      await markKeyFor6Months(env, "s", cleanQuery, siteUrl);
      recordDelta(host, 0, 1, 0, 0);
      validGalleries.push({
        source_site: siteUrl,
        gallery_url: siteUrl,
        image_count: mainPage.images.length,
        images: mainPage.images,
      });
      if (validGalleries.length >= TARGET_GALLERIES) break;
    }

    const unscannedLinks = await filterUnmarkedUrls(
      env,
      "s",
      cleanQuery,
      mainPage.links.slice(0, 20),
      (l) => l
    );

    const topCandidates = unscannedLinks.slice(0, 10);

    for (let i = 0; i < topCandidates.length; i += 5) {
      if (
        validGalleries.length >= TARGET_GALLERIES ||
        subrequestsCount >= MAX_SUBREQUESTS
      ) {
        break;
      }

      const batch = topCandidates.slice(i, i + 5);
      subrequestsCount += batch.length;

      await Promise.all(
        batch.map((u) => markKeyFor6Months(env, "s", cleanQuery, u))
      );

      const results = await Promise.all(
        batch.map(async (galleryUrl) => {
          const parsed = await streamParsePage(galleryUrl);
          return { galleryUrl, parsed };
        })
      );

      for (const { galleryUrl, parsed } of results) {
        recordDelta(
          host,
          1,
          0,
          parsed.highValueLinksCount,
          parsed.isStaticFriendly ? 1 : 0
        );

        if (validGalleries.length >= TARGET_GALLERIES) break;
        if (parsed.images.length >= 12 && parsed.images.length <= 35) {
          recordDelta(host, 0, 1, 0, 0);
          validGalleries.push({
            source_site: siteUrl,
            gallery_url: galleryUrl,
            image_count: parsed.images.length,
            images: parsed.images,
          });
        }
      }
    }
  }

  await updateDomainProfilesAndLeaderboard(env, domainDeltas);

  return {
    query: userQuery,
    galleries: validGalleries,
  };
}
