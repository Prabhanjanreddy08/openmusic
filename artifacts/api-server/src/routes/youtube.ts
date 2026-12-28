import { Router, type IRouter, type Request as ExpressRequest, type Response as ExpressResponse } from "express";
import { type ErrorResponse, SearchYouTubeQueryParams, SearchYouTubeResponse } from "@workspace/api-zod";
import { Ytdl } from "@distube/ytdl-core";
import { createRateLimiter } from "../middlewares/rate-limit";
import { isAllowedOrigin } from "../lib/cors-config";

const router: IRouter = Router();
const VIDEO_ID_REGEX = /^[\w-]{6,16}$/;

const searchLimiter = createRateLimiter({
  windowMs: 60_000,
  maxRequests: 180,
  message: "Too many search requests. Please wait a moment and try again.",
});

const streamLimiter = createRateLimiter({
  windowMs: 60_000,
  maxRequests: 300,
  message: "Too many stream requests. Please slow down.",
});

const prefetchLimiter = createRateLimiter({
  windowMs: 60_000,
  maxRequests: 120,
  message: "Too many prefetch requests.",
});

function setCorsHeaders(req: ExpressRequest, res: ExpressResponse): void {
  const origin = typeof req.headers.origin === "string" ? req.headers.origin : undefined;
  if (origin && isAllowedOrigin(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
  }
}
const CACHE_TTL = 5 * 60_000;
const CACHE_LIMIT = 120;
const CHUNK_SIZE = 1024 * 1024;
const WARM_HEAD_SIZE = 128 * 1024;
const GET_INFO_TIMEOUT_MS = 8_000;
const CHUNK_TIMEOUT_MS = 12_000;
const STREAM_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";

const responseCache = new Map<string, { createdAt: number; data: ReturnType<typeof SearchYouTubeResponse.parse> }>();

const ytdl = new Ytdl({
  timeoutMs: GET_INFO_TIMEOUT_MS,
  ...(process.env.YOUTUBE_COOKIE ? { cookie: process.env.YOUTUBE_COOKIE } : {}),
});
interface CachedAudioStream {
  url: string;
  mimeType: string;
  contentLength?: number;
  expiresAt: number;
  headChunk?: Uint8Array;
}
const streamUrlCache = new Map<string, CachedAudioStream>();
const inFlightInfo = new Map<string, Promise<CachedAudioStream | null>>();
const inFlightWarm = new Map<string, Promise<void>>();

async function getStreamInfo(id: string, forceRefresh = false): Promise<CachedAudioStream | null> {
  if (!forceRefresh) {
    const cached = streamUrlCache.get(id);
    if (cached && Date.now() < cached.expiresAt) return cached;
  } else {
    streamUrlCache.delete(id);
  }

  const existing = inFlightInfo.get(id);
  if (existing) return existing;

  const promise = (async () => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), GET_INFO_TIMEOUT_MS);
    timer.unref?.();
    try {
      const info = await ytdl.getInfo(id, { signal: controller.signal });
      const audioFormats = info.formats.filter((f) => f.hasAudio && !f.hasVideo && f.url);
      if (!audioFormats.length) return null;

      const mp4Audio = audioFormats
        .filter((f) => f.container === "mp4" || f.mimeType?.includes("audio/mp4"))
        .sort((a, b) => (b.audioBitrate || 0) - (a.audioBitrate || 0))[0];
      const best = mp4Audio || audioFormats.sort((a, b) => (b.audioBitrate || 0) - (a.audioBitrate || 0))[0];
      if (!best?.url) return null;

      const parsedLength = best.contentLength ? Number(best.contentLength) : undefined;
      const item: CachedAudioStream = {
        url: best.url,
        mimeType: best.mimeType || "audio/mp4",
        contentLength: parsedLength && Number.isFinite(parsedLength) && parsedLength > 0 ? parsedLength : undefined,
        expiresAt: Date.now() + 2 * 3600_000,
      };
      streamUrlCache.set(id, item);
      if (streamUrlCache.size > 200) {
        const oldest = streamUrlCache.keys().next().value;
        if (oldest) streamUrlCache.delete(oldest);
      }
      return item;
    } finally {
      clearTimeout(timer);
    }
  })().finally(() => {
    inFlightInfo.delete(id);
  });

  inFlightInfo.set(id, promise);
  return promise;
}

