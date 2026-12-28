import type { IncomingMessage, ServerResponse } from 'node:http';
import { Ytdl } from '@distube/ytdl-core';

export interface CachedAudioStream {
  url: string;
  mimeType: string;
  contentLength?: number;
  expiresAt: number;
  headChunk?: Uint8Array;
}

const CHUNK_SIZE = 1024 * 1024; // 1 MB bounded chunks avoid YouTube's ~32 KB/s open-range throttle
const WARM_HEAD_SIZE = 128 * 1024; // 128 KB instant-start buffer (~8s of 128kbps AAC)
const CACHE_TTL_MS = 2 * 3600_000;
const GET_INFO_TIMEOUT_MS = 8_000;
const CHUNK_TIMEOUT_MS = 12_000;
const MAX_STREAM_CACHE = 200;
const MAX_WARM_HEADS = 30;
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

export function setSafeCorsHeaders(req: IncomingMessage, res: ServerResponse): void {
  const origin = typeof req.headers.origin === 'string' ? req.headers.origin : undefined;
  if (!origin) return;
  try {
    const parsed = new URL(origin);
    const host = parsed.hostname.toLowerCase();
    const isLocal =
      host === 'localhost' ||
      host === '127.0.0.1' ||
      host === '[::1]' ||
      /^192\.168\.\d+\.\d+$/.test(host) ||
      /^10\.\d+\.\d+\.\d+$/.test(host);
    if ((parsed.protocol === 'http:' || parsed.protocol === 'https:') && isLocal) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
    }
  } catch {
    // Ignore malformed origin
  }
}

const ytdl = new Ytdl({ timeoutMs: GET_INFO_TIMEOUT_MS });
const streamUrlCache = new Map<string, CachedAudioStream>();
const inFlightInfo = new Map<string, Promise<CachedAudioStream | null>>();
const inFlightWarm = new Map<string, Promise<void>>();

function pickBestAudioFormat(info: Awaited<ReturnType<Ytdl['getInfo']>>) {
  const audioFormats = info.formats.filter((f) => f.hasAudio && !f.hasVideo && f.url);
  if (!audioFormats.length) return null;
  const mp4Audio = audioFormats
    .filter((f) => f.container === 'mp4' || f.mimeType?.includes('audio/mp4'))
    .sort((a, b) => (b.audioBitrate || 0) - (a.audioBitrate || 0))[0];
  return mp4Audio || audioFormats.sort((a, b) => (b.audioBitrate || 0) - (a.audioBitrate || 0))[0];
}

function evictWarmHeadsIfNeeded() {
  let warmCount = 0;
  for (const entry of streamUrlCache.values()) {
    if (entry.headChunk) warmCount++;
  }
  if (warmCount <= MAX_WARM_HEADS) return;
  for (const entry of streamUrlCache.values()) {
    if (entry.headChunk) {
      entry.headChunk = undefined;
      warmCount--;
      if (warmCount <= MAX_WARM_HEADS) break;
    }
  }
}

async function fetchStreamInfo(id: string): Promise<CachedAudioStream | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), GET_INFO_TIMEOUT_MS);
  timer.unref?.();
  try {
    const info = await ytdl.getInfo(id, { signal: controller.signal });
    const best = pickBestAudioFormat(info);
    if (!best?.url) return null;

    const parsedLength = best.contentLength ? Number(best.contentLength) : undefined;
    const item: CachedAudioStream = {
      url: best.url,
      mimeType: best.mimeType || 'audio/mp4',
      contentLength: parsedLength && Number.isFinite(parsedLength) && parsedLength > 0 ? parsedLength : undefined,
      expiresAt: Date.now() + CACHE_TTL_MS,
    };
    streamUrlCache.set(id, item);
    if (streamUrlCache.size > MAX_STREAM_CACHE) {
      const oldest = streamUrlCache.keys().next().value;
      if (oldest) streamUrlCache.delete(oldest);
    }
    return item;
  } finally {
    clearTimeout(timer);
  }
}

export async function getStreamInfo(id: string, forceRefresh = false): Promise<CachedAudioStream | null> {
  if (!forceRefresh) {
    const cached = streamUrlCache.get(id);
    if (cached && Date.now() < cached.expiresAt) {
      return cached;
    }
  } else {
    streamUrlCache.delete(id);
  }

  const existing = inFlightInfo.get(id);
  if (existing) return existing;

  const promise = fetchStreamInfo(id).finally(() => {
    inFlightInfo.delete(id);
  });
  inFlightInfo.set(id, promise);
  return promise;
}

