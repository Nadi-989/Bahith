// Fallback route to OpenAlex. The site calls OpenAlex directly from each visitor's browser
// (each visitor gets OpenAlex's own free daily allowance). Only when that allowance runs out
// does the page retry through here, which adds the site owner's OpenAlex key if one is set
// in the Netlify environment variable OPENALEX_API_KEY. Without that variable it just relays.
const ALLOWED = /^(works|authors|sources|autocomplete\/authors)(\/[A-Za-z0-9:._-]+)?$/;

export default async (req) => {
  const url = new URL(req.url);
  const path = url.pathname.replace(/^\/api\/openalex\/?/, "");
  if (!ALLOWED.test(path)) {
    return new Response(JSON.stringify({ error: "path not allowed" }), { status: 400 });
  }
  const params = url.searchParams;
  params.delete("api_key");
  const key = process.env.OPENALEX_API_KEY;
  if (key) params.set("api_key", key);
  try {
    const r = await fetch(`https://api.openalex.org/${path}?${params}`);
    return new Response(await r.text(), {
      status: r.status,
      headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
    });
  } catch (e) {
    return new Response(JSON.stringify({ error: "upstream unreachable" }), { status: 502 });
  }
};

export const config = { path: "/api/openalex/*" };
