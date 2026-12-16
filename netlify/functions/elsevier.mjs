// Proxy to Elsevier APIs. The browser cannot always call api.elsevier.com directly (CORS),
// so requests pass through here. The user's own key arrives in the X-ELS-APIKey header and is
// forwarded as-is; it is never stored or logged.
const ALLOWED = [/^content\/serial\/title(\/issn\/[0-9Xx-]{8,9})?$/, /^content\/search\/scopus$/];

export default async (req) => {
  const url = new URL(req.url);
  const path = url.pathname.replace(/^\/api\/elsevier\/?/, "");
  if (!ALLOWED.some((re) => re.test(path))) {
    return json({ error: "path not allowed" }, 400);
  }
  const key = req.headers.get("x-els-apikey") || "";
  if (!/^[A-Za-z0-9]{20,64}$/.test(key)) {
    return json({ error: "missing or malformed API key" }, 401);
  }
  const target = `https://api.elsevier.com/${path}${url.search}`;
  try {
    const r = await fetch(target, {
      headers: { "X-ELS-APIKey": key, Accept: "application/json" },
    });
    const body = await r.text();
    return new Response(body, {
      status: r.status,
      headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
    });
  } catch (e) {
    return json({ error: "upstream unreachable" }, 502);
  }
};

function json(obj, status) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

export const config = { path: "/api/elsevier/*" };
