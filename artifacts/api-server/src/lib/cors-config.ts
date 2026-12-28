const ALLOWED_STATIC_ORIGINS = new Set([
  "https://localhost",
  "http://localhost",
  "capacitor://localhost",
  "ionic://localhost",
  "https://openmusic-jnp8.onrender.com",
]);

function extraConfiguredOrigins(): Set<string> {
  const raw = process.env.ALLOWED_ORIGINS || "";
  return new Set(
    raw
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  );
}

export function isAllowedOrigin(origin: string | undefined): boolean {
  if (!origin) return true; // Same-origin or non-browser native requests
  if (ALLOWED_STATIC_ORIGINS.has(origin) || extraConfiguredOrigins().has(origin)) {
    return true;
  }
  try {
    const parsed = new URL(origin);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      const host = parsed.hostname.toLowerCase();
      if (host === "localhost" || host === "127.0.0.1" || host === "[::1]") {
        return true;
      }
      if (parsed.protocol === "https:" && host.endsWith(".vercel.app")) {
        return true;
      }
      if (
        process.env.NODE_ENV !== "production" &&
        (/^192\.168\.\d+\.\d+$/.test(host) || /^10\.\d+\.\d+\.\d+$/.test(host))
      ) {
        return true;
      }
    }
  } catch {
    return false;
  }
  return false;
}
