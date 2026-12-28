const VIDEO_ID_REGEX = /^[\w-]{6,16}$/;

function decodeHtmlEntities(str) {
  return String(str || '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#x27;/g, "'")
    .replace(/&#x2F;/g, '/');
}

function parseDurationText(text) {
  if (!text) return 0;
  const parts = String(text).split(':').map(Number);
  if (parts.some((n) => Number.isNaN(n))) return 0;
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  return 0;
}

async function fallbackToRender(q, language, pageToken) {
  const params = new URLSearchParams({ q });
  if (language) params.set('language', language);
  if (pageToken) params.set('pageToken', pageToken);
  const resp = await fetch(`https://openmusic-jnp8.onrender.com/api/youtube/search?${params}`, {
    signal: AbortSignal.timeout(12000),
  });
  if (!resp.ok) return null;
  const data = await resp.json();
  return Array.isArray(data?.items) && data.items.length > 0 ? data : null;
}

export default async function handler(req, res) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.status(405).json({ error: 'Method not allowed' });
    return;
  }

  const url = new URL(req.url || '/', 'http://localhost');
  const q = (url.searchParams.get('q') || '').trim();
  const rawLang = (url.searchParams.get('language') || '').trim();
  const language = /^[a-z]{2}$/i.test(rawLang) ? rawLang.toLowerCase() : undefined;
  const rawToken = url.searchParams.get('pageToken') || '';
  const pageToken = rawToken && rawToken.length <= 200 ? rawToken : undefined;

  res.setHeader('X-Content-Type-Options', 'nosniff');

  if (q.length < 2 || q.length > 120) {
    res.status(400).json({ error: 'Enter at least two characters to search.' });
    return;
  }

  const apiKey = process.env.YOUTUBE_API_KEY;
  if (apiKey) {
    try {
      const apiUrl = new URL('https://www.googleapis.com/youtube/v3/search');
      apiUrl.searchParams.set('part', 'snippet');
      apiUrl.searchParams.set('type', 'video');
      apiUrl.searchParams.set('videoEmbeddable', 'true');
      apiUrl.searchParams.set('maxResults', '20');
      apiUrl.searchParams.set('q', q);
      if (pageToken) apiUrl.searchParams.set('pageToken', pageToken);
      if (language) apiUrl.searchParams.set('relevanceLanguage', language);
      apiUrl.searchParams.set('key', apiKey);

      const apiResp = await fetch(apiUrl.toString(), { signal: AbortSignal.timeout(8000) });
      if (apiResp.ok) {
        const payload = await apiResp.json();
        const items = (payload.items || []).flatMap((item) => {
          const id = item.id?.videoId;
          const snippet = item.snippet;
          if (!id || !VIDEO_ID_REGEX.test(id) || !snippet?.title) return [];
          const thumbnailUrl =
            snippet.thumbnails?.high?.url ||
            snippet.thumbnails?.medium?.url ||
            snippet.thumbnails?.default?.url ||
            `https://i.ytimg.com/vi/${encodeURIComponent(id)}/hqdefault.jpg`;
          return [{
            id,
            title: decodeHtmlEntities(snippet.title),
            channel: decodeHtmlEntities(snippet.channelTitle || 'YouTube Artist'),
            description: decodeHtmlEntities(snippet.description || ''),
            thumbnailUrl,
            sourceUrl: `https://www.youtube.com/watch?v=${encodeURIComponent(id)}`,
            duration: 0,
            durationText: '',
          }];
        });
        if (items.length > 0) {
          res.setHeader('Cache-Control', 'public, s-maxage=300, stale-while-revalidate=600');
          res.status(200).json({ items, ...(payload.nextPageToken ? { nextPageToken: payload.nextPageToken } : {}) });
          return;
        }
      }
    } catch {
      // Fall through to web scraper
    }
  }

  try {
    const searchUrl = `https://www.youtube.com/results?search_query=${encodeURIComponent(q)}`;
    const upstream = await fetch(searchUrl, {
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
        'Accept-Language': language ? `${language},en;q=0.9` : 'en-US,en;q=0.9',
      },
      signal: AbortSignal.timeout(10000),
    });

    if (upstream.ok) {
      const html = await upstream.text();
      const match =
        html.match(/ytInitialData\s*=\s*(\{.*?\});\s*<\/script>/s) ||
        html.match(/ytInitialData\s*=\s*(\{.+?\});/s);
      if (match) {
        const data = JSON.parse(match[1]);
        const sections =
          data.contents?.twoColumnSearchResultsRenderer?.primaryContents?.sectionListRenderer?.contents || [];
        const items = [];

        for (const section of sections) {
          const contents = section.itemSectionRenderer?.contents || [];
          for (const content of contents) {
            const v = content.videoRenderer;
            if (v && typeof v.videoId === 'string' && VIDEO_ID_REGEX.test(v.videoId)) {
              const title = v.title?.runs?.map((r) => r.text).join('') || '';
              const channel =
                v.ownerText?.runs?.map((r) => r.text).join('') ||
                v.shortBylineText?.runs?.map((r) => r.text).join('') ||
                'YouTube Music';
              const lengthStr = v.lengthText?.simpleText || '';
              const rawThumb = v.thumbnail?.thumbnails?.slice(-1)[0]?.url || '';
              const thumbnailUrl = /^https:\/\//i.test(rawThumb)
                ? rawThumb
                : `https://i.ytimg.com/vi/${encodeURIComponent(v.videoId)}/hqdefault.jpg`;
              const desc =
                v.detailedMetadataSnippets?.[0]?.snippetText?.runs?.map((r) => r.text).join('') || '';

              items.push({
                id: v.videoId,
                title: decodeHtmlEntities(title),
                channel: decodeHtmlEntities(channel),
                description: decodeHtmlEntities(desc),
                thumbnailUrl,
                sourceUrl: `https://www.youtube.com/watch?v=${encodeURIComponent(v.videoId)}`,
                duration: parseDurationText(lengthStr),
                durationText: lengthStr,
              });
            }
          }
        }

        if (items.length > 0) {
          res.setHeader('Cache-Control', 'public, s-maxage=300, stale-while-revalidate=600');
          res.status(200).json({ items });
          return;
        }
      }
    }
  } catch {
    // Fall through to Render fallback
  }

  try {
    const renderPayload = await fallbackToRender(q, language, pageToken);
    if (renderPayload) {
      res.setHeader('Cache-Control', 'public, s-maxage=300, stale-while-revalidate=600');
      res.status(200).json(renderPayload);
      return;
    }
  } catch {
    // Fall through
  }

  res.status(502).json({ error: 'Could not reach YouTube. Try again.' });
}