async function prefetchStream(id: string, warmHead = false): Promise<void> {
  const info = await getStreamInfo(id).catch(() => null);
  if (!info || !warmHead || info.headChunk) return;

  const existing = inFlightWarm.get(id);
  if (existing) return existing;

  const p = (async () => {
    try {
      const end = info.contentLength ? Math.min(WARM_HEAD_SIZE - 1, info.contentLength - 1) : WARM_HEAD_SIZE - 1;
      const resp = await fetch(info.url, {
        headers: { "User-Agent": STREAM_USER_AGENT, Range: `bytes=0-${end}` },
        signal: AbortSignal.timeout(8_000),
      });
      if (!resp.ok && resp.status !== 206) {
        await resp.body?.cancel().catch(() => {});
        return;
      }
      const crHeader = resp.headers.get("content-range");
      const totalFromRange = crHeader ? Number(/\/(\d+)$/.exec(crHeader)?.[1]) : NaN;
      if (Number.isFinite(totalFromRange) && totalFromRange > 0 && !info.contentLength) {
        info.contentLength = totalFromRange;
      }
      const buf = new Uint8Array(await resp.arrayBuffer());
      if (buf.byteLength > 0) {
        info.headChunk = buf;
      }
    } catch {
      // best effort
    }
  })().finally(() => {
    inFlightWarm.delete(id);
  });

  inFlightWarm.set(id, p);
  return p;
}

function errorBody(error: string): ErrorResponse {
  return { error };
}

router.get("/youtube/search", searchLimiter, async (req, res): Promise<void> => {
  const parsed = SearchYouTubeQueryParams.safeParse({
    q: typeof req.query.q === "string" ? req.query.q : "",
    ...(typeof req.query.pageToken === "string" ? { pageToken: req.query.pageToken } : {}),
    ...(typeof req.query.language === "string" ? { language: req.query.language } : {}),
  });
  if (!parsed.success || parsed.data.q.trim().length < 2) {
    res.status(400).json(errorBody("Enter at least two characters to search."));
    return;
  }

  const { q, pageToken, language } = parsed.data;
  const cacheKey = JSON.stringify([q.trim(), pageToken || "", language || ""]);
  const cached = responseCache.get(cacheKey);
  if (cached && Date.now() - cached.createdAt < CACHE_TTL) {
    res.json(cached.data);
    return;
  }

  const apiKey = process.env.YOUTUBE_API_KEY;

  if (apiKey) {
    const url = new URL("https://www.googleapis.com/youtube/v3/search");
    url.searchParams.set("part", "snippet");
    url.searchParams.set("type", "video");
    url.searchParams.set("videoEmbeddable", "true");
    url.searchParams.set("maxResults", "20");
    url.searchParams.set("q", q.trim());
    if (pageToken) url.searchParams.set("pageToken", pageToken);
    if (language) url.searchParams.set("relevanceLanguage", language);
    url.searchParams.set("key", apiKey);

    try {
      const upstream = await fetch(url, { signal: AbortSignal.timeout(8_000) });
      const payload = await upstream.json() as {
        error?: { errors?: Array<{ reason?: string }> };
        items?: Array<{
          id?: { videoId?: string };
          snippet?: {
            title?: string;
            channelTitle?: string;
            description?: string;
            thumbnails?: Record<string, { url?: string }>;
          };
        }>;
        nextPageToken?: string;
      };

      if (upstream.ok && payload.items && payload.items.length > 0) {
        const items = payload.items.flatMap((item) => {
          const id = item.id?.videoId;
          const snippet = item.snippet;
          if (!id || !snippet?.title) return [];
          const thumbnailUrl = snippet.thumbnails?.medium?.url
            || snippet.thumbnails?.high?.url
            || snippet.thumbnails?.default?.url
            || `https://i.ytimg.com/vi/${encodeURIComponent(id)}/default.jpg`;
          return [{
            id,
            title: snippet.title,
            channel: snippet.channelTitle || "YouTube channel",
            description: snippet.description || "",
            thumbnailUrl,
            sourceUrl: `https://www.youtube.com/watch?v=${encodeURIComponent(id)}`,
          }];
        });
        const data = SearchYouTubeResponse.parse({
          items,
          ...(payload.nextPageToken ? { nextPageToken: payload.nextPageToken } : {}),
        });
        responseCache.set(cacheKey, { createdAt: Date.now(), data });
        res.json(data);
        return;
      }
    } catch {
      // Fall through to web search scraper
    }
  }

  try {
    const searchUrl = `https://www.youtube.com/results?search_query=${encodeURIComponent(q.trim())}`;
    const upstream = await fetch(searchUrl, {
      headers: {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
        "Accept-Language": language ? `${language},en;q=0.9` : "en-US,en;q=0.9",
      },
      signal: AbortSignal.timeout(10_000),
    });

    if (!upstream.ok) {
      res.status(502).json(errorBody("YouTube search is temporarily unavailable. Check your connection."));
      return;
    }

    const html = await upstream.text();
    const match = html.match(/ytInitialData\s*=\s*(\{.*?\});\s*<\/script>/s) || html.match(/ytInitialData\s*=\s*(\{.+?\});/s);
    if (!match) {
      res.json(SearchYouTubeResponse.parse({ items: [] }));
      return;
    }

    const json = JSON.parse(match[1]);
    const sections = json.contents?.twoColumnSearchResultsRenderer?.primaryContents?.sectionListRenderer?.contents || [];
    const items: Array<{ id: string; title: string; channel: string; description: string; thumbnailUrl: string; sourceUrl: string }> = [];

    for (const section of sections) {
      const contents = section.itemSectionRenderer?.contents || [];
      for (const content of contents) {
        const v = content.videoRenderer;
        if (v && typeof v.videoId === "string" && VIDEO_ID_REGEX.test(v.videoId)) {
          const title = v.title?.runs?.map((r: { text: string }) => r.text).join("") || "";
          const channel = v.ownerText?.runs?.map((r: { text: string }) => r.text).join("") || v.shortBylineText?.runs?.map((r: { text: string }) => r.text).join("") || "YouTube Artist";
          const desc = v.detailedMetadataSnippets?.[0]?.snippetText?.runs?.map((r: { text: string }) => r.text).join("") || "";
          const rawThumb = v.thumbnail?.thumbnails?.slice(-1)[0]?.url || "";
          const thumb = /^https:\/\//i.test(rawThumb)
            ? rawThumb
            : `https://i.ytimg.com/vi/${encodeURIComponent(v.videoId)}/hqdefault.jpg`;

          items.push({
            id: v.videoId,
            title,
            channel,
            description: desc,
            thumbnailUrl: thumb,
            sourceUrl: `https://www.youtube.com/watch?v=${encodeURIComponent(v.videoId)}`,
          });
        }
      }
    }

    const data = SearchYouTubeResponse.parse({ items });
    responseCache.set(cacheKey, { createdAt: Date.now(), data });
    if (responseCache.size > CACHE_LIMIT) {
      const oldestKey = responseCache.keys().next().value;
      if (oldestKey !== undefined) responseCache.delete(oldestKey);
    }
    res.json(data);
    return;
  } catch (err) {
    req.log.warn({ err }, "YouTube web search scraper failed");
    res.status(502).json(errorBody("Could not reach YouTube. Check your connection and try again."));
    return;
  }
});