export async function prefetchStream(id: string, warmHead = false): Promise<void> {
  const info = await getStreamInfo(id).catch(() => null);
  if (!info || !warmHead || info.headChunk) return;

  const existingWarm = inFlightWarm.get(id);
  if (existingWarm) return existingWarm;

  const warmPromise = (async () => {
    try {
      const end = info.contentLength ? Math.min(WARM_HEAD_SIZE - 1, info.contentLength - 1) : WARM_HEAD_SIZE - 1;
      const resp = await fetch(info.url, {
        headers: {
          'User-Agent': USER_AGENT,
          Range: `bytes=0-${end}`,
        },
        signal: AbortSignal.timeout(8_000),
      });
      if (!resp.ok && resp.status !== 206) {
        await resp.body?.cancel().catch(() => {});
        return;
      }
      const total = info.contentLength || parseTotalFromContentRange(resp.headers.get('content-range'));
      if (total && !info.contentLength) info.contentLength = total;
      const buf = new Uint8Array(await resp.arrayBuffer());
      if (buf.byteLength > 0) {
        info.headChunk = buf;
        evictWarmHeadsIfNeeded();
      }
    } catch {
      // Best-effort warm cache
    }
  })().finally(() => {
    inFlightWarm.delete(id);
  });

  inFlightWarm.set(id, warmPromise);
  return warmPromise;
}

export async function handleYouTubePrefetch(ids: string[], warmCount: number): Promise<void> {
  const uniqueIds = [...new Set(ids.filter((id) => /^[\w-]{6,16}$/.test(id)))].slice(0, 5);
  // Small concurrency limit to avoid overwhelming YouTube or CPU
  const concurrency = 2;
  let index = 0;
  const workers = Array.from({ length: Math.min(concurrency, uniqueIds.length) }, async () => {
    while (index < uniqueIds.length) {
      const currentIdx = index++;
      const id = uniqueIds[currentIdx];
      await prefetchStream(id, currentIdx < warmCount);
    }
  });
  await Promise.allSettled(workers);
}

function parseRangeHeader(
  rangeHeader: string | undefined,
  totalLength?: number
): { start: number; end?: number; hasRange: boolean; invalid: boolean } {
  if (!rangeHeader) {
    return { start: 0, end: totalLength ? totalLength - 1 : undefined, hasRange: false, invalid: false };
  }
  const match = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim());
  if (!match) {
    return { start: 0, end: totalLength ? totalLength - 1 : undefined, hasRange: false, invalid: false };
  }

  const [, rawStart, rawEnd] = match;
  if (!rawStart && !rawEnd) {
    return { start: 0, end: undefined, hasRange: true, invalid: true };
  }

  let start: number;
  let end: number | undefined;
  if (!rawStart && rawEnd) {
    if (!totalLength) {
      return { start: 0, end: undefined, hasRange: true, invalid: false };
    }
    const suffix = Number(rawEnd);
    start = Math.max(0, totalLength - suffix);
    end = totalLength - 1;
  } else {
    start = Number(rawStart);
    end = rawEnd ? Number(rawEnd) : totalLength ? totalLength - 1 : undefined;
  }

  if (Number.isNaN(start) || (end !== undefined && (Number.isNaN(end) || end < start))) {
    return { start: 0, end: undefined, hasRange: true, invalid: true };
  }
  if (totalLength !== undefined) {
    if (start >= totalLength) {
      return { start, end, hasRange: true, invalid: true };
    }
    if (end !== undefined) {
      end = Math.min(end, totalLength - 1);
    }
  }
  return { start, end, hasRange: true, invalid: false };
}

function parseTotalFromContentRange(header: string | null): number | undefined {
  if (!header) return undefined;
  const match = /\/(\d+)$/.exec(header.trim());
  if (!match) return undefined;
  const total = Number(match[1]);
  return Number.isFinite(total) && total > 0 ? total : undefined;
}

async function fetchBoundedChunk(
  url: string,
  start: number,
  end: number,
  clientSignal: AbortSignal
): Promise<Response> {
  const timeoutSignal = AbortSignal.timeout(CHUNK_TIMEOUT_MS);
  const signal = AbortSignal.any([clientSignal, timeoutSignal]);
  return fetch(url, {
    headers: {
      'User-Agent': USER_AGENT,
      Range: `bytes=${start}-${end}`,
    },
    signal,
  });
}

async function writeChunkWithBackpressure(res: ServerResponse, chunk: Uint8Array): Promise<boolean> {
  if (res.writableEnded || res.destroyed) return false;
  const canContinue = res.write(chunk);
  if (canContinue) return true;
  await new Promise<void>((resolve) => {
    const onDrain = () => {
      cleanup();
      resolve();
    };
    const onClose = () => {
      cleanup();
      resolve();
    };
    const cleanup = () => {
      res.off('drain', onDrain);
      res.off('close', onClose);
    };
    res.once('drain', onDrain);
    res.once('close', onClose);
  });
  return !res.writableEnded && !res.destroyed;
}

