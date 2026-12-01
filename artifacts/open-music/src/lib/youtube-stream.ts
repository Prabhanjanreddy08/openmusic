import type { IncomingMessage, ServerResponse } from 'node:http';
import { Ytdl } from '@distube/ytdl-core';

export interface CachedAudioStream {
  url: string;
  mimeType: string;
  contentLength?: number;
  expiresAt: number;
}

const CHUNK_SIZE = 1024 * 1024; // 1 MB bounded chunks avoid YouTube's ~32 KB/s open-range throttle
const CACHE_TTL_MS = 2 * 3600_000;
const GET_INFO_TIMEOUT_MS = 12_000;
const CHUNK_TIMEOUT_MS = 15_000;
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

const ytdl = new Ytdl();
const streamUrlCache = new Map<string, CachedAudioStream>();
const inFlightInfo = new Map<string, Promise<CachedAudioStream | null>>();

function pickBestAudioFormat(info: Awaited<ReturnType<Ytdl['getInfo']>>) {
  const audioFormats = info.formats.filter((f) => f.hasAudio && !f.hasVideo && f.url);
  if (!audioFormats.length) return null;
  const mp4Audio = audioFormats
    .filter((f) => f.container === 'mp4' || f.mimeType?.includes('audio/mp4'))
    .sort((a, b) => (b.audioBitrate || 0) - (a.audioBitrate || 0))[0];
  return mp4Audio || audioFormats.sort((a, b) => (b.audioBitrate || 0) - (a.audioBitrate || 0))[0];
}

async function fetchStreamInfo(id: string): Promise<CachedAudioStream | null> {
  const infoPromise = ytdl.getInfo(id);
  const timeoutPromise = new Promise<never>((_, reject) => {
    const timer = setTimeout(() => reject(new Error('YouTube metadata lookup timed out')), GET_INFO_TIMEOUT_MS);
    timer.unref?.();
  });
  const info = await Promise.race([infoPromise, timeoutPromise]);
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
  if (streamUrlCache.size > 200) {
    const oldest = streamUrlCache.keys().next().value;
    if (oldest) streamUrlCache.delete(oldest);
  }
  return item;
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
    // Suffix range bytes=-N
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
    res.setHeader('Access-Control-Allow-Origin', '*');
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

    while (currentResp && !abortController.signal.aborted) {
      if (currentResp.body) {
        const reader = currentResp.body.getReader();
        try {
          while (!abortController.signal.aborted) {
            const { done, value } = await reader.read();
            if (done) break;
            if (value && value.byteLength > 0) {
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
    if (abortController.signal.aborted || err?.name === 'AbortError') {
      if (!res.writableEnded) res.end();
      return;
    }
    if (!res.headersSent) {
      res.statusCode = 502;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ error: err?.message || 'Stream error' }));
    } else if (!res.writableEnded) {
      res.end();
    }
  } finally {
    res.off('close', onResClose);
  }
}