router.get("/youtube/prefetch", prefetchLimiter, (req, res): void => {
  const rawIds = typeof req.query.ids === "string" ? req.query.ids : "";
  const ids = [...new Set(rawIds.split(",").map((s) => s.trim()).filter((id) => VIDEO_ID_REGEX.test(id)))].slice(0, 5);
  const warmCount = Math.max(0, Math.min(3, Number(req.query.warm || "1") || 0));
  setCorsHeaders(req, res);
  res.json({ ok: true, count: ids.length });
  void (async () => {
    for (let i = 0; i < ids.length; i++) {
      await prefetchStream(ids[i], i < warmCount);
    }
  })();
});

router.get("/youtube/stream", streamLimiter, async (req, res): Promise<void> => {
  const id = typeof req.query.id === "string" ? req.query.id.trim() : "";
  if (!id || !VIDEO_ID_REGEX.test(id)) {
    res.status(400).json(errorBody("A valid YouTube video ID is required."));
    return;
  }

  const abortController = new AbortController();
  const onResClose = () => {
    if (!res.writableEnded) abortController.abort();
  };
  res.on("close", onResClose);

  try {
    let cached = await getStreamInfo(id);
    if (!cached) {
      res.status(404).json(errorBody("No direct audio format found for this video."));
      return;
    }

    const totalKnown = cached.contentLength;
    const rawRange = typeof req.headers.range === "string" ? req.headers.range.trim() : "";
    const rangeMatch = rawRange ? /^bytes=(\d*)-(\d*)$/i.exec(rawRange) : null;

    let hasRange = Boolean(rangeMatch);
    let start = 0;
    let end = totalKnown ? totalKnown - 1 : undefined;

    if (rangeMatch) {
      const [, rawStart, rawEnd] = rangeMatch;
      if (!rawStart && !rawEnd) {
        res.status(416).end();
        return;
      }
      if (!rawStart && rawEnd && totalKnown) {
        start = Math.max(0, totalKnown - Number(rawEnd));
        end = totalKnown - 1;
      } else {
        start = rawStart ? Number(rawStart) : 0;
        end = rawEnd ? Number(rawEnd) : totalKnown ? totalKnown - 1 : undefined;
      }
      if (Number.isNaN(start) || (end !== undefined && (Number.isNaN(end) || end < start)) || (totalKnown !== undefined && start >= totalKnown)) {
        if (totalKnown) res.setHeader("Content-Range", `bytes */${totalKnown}`);
        res.status(416).end();
        return;
      }
      if (totalKnown !== undefined && end !== undefined) {
        end = Math.min(end, totalKnown - 1);
      }
    }

    const fetchChunk = (url: string, s: number, e: number) =>
      fetch(url, {
        headers: { "User-Agent": STREAM_USER_AGENT, Range: `bytes=${s}-${e}` },
        signal: AbortSignal.any([abortController.signal, AbortSignal.timeout(CHUNK_TIMEOUT_MS)]),
      });

    const pendingWarm = inFlightWarm.get(id);
    if (pendingWarm && start < WARM_HEAD_SIZE && !(end !== undefined && end < 1024)) {
      await Promise.race([pendingWarm, new Promise((resolve) => setTimeout(resolve, 1_200))]);
    }
    if (start === 0 && end !== undefined && end < 1024 && !cached.headChunk) {
      void prefetchStream(id, true);
    }

    const cachedHead = cached.headChunk;
    if (cachedHead && start < cachedHead.byteLength) {
      const finalEnd = end !== undefined
        ? (totalKnown !== undefined ? Math.min(end, totalKnown - 1) : end)
        : (totalKnown !== undefined ? totalKnown - 1 : undefined);

      res.status(hasRange ? 206 : 200);
      res.setHeader("Content-Type", cached.mimeType || "audio/mp4");
      res.setHeader("Accept-Ranges", "bytes");
      setCorsHeaders(req, res);
      res.setHeader("Access-Control-Expose-Headers", "Content-Range, Content-Length, Accept-Ranges");
      res.setHeader("Cache-Control", "public, max-age=3600");

      if (hasRange && finalEnd !== undefined && totalKnown !== undefined) {
        res.setHeader("Content-Range", `bytes ${start}-${finalEnd}/${totalKnown}`);
        res.setHeader("Content-Length", String(finalEnd - start + 1));
      } else if (!hasRange && totalKnown !== undefined) {
        res.setHeader("Content-Length", String(totalKnown));
      }

      if (req.method === "HEAD") {
        res.end();
        return;
      }

      const headSliceEnd = finalEnd !== undefined
        ? Math.min(finalEnd + 1, cachedHead.byteLength)
        : cachedHead.byteLength;
      if (!res.write(cachedHead.subarray(start, headSliceEnd)) && !res.writableEnded && !res.destroyed) {
        await new Promise<void>((resolve) => {
          const doneWait = () => { res.off("drain", doneWait); res.off("close", doneWait); resolve(); };
          res.once("drain", doneWait);
          res.once("close", doneWait);
        });
      }
      if (res.writableEnded || res.destroyed) return;

      let cursor = start + (headSliceEnd - start);
      while (finalEnd !== undefined && cursor <= finalEnd && !abortController.signal.aborted) {
        const nextEnd = Math.min(cursor + CHUNK_SIZE - 1, finalEnd);
        let resp = await fetchChunk(cached.url, cursor, nextEnd);
        if (resp.status === 403 || resp.status === 410) {
          await resp.body?.cancel().catch(() => {});
          const refreshed = await getStreamInfo(id, true);
          if (!refreshed) break;
          cached = refreshed;
          resp = await fetchChunk(cached.url, cursor, nextEnd);
        }
        if (!resp.ok && resp.status !== 206) {
          await resp.body?.cancel().catch(() => {});
          break;
        }
        if (resp.body) {
          const reader = resp.body.getReader();
          try {
            while (!abortController.signal.aborted) {
              const { done, value } = await reader.read();
              if (done) break;
              if (value && value.byteLength > 0) {
                cursor += value.byteLength;
                if (!res.write(value) && !res.writableEnded && !res.destroyed) {
                  await new Promise<void>((resolve) => {
                    const doneWait = () => { res.off("drain", doneWait); res.off("close", doneWait); resolve(); };
                    res.once("drain", doneWait);
                    res.once("close", doneWait);
                  });
                }
                if (res.writableEnded || res.destroyed) {
                  await reader.cancel().catch(() => {});
                  return;
                }
              }
            }
          } finally {
            reader.releaseLock();
          }
        }
      }
      if (!res.writableEnded) res.end();
      return;
    }

    const firstEnd = end !== undefined ? Math.min(start + CHUNK_SIZE - 1, end) : start + CHUNK_SIZE - 1;
    let upstream = await fetchChunk(cached.url, start, firstEnd);

    if (upstream.status === 403 || upstream.status === 410) {
      await upstream.body?.cancel().catch(() => {});
      cached = await getStreamInfo(id, true);
      if (!cached) {
        res.status(404).json(errorBody("No direct audio format found for this video."));
        return;
      }
      upstream = await fetchChunk(cached.url, start, firstEnd);
    }

    if (!upstream.ok && upstream.status !== 206) {
      await upstream.body?.cancel().catch(() => {});
      res.status(502).json(errorBody(`Upstream audio returned ${upstream.status}.`));
      return;
    }

    const crHeader = upstream.headers.get("content-range");
    const totalFromRange = crHeader ? Number(/\/(\d+)$/.exec(crHeader)?.[1]) : NaN;
    const totalLength = totalKnown || (Number.isFinite(totalFromRange) && totalFromRange > 0 ? totalFromRange : undefined);
    if (totalLength && !cached.contentLength) cached.contentLength = totalLength;

    const finalEnd = end !== undefined
      ? (totalLength !== undefined ? Math.min(end, totalLength - 1) : end)
      : (totalLength !== undefined ? totalLength - 1 : undefined);

    res.status(hasRange ? 206 : 200);
    res.setHeader("Content-Type", upstream.headers.get("content-type") || cached.mimeType || "audio/mp4");
    res.setHeader("Accept-Ranges", "bytes");
    setCorsHeaders(req, res);
    res.setHeader("Access-Control-Expose-Headers", "Content-Range, Content-Length, Accept-Ranges");
    res.setHeader("Cache-Control", "public, max-age=3600");

    if (hasRange && finalEnd !== undefined && totalLength !== undefined) {
      res.setHeader("Content-Range", `bytes ${start}-${finalEnd}/${totalLength}`);
      res.setHeader("Content-Length", String(finalEnd - start + 1));
    } else if (!hasRange && totalLength !== undefined) {
      res.setHeader("Content-Length", String(totalLength));
    }

    if (req.method === "HEAD") {
      await upstream.body?.cancel().catch(() => {});
      res.end();
      return;
    }

    let cursor = start;
    let currentResp: Response | null = upstream;
    while (currentResp && !abortController.signal.aborted) {
      if (currentResp.body) {
        const reader = currentResp.body.getReader();
        try {
          while (!abortController.signal.aborted) {
            const { done, value } = await reader.read();
            if (done) break;
            if (value && value.byteLength > 0) {
              cursor += value.byteLength;
              if (!res.write(value) && !res.writableEnded && !res.destroyed) {
                await new Promise<void>((resolve) => {
                  const doneWait = () => { res.off("drain", doneWait); res.off("close", doneWait); resolve(); };
                  res.once("drain", doneWait);
                  res.once("close", doneWait);
                });
              }
              if (res.writableEnded || res.destroyed) {
                await reader.cancel().catch(() => {});
                return;
              }
            }
          }
        } finally {
          reader.releaseLock();
        }
      }
      if (finalEnd === undefined || cursor > finalEnd || abortController.signal.aborted) break;
      const nextEnd = Math.min(cursor + CHUNK_SIZE - 1, finalEnd);
      currentResp = await fetchChunk(cached.url, cursor, nextEnd);
      if (currentResp.status === 403 || currentResp.status === 410) {
        await currentResp.body?.cancel().catch(() => {});
        const refreshed = await getStreamInfo(id, true);
        if (!refreshed) break;
        cached = refreshed;
        currentResp = await fetchChunk(cached.url, cursor, nextEnd);
      }
      if (!currentResp.ok && currentResp.status !== 206) {
        await currentResp.body?.cancel().catch(() => {});
        break;
      }
    }

    if (!res.writableEnded) res.end();
  } catch (err: any) {
    if (abortController.signal.aborted) {
      if (!res.writableEnded) res.end();
      return;
    }
    req.log?.warn?.({ err, videoId: id }, "Failed to stream YouTube audio");
    if (!res.headersSent) {
      const status = err?.name === "AbortError" || err?.name === "TimeoutError" ? 504 : 502;
      res.status(status).json(errorBody("Could not stream audio from YouTube."));
    } else if (!res.writableEnded) {
      res.end();
    }
  } finally {
    res.off("close", onResClose);
  }
});

export default router;