export async function handleYouTubeStream(req: IncomingMessage, res: ServerResponse, id: string): Promise<void> {
  const abortController = new AbortController();
  const onResClose = () => {
    if (!res.writableEnded) {
      abortController.abort();
    }
  };
  res.on('close', onResClose);

  try {
    let streamInfo = await getStreamInfo(id);
    if (!streamInfo) {
      res.statusCode = 404;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ error: 'No direct audio format found for this video.' }));
      return;
    }

    const parsed = parseRangeHeader(
      typeof req.headers.range === 'string' ? req.headers.range : undefined,
      streamInfo.contentLength
    );
    if (parsed.invalid) {
      res.statusCode = 416;
      if (streamInfo.contentLength) {
        res.setHeader('Content-Range', `bytes */${streamInfo.contentLength}`);
      }
      res.end();
      return;
    }

    const pendingWarm = inFlightWarm.get(id);
    if (pendingWarm && parsed.start < WARM_HEAD_SIZE && !(parsed.end !== undefined && parsed.end < 1024)) {
      await Promise.race([pendingWarm, new Promise((resolve) => setTimeout(resolve, 1_200))]);
    }
    if (parsed.start === 0 && parsed.end !== undefined && parsed.end < 1024 && !streamInfo.headChunk) {
      void prefetchStream(id, true);
    }

    // Fast path: serve cached head chunk from RAM immediately if request starts inside it
    const cachedHead = streamInfo.headChunk;
    if (cachedHead && parsed.start < cachedHead.byteLength) {
      const totalLength = streamInfo.contentLength;
      const finalEnd =
        parsed.end !== undefined
          ? totalLength !== undefined
            ? Math.min(parsed.end, totalLength - 1)
            : parsed.end
          : totalLength !== undefined
            ? totalLength - 1
            : undefined;

      res.statusCode = parsed.hasRange ? 206 : 200;
      res.setHeader('Content-Type', streamInfo.mimeType || 'audio/mp4');
      res.setHeader('Accept-Ranges', 'bytes');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      setSafeCorsHeaders(req, res);
      res.setHeader('Access-Control-Expose-Headers', 'Content-Range, Content-Length, Accept-Ranges');
      res.setHeader('Cache-Control', 'public, max-age=3600');

      if (parsed.hasRange && finalEnd !== undefined && totalLength !== undefined) {
        res.setHeader('Content-Range', `bytes ${parsed.start}-${finalEnd}/${totalLength}`);
        res.setHeader('Content-Length', String(finalEnd - parsed.start + 1));
      } else if (!parsed.hasRange && totalLength !== undefined) {
        res.setHeader('Content-Length', String(totalLength));
      }

      if (req.method === 'HEAD') {
        res.end();
        return;
      }

      const headSliceEnd = finalEnd !== undefined
        ? Math.min(finalEnd + 1, cachedHead.byteLength)
        : cachedHead.byteLength;
      const ok = await writeChunkWithBackpressure(res, cachedHead.subarray(parsed.start, headSliceEnd));
      if (!ok) return;

      let cursor = parsed.start + (headSliceEnd - parsed.start);
      while (finalEnd !== undefined && cursor <= finalEnd && !abortController.signal.aborted) {
        const nextEnd = Math.min(cursor + CHUNK_SIZE - 1, finalEnd);
        let resp = await fetchBoundedChunk(streamInfo.url, cursor, nextEnd, abortController.signal);
        if (resp.status === 403 || resp.status === 410) {
          await resp.body?.cancel().catch(() => {});
          const refreshed = await getStreamInfo(id, true);
          if (!refreshed) break;
          streamInfo = refreshed;
          resp = await fetchBoundedChunk(streamInfo.url, cursor, nextEnd, abortController.signal);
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
                const writeOk = await writeChunkWithBackpressure(res, value);
                if (!writeOk) {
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

    const firstChunkEnd =
      parsed.end !== undefined
        ? Math.min(parsed.start + CHUNK_SIZE - 1, parsed.end)
        : parsed.start + CHUNK_SIZE - 1;

    let firstResp = await fetchBoundedChunk(streamInfo.url, parsed.start, firstChunkEnd, abortController.signal);
    if (firstResp.status === 403 || firstResp.status === 410) {
      await firstResp.body?.cancel().catch(() => {});
      streamInfo = await getStreamInfo(id, true);
      if (!streamInfo) {
        res.statusCode = 404;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ error: 'Audio stream not found.' }));
        return;
      }
      firstResp = await fetchBoundedChunk(streamInfo.url, parsed.start, firstChunkEnd, abortController.signal);
    }

    if (!firstResp.ok && firstResp.status !== 206) {
      await firstResp.body?.cancel().catch(() => {});
      res.statusCode = 502;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ error: `Upstream audio returned ${firstResp.status}` }));
      return;
    }

    const totalLength =
      streamInfo.contentLength || parseTotalFromContentRange(firstResp.headers.get('content-range'));
    if (totalLength && !streamInfo.contentLength) {
      streamInfo.contentLength = totalLength;
    }

    const finalEnd =
      parsed.end !== undefined
        ? totalLength !== undefined
          ? Math.min(parsed.end, totalLength - 1)
          : parsed.end
        : totalLength !== undefined
          ? totalLength - 1
          : undefined;

    res.statusCode = parsed.hasRange ? 206 : 200;
    res.setHeader('Content-Type', firstResp.headers.get('content-type') || streamInfo.mimeType || 'audio/mp4');
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    setSafeCorsHeaders(req, res);
    res.setHeader('Access-Control-Expose-Headers', 'Content-Range, Content-Length, Accept-Ranges');
    res.setHeader('Cache-Control', 'public, max-age=3600');

    if (parsed.hasRange && finalEnd !== undefined && totalLength !== undefined) {
      res.setHeader('Content-Range', `bytes ${parsed.start}-${finalEnd}/${totalLength}`);
      res.setHeader('Content-Length', String(finalEnd - parsed.start + 1));
    } else if (!parsed.hasRange && totalLength !== undefined) {
      res.setHeader('Content-Length', String(totalLength));
    }

    if (req.method === 'HEAD') {
      await firstResp.body?.cancel().catch(() => {});
      res.end();
      return;
    }

    let cursor = parsed.start;
    let currentResp: Response | null = firstResp;
    const shouldSaveHead = parsed.start === 0 && !streamInfo.headChunk;
    const headChunks: Uint8Array[] = [];
    let headBytes = 0;

    while (currentResp && !abortController.signal.aborted) {
      if (currentResp.body) {
        const reader = currentResp.body.getReader();
        try {
          while (!abortController.signal.aborted) {
            const { done, value } = await reader.read();
            if (done) break;
            if (value && value.byteLength > 0) {
              if (shouldSaveHead && headBytes < WARM_HEAD_SIZE) {
                const take = Math.min(value.byteLength, WARM_HEAD_SIZE - headBytes);
                headChunks.push(value.subarray(0, take));
                headBytes += take;
                if (headBytes >= WARM_HEAD_SIZE) {
                  const combined = new Uint8Array(headBytes);
                  let offset = 0;
                  for (const part of headChunks) {
                    combined.set(part, offset);
                    offset += part.byteLength;
                  }
                  streamInfo.headChunk = combined;
                  evictWarmHeadsIfNeeded();
                }
              }
              cursor += value.byteLength;
              const ok = await writeChunkWithBackpressure(res, value);
              if (!ok) {
                await reader.cancel().catch(() => {});
                return;
              }
            }
          }
        } finally {
          reader.releaseLock();
        }
      }

      if (finalEnd === undefined || cursor > finalEnd || abortController.signal.aborted) {
        break;
      }

      const nextEnd = Math.min(cursor + CHUNK_SIZE - 1, finalEnd);
      currentResp = await fetchBoundedChunk(streamInfo.url, cursor, nextEnd, abortController.signal);
      if (currentResp.status === 403 || currentResp.status === 410) {
        await currentResp.body?.cancel().catch(() => {});
        const refreshed = await getStreamInfo(id, true);
        if (!refreshed) break;
        streamInfo = refreshed;
        currentResp = await fetchBoundedChunk(streamInfo.url, cursor, nextEnd, abortController.signal);
      }
      if (!currentResp.ok && currentResp.status !== 206) {
        await currentResp.body?.cancel().catch(() => {});
        break;
      }
    }

    if (!res.writableEnded) {
      res.end();
    }
  } catch (err: any) {
    if (abortController.signal.aborted) {
      if (!res.writableEnded) res.end();
      return;
    }
    if (!res.headersSent) {
      const status = err?.name === 'AbortError' || err?.name === 'TimeoutError' ? 504 : 502;
      res.statusCode = status;
      res.setHeader('Content-Type', 'application/json');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.end(JSON.stringify({ error: 'Stream error' }));
    } else if (!res.writableEnded) {
      res.end();
    }
  } finally {
    res.off('close', onResClose);
  }
}
