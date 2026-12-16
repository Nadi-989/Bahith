/* باحث — منطق الموقع. لا مكتبات خارجية (عدا SheetJS عند تنزيل Excel). */
(() => {
  "use strict";

  // ------------------------------------------------------------------ utils
  const $ = (s, el = document) => el.querySelector(s);
  const $$ = (s, el = document) => [...el.querySelectorAll(s)];
  const OA = "https://api.openalex.org";
  const PER_PAGE = 100;
  const JOURNAL_TTL = 30 * 24 * 3600 * 1000;

  const store = {
    get(k, d) { try { const v = localStorage.getItem("bahith." + k); return v === null ? d : JSON.parse(v); } catch { return d; } },
    set(k, v) { try { localStorage.setItem("bahith." + k, JSON.stringify(v)); } catch { /* storage full or blocked */ } },
    del(k) { try { localStorage.removeItem("bahith." + k); } catch { /* ignore */ } },
  };

  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const num = (n) => Number(n || 0).toLocaleString("en-US");
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const isLatin = (s) => /^[\s\p{Script=Latin}\p{N}\p{P}\p{S}]*$/u.test(String(s || "").slice(0, 200));

  function toast(msg) {
    const t = $("#toast");
    t.textContent = msg; t.hidden = false;
    clearTimeout(toast._t); toast._t = setTimeout(() => (t.hidden = true), 2600);
  }

  class UserError extends Error {
    constructor(msg, code) { super(msg); this.code = code; }
  }

  function cleanDoi(d) {
    return String(d || "").trim().replace(/^(https?:\/\/(dx\.)?doi\.org\/|doi:)/i, "").toLowerCase();
  }
  function shortId(id) { return String(id || "").replace(/\/$/, "").split("/").pop(); }
  function abstractOf(inv) {
    if (!inv) return "";
    const pos = [];
    for (const [w, idx] of Object.entries(inv)) for (const i of idx) pos.push([i, w]);
    return pos.sort((a, b) => a[0] - b[0]).map((p) => p[1]).join(" ");
  }
  function quartile(p) {
    p = parseFloat(p);
    if (isNaN(p)) return "";
    return p >= 75 ? "Q1" : p >= 50 ? "Q2" : p >= 25 ? "Q3" : "Q4";
  }
  function normIssn(s) {
    s = String(s || "").toUpperCase().replace(/[^0-9X]/g, "");
    return s.length === 8 ? s.slice(0, 4) + "-" + s.slice(4) : "";
  }

  // ------------------------------------------------------------------ OpenAlex
  // OpenAlex: each visitor first uses their own free daily allowance (no key). When that runs out,
  // the request is repeated with the site's free OpenAlex key from config.js, if one is set.
  const OA_CACHE = new Map();
  async function openalex(path, params) {
    const qs = new URLSearchParams(params).toString();
    const cacheKey = `${path}?${qs}`;
    if (OA_CACHE.has(cacheKey)) return OA_CACHE.get(cacheKey);
    const siteKey = (window.BAHITH_CONFIG || {}).openalexKey || "";
    const useKeyFirst = store.get("oaUseKey", "") === new Date().toISOString().slice(0, 10);
    const call = async (withKey) => {
      const q = withKey ? `${qs}${qs ? "&" : ""}api_key=${encodeURIComponent(siteKey)}` : qs;
      try { return await fetch(`${OA}/${path}?${q}`); } catch { return null; }
    };
    let r = await call(!!siteKey && useKeyFirst);
    if (r && r.status === 429 && siteKey && !useKeyFirst) {
      store.set("oaUseKey", new Date().toISOString().slice(0, 10));   // remember for today
      r = await call(true);
    }
    if (!r) throw new UserError("تعذّر الاتصال بقاعدة البيانات. تأكد من اتصالك بالإنترنت وحاول مرة أخرى.");
    if (r.status === 429) throw new UserError("limit", 429);
    if (!r.ok) {
      let msg = "";
      try { const j = await r.json(); msg = j.message || j.error || ""; } catch { /* not json */ }
      if (r.status === 400) throw new UserError("صيغة البحث غير صحيحة. تأكد من إغلاق الأقواس وعلامات التنصيص، واكتب AND و OR و NOT بأحرف كبيرة.", 400);
      throw new UserError(`ردّت قاعدة البيانات بخطأ (${r.status}). ${msg}`.trim(), r.status);
    }
    const data = await r.json();
    OA_CACHE.set(cacheKey, data);
    if (OA_CACHE.size > 200) OA_CACHE.delete(OA_CACHE.keys().next().value);
    return data;
  }

  // ---- Crossref: backup search when the main database's free daily limit is used up ----
  const CR = "https://api.crossref.org";
  const today = () => new Date().toISOString().slice(0, 10);
  const backupActive = () => store.get("backup", "") === today();
  const CR_TYPES = { article: "journal-article", review: "journal-article", "book-chapter": "book-chapter", book: "book", dissertation: "dissertation", preprint: "posted-content" };
  const CR_TYPE_BACK = { "journal-article": "article", "book-chapter": "book-chapter", book: "book", monograph: "book", "edited-book": "book", dissertation: "dissertation", "posted-content": "preprint", "proceedings-article": "proceedings-article", "reference-entry": "other", report: "report", dataset: "dataset" };
  async function crossref(path, params) {
    const qs = new URLSearchParams(params).toString();
    const key = `cr:${path}?${qs}`;
    if (OA_CACHE.has(key)) return OA_CACHE.get(key);
    let r;
    try { r = await fetch(`${CR}/${path}${qs ? "?" + qs : ""}`); }
    catch { throw new UserError("تعذّر الاتصال بقاعدة البيانات. تأكد من اتصالك بالإنترنت وحاول مرة أخرى."); }
    if (r.status === 404) return null;
    if (!r.ok) throw new UserError(r.status === 429 ? "الخادم مشغول الآن. انتظر دقيقة وحاول مرة أخرى." : "تعذّر إكمال البحث الآن. جرّب كلمات أبسط أو حاول بعد قليل.", r.status);
    const data = await r.json();
    OA_CACHE.set(key, data);
    return data;
  }
  const ORCID_RE = /(\d{4}-\d{4}-\d{4}-\d{3}[\dXx])/;
  const normName = (n) => String(n || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z\s]/g, " ").replace(/\s+/g, " ").trim();
  function sameName(a, b) {
    // first name and surname must both appear in the author's name; middle names may be missing or
    // shortened (Nadia M. Hussien). Common spelling swaps are tolerated: Hussien/Hussein/Hussain, Mahmood/Mahmoud.
    const fold = (w) => w.replace(/ie/g, "ei").replace(/ou|oo/g, "u").replace(/ee/g, "i");
    const words = normName(b).split(" ").filter(Boolean).map(fold);
    const name = normName(a).split(" ").filter(Boolean).map(fold);
    if (!words.length || !name.length) return false;
    // the typed first name must be the author's first name, and the typed surname their last name
    const first = words[0], last = words[words.length - 1];
    if (name[0] !== first || name[name.length - 1] !== last) return false;
    // any middle name typed must match fully or by its initial
    // if a middle name was typed, the author's name must carry it too (in full or as an initial)
    const middle = name.slice(1, -1);
    return words.slice(1, -1).every((w) => middle.some((n) => n === w || (n.length === 1 && n === w[0]) || (w.length === 1 && n[0] === w)));
  }
  function uniMatcher(uni) {
    const key = (t) => String(t || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]/g, "");
    const stop = new Set(["university", "univ", "college", "of", "the", "al", "and", "faculty", "department", "dept"]);
    const parts = String(uni || "").toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 2 && !stop.has(w)).map((w) => key(w).slice(0, 9));
    if (!parts.length) return null;
    // keep a paper unless it lists affiliations and none of them names this university
    return (item) => !item.affiliations.length || item.affiliations.some((a) => { const k = key(a); return parts.every((p) => k.includes(p)); });
  }
  function plainQuery(text) {
    // Crossref has no Boolean search: drop NOT terms and operators, keep the words.
    let t = String(text || "").replace(/[“”«»]/g, '"');
    t = t.replace(/\bNOT\s+("[^"]*"|\([^)]*\)|\S+)/g, " ");
    return t.replace(/\b(AND|OR)\b/g, " ").replace(/[()"]/g, " ").replace(/\s+/g, " ").trim();
  }
  // Boolean query for the backup search: AND, OR, NOT, brackets and "exact phrases", checked against
  // each paper's title and abstract. Words written next to each other count as AND.
  function booleanMatcher(text) {
    const src = String(text || "").replace(/[“”«»]/g, '"');
    const toks = [];
    const re = /"([^"]*)"|\(|\)|[^\s()"]+/g;
    let m;
    while ((m = re.exec(src))) {
      if (m[1] !== undefined) { if (m[1].trim()) toks.push({ t: "term", v: m[1].trim().toLowerCase() }); }
      else if (m[0] === "(" || m[0] === ")") toks.push({ t: m[0] });
      else if (m[0] === "AND" || m[0] === "OR" || m[0] === "NOT") toks.push({ t: m[0] });
      else toks.push({ t: "term", v: m[0].toLowerCase() });
    }
    const terms = toks.filter((x) => x.t === "term").length;
    if (terms < 2 && !/"/.test(src) && !toks.some((x) => x.t === "NOT")) return null;
    let i = 0;
    const peek = () => toks[i];
    function orExpr() {
      let left = andExpr();
      while (peek() && peek().t === "OR") { i++; const l = left, r = andExpr(); left = (h) => l(h) || r(h); }
      return left;
    }
    function andExpr() {
      let left = notExpr();
      while (peek() && (peek().t === "AND" || peek().t === "NOT" || peek().t === "term" || peek().t === "(")) {
        if (peek().t === "AND") i++;
        const l = left, r = notExpr(); left = (h) => l(h) && r(h);
      }
      return left;
    }
    function notExpr() {
      if (peek() && peek().t === "NOT") { i++; const e = notExpr(); return (h) => !e(h); }
      return primary();
    }
    function primary() {
      const tk = toks[i++];
      if (!tk) throw new Error("end");
      if (tk.t === "(") { const e = orExpr(); if (!peek() || peek().t !== ")") throw new Error("bracket"); i++; return e; }
      if (tk.t === "term") return (h) => h.includes(tk.v);
      throw new Error("syntax");
    }
    try {
      const fn = orExpr();
      if (i < toks.length) return null;
      return fn;
    } catch { return null; }
  }
  function stripTags(s) { return String(s || "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").replace(/^Abstract\s*/i, "").trim(); }
  function flattenCrossref(w) {
    const dp = ((w.published || w["published-print"] || w["published-online"] || w.issued || {})["date-parts"] || [[]])[0] || [];
    const affs = [];
    for (const a of w.author || []) {
      for (const af of a.affiliation || []) if (af.name) affs.push(af.name);
      if (!a.family && !a.given && a.name) affs.push(a.name);   // organisations listed as authors
    }
    const doi = cleanDoi(w.DOI);
    return {
      id: "cr-" + doi,
      title: (w.title || [])[0] || "(بلا عنوان)",
      authors: [...new Set((w.author || []).filter((a) => a.family || a.given).map((a) => [a.given, a.family].filter(Boolean).join(" ")))],
      year: dp[0] || "",
      date: dp.filter(Boolean).join("-"),
      source: (w["container-title"] || [])[0] || "",
      sourceType: w.type === "journal-article" ? "journal" : w.type === "proceedings-article" ? "conference" : "",
      publisher: w.publisher || "",
      issns: [...new Set((w.ISSN || []).map(normIssn).filter(Boolean))],
      volume: w.volume || "", issue: w.issue || "", pages: w.page || "",
      type: CR_TYPE_BACK[w.type] || w.type || "",
      cites: w["is-referenced-by-count"] || 0,
      doi, oa: false, oaStatus: "", oaUrl: "",
      affiliations: [...new Set(affs)], countries: [], language: w.language || "",
      abstract: stripTags(w.abstract),
    };
  }
  async function crossrefSearch(mode, text, page) {
    if (mode === "doi") {
      const d = await crossref(`works/${encodeURIComponent(cleanDoi(text))}`, {});
      const items = d && d.message ? [flattenCrossref(d.message)] : [];
      return { total: items.length, items, skipped: [] };
    }
    const p = { rows: PER_PAGE, offset: (page - 1) * PER_PAGE,
      select: "DOI,title,author,container-title,ISSN,published-print,published-online,issued,volume,issue,page,type,is-referenced-by-count,publisher,abstract" };
    const f = [];
    const orcid = mode === "author" && (String(text).match(ORCID_RE) || [])[1];
    const authorName = mode === "author" && !orcid ? (state.authorLabel ? state.authorLabel.replace(/\s*\(.*\)$/, "") : text) : "";
    if (orcid) f.push(`orcid:https://orcid.org/${orcid.toUpperCase()}`);
    else if (mode === "author") { p["query.author"] = authorName; p.rows = 1000; p.offset = 0; }
    else {
      p["query.bibliographic"] = plainQuery(text);
      if (booleanMatcher(text)) { p.rows = 400; p.offset = 0; }
    }
    const from = parseInt($("#f-from").value, 10), to = parseInt($("#f-to").value, 10);
    if (from || to) {
      const lo = Math.min(from || 1900, to || 2100), hi = Math.max(from || 1900, to || 2100);
      f.push(`from-pub-date:${lo}`, `until-pub-date:${hi}`);
    }
    if ($("#f-type").value && CR_TYPES[$("#f-type").value]) f.push(`type:${CR_TYPES[$("#f-type").value]}`);
    else f.push("type:journal-article", "type:proceedings-article");   // research papers only by default
    if (f.length) p.filter = f.join(",");
    const sort = $("#f-sort").value;
    if (sort === "cited_by_count:desc") { p.sort = "is-referenced-by-count"; p.order = "desc"; }
    else if (sort === "publication_date:desc") { p.sort = "published"; p.order = "desc"; }
    else if (sort === "publication_date:asc") { p.sort = "published"; p.order = "asc"; }
    let d;
    try { d = await crossref("works", p); }
    catch (err) {
      if (err.code !== 400) throw err;
      // Retry with the simplest request the service always accepts.
      const simple = { rows: p.rows, offset: p.offset };
      for (const k of ["query.author", "query.bibliographic"]) if (p[k]) simple[k] = p[k];
      d = await crossref("works", simple);
    }
    const msg = (d || {}).message || {};
    const JUNK = /^(front matter|back matter|table of contents|index|editorial board|title page|cover|copyright|contents|committee|organizing committee|program committee|reviewers?)\b/i;
    let items = (msg.items || []).map(flattenCrossref)
      .filter((x) => x.title && x.title !== "(بلا عنوان)" && x.title.length > 8 && !JUNK.test(x.title) && !/committee$/i.test(x.title));
    const minC = parseInt($("#f-cites").value, 10);
    if (minC > 0) items = items.filter((x) => x.cites >= minC);
    let total = msg["total-results"] || items.length;
    const must = mode === "keywords" || mode === "all" || mode === "title" ? booleanMatcher(text) : null;
    if (must) {
      items = items.filter((x) => must(`${x.title} ${x.abstract}`.toLowerCase()));
      total = items.length;
    }
    if (authorName) {
      items = items.filter((x) => x.authors.some((a) => sameName(a, authorName)));
      total = items.length;
    }
    const skipped = [];
    if ($("#f-country").value) skipped.push("الدولة");
    if ($("#f-lang").value) skipped.push("اللغة");
    if ($("#f-oa").checked) skipped.push("الوصول المفتوح");
    if ($("#f-src").value) skipped.push("نوع المصدر");
    return { total, items, skipped, exactName: !!authorName || !!must };
  }

  const SELECT = "id,doi,display_name,publication_year,publication_date,type,cited_by_count,authorships,primary_location,open_access,biblio,abstract_inverted_index,language";

  function sanitizeQuery(q) {
    q = q.replace(/[“”«»]/g, '"').replace(/,/g, " ").trim();
    if ((q.match(/"/g) || []).length % 2) q = q.replace(/"/g, "");
    let depth = 0;
    for (const ch of q) { if (ch === "(") depth++; else if (ch === ")") depth--; if (depth < 0) break; }
    if (depth !== 0) q = q.replace(/[()]/g, " ");
    return q.replace(/\s+/g, " ").trim();
  }

  function buildParams(mode, text, authorId, page) {
    const f = [];
    const p = { select: SELECT, per_page: PER_PAGE, page };
    const t = sanitizeQuery(text);
    if (mode === "keywords") f.push(`title_and_abstract.search:${t}`);
    else if (mode === "title") f.push(`title.search:${t.includes(" ") ? '"' + t.replace(/"/g, "") + '"' : t}`);
    else if (mode === "all") p.search = t;
    else if (mode === "doi") f.push(`doi:https://doi.org/${cleanDoi(text)}`);
    else if (mode === "author" && authorId) f.push(`authorships.author.id:${authorId}`);
    else if (mode === "author") {
      const o = (String(text).match(ORCID_RE) || [])[1];
      if (o) f.push(`authorships.author.orcid:https://orcid.org/${o.toUpperCase()}`);
      else {
        const w = normName(text).split(" ");
        f.push(`raw_author_name.search:${w[0]} ${w[w.length - 1]}`);
        p.per_page = 200;
      }
    }

    const from = parseInt($("#f-from").value, 10), to = parseInt($("#f-to").value, 10);
    if (from || to) {
      const lo = Math.min(from || 1900, to || 2100), hi = Math.max(from || 1900, to || 2100);
      f.push(`publication_year:${lo}-${hi}`);
    }
    if ($("#f-type").value) f.push(`type:${$("#f-type").value}`);
    if ($("#f-src").value) f.push(`primary_location.source.type:${$("#f-src").value}`);
    if ($("#f-country").value) f.push(`authorships.institutions.country_code:${$("#f-country").value}`);
    if ($("#f-lang").value) f.push(`language:${$("#f-lang").value}`);
    const minC = parseInt($("#f-cites").value, 10);
    if (minC > 0) f.push(`cited_by_count:>${minC - 1}`);
    if ($("#f-oa").checked) f.push("open_access.is_oa:true");
    if (f.length) p.filter = f.join(",");
    const sort = $("#f-sort").value || (mode === "author" ? "publication_date:desc" : "");
    if (sort) p.sort = sort;
    return p;
  }

  function flatten(w) {
    const auths = w.authorships || [];
    const insts = [], countries = [];
    for (const a of auths) for (const i of a.institutions || []) {
      if (i.display_name) insts.push(i.display_name);
      if (i.country_code) countries.push(i.country_code);
    }
    const src = (w.primary_location || {}).source || {};
    const bib = w.biblio || {};
    const oa = w.open_access || {};
    const issns = [...new Set([...(src.issn || []), src.issn_l].filter(Boolean).map(normIssn).filter(Boolean))];
    return {
      id: shortId(w.id),
      title: w.display_name || "(بلا عنوان)",
      authors: auths.map((a) => (a.author || {}).display_name).filter(Boolean),
      year: w.publication_year || "",
      date: w.publication_date || "",
      source: src.display_name || "",
      sourceType: src.type || "",
      publisher: src.host_organization_name || "",
      issns,
      volume: bib.volume || "",
      issue: bib.issue || "",
      pages: [bib.first_page, bib.last_page].filter(Boolean).join("-"),
      type: w.type || "",
      cites: w.cited_by_count || 0,
      doi: cleanDoi(w.doi),
      oa: !!oa.is_oa,
      oaStatus: oa.oa_status || "",
      oaUrl: oa.oa_url || "",
      affiliations: [...new Set(insts)],
      countries: [...new Set(countries)],
      language: w.language || "",
      abstract: abstractOf(w.abstract_inverted_index),
    };
  }

  // ------------------------------------------------------------------ Elsevier (Scopus)
  const getKey = () => store.get("key", "");

  // Elsevier APIs support CORS for the website registered with each key, so the browser calls them directly.
  const ELS = "https://api.elsevier.com";
  async function elsevier(path, params) {
    const key = getKey();
    if (!key) throw new UserError("nokey", "nokey");
    const qs = new URLSearchParams({ ...params, apiKey: key, httpAccept: "application/json" }).toString();
    let r;
    try {
      r = await fetch(`${ELS}/${path}?${qs}`);
    } catch {
      // The browser hides blocked responses. If this key has worked before, treat it as "not found".
      if (store.get("elsOk", "") === key) return null;
      throw new UserError(`رفض المتصفح الاتصال بـ Elsevier. عند إنشاء المفتاح يجب أن تكتب في خانة الموقع (Website URL) عنوان هذا الموقع: ${location.origin} . أنشئ مفتاحاً جديداً بهذا العنوان والصقه هنا.`, "cors");
    }
    if (r.ok) store.set("elsOk", key);
    if (r.status === 404) return null;
    let body = null;
    try { body = await r.json(); } catch { /* empty */ }
    if (r.ok) return body;
    const detail = (((body || {})["service-error"] || {}).status || {}).statusText || (body || {}).error || "";
    if (r.status === 401 && /malformed|missing/.test(detail)) throw new UserError("المفتاح غير صحيح الصيغة. انسخه كاملاً من موقع Elsevier.", 401);
    if (r.status === 401) throw new UserError("رفضت Elsevier المفتاح. تأكد أنك نسخته كاملاً، وأنه ظاهر في صفحة مفاتيحك.", 401);
    if (r.status === 429) throw new UserError("انتهت الحصة الأسبوعية لمفتاح سكوبس، أو أُرسلت طلبات كثيرة بسرعة. انتظر دقيقة وحاول.", 429);
    if (r.status === 403) throw new UserError("رفضت Elsevier هذا الطلب لهذا المفتاح. " + detail, 403);
    throw new UserError(`ردّت Elsevier بخطأ (${r.status}). ${detail}`.trim(), r.status);
  }

  function yearList(lst) {
    if (!lst) return [];
    if (!Array.isArray(lst)) lst = [lst];
    return lst.filter((x) => x && typeof x === "object").map((x) => [String(x["@year"] || ""), x["$"] || ""]).sort((a, b) => b[0].localeCompare(a[0]));
  }

  function parseSerial(e) {
    const subjects = {};
    for (const s of e["subject-area"] || []) if (s && typeof s === "object") subjects[String(s["@code"])] = s["$"];
    const cs = e.citeScoreYearInfoList || {};
    let years = cs.citeScoreYearInfo || [];
    if (!Array.isArray(years)) years = [years];
    const complete = years.filter((y) => y["@status"] === "Complete");
    let target = complete.find((y) => String(y["@year"]) === String(cs.citeScoreCurrentMetricYear));
    if (!target) target = complete.sort((a, b) => String(b["@year"]).localeCompare(String(a["@year"])))[0];
    const ranks = [];
    if (target) for (const block of target.citeScoreInformationList || []) for (const ci of block.citeScoreInfo || []) {
      for (const rk of ci.citeScoreSubjectRank || []) {
        const code = String(rk.subjectCode || "");
        ranks.push({ code, subject: subjects[code] || code, rank: rk.rank || "", percentile: rk.percentile || "", q: quartile(rk.percentile) });
      }
    }
    ranks.sort((a, b) => parseFloat(b.percentile || 0) - parseFloat(a.percentile || 0));
    const trend = complete.map((y) => {
      const info = (((y.citeScoreInformationList || [])[0] || {}).citeScoreInfo || [])[0] || {};
      return [String(y["@year"]), parseFloat(info.citeScore)];
    }).filter((x) => !isNaN(x[1])).sort((a, b) => a[0].localeCompare(b[0]));
    return {
      inScopus: true,
      title: e["dc:title"] || "",
      publisher: e["dc:publisher"] || "",
      issn: normIssn(e["prism:issn"]),
      eissn: normIssn(e["prism:eIssn"]),
      sourceId: e["source-id"] || "",
      coverage: [e.coverageStartYear, e.coverageEndYear].filter(Boolean).join(" – "),
      citescore: cs.citeScoreCurrentMetric || "",
      citescoreYear: cs.citeScoreCurrentMetricYear || "",
      tracker: cs.citeScoreTracker || "",
      sjr: yearList((e.SJRList || {}).SJR)[0] || null,
      snip: yearList((e.SNIPList || {}).SNIP)[0] || null,
      ranks,
      best: ranks[0] || null,
      trend,
    };
  }

  async function serialLookup({ issn, title }) {
    for (const view of ["CITESCORE", "STANDARD"]) {
      let body;
      try {
        body = issn
          ? await elsevier(`content/serial/title/issn/${issn}`, { view })
          : await elsevier("content/serial/title", { title, view, count: 10 });
      } catch (err) {
        if (view === "CITESCORE" && (err.code === 400 || err.code === 403)) continue;
        throw err;
      }
      if (!body) return [];
      const entries = ((body["serial-metadata-response"] || {}).entry || []).filter((x) => !x.error);
      return entries.map(parseSerial);
    }
    return [];
  }

  // SCImago (SJR) data bundled with the site, used when there is no working Scopus key.
  let SJR = null, sjrLoading = null;
  function loadScimago() {
    if (SJR) return Promise.resolve(SJR);
    if (!sjrLoading) sjrLoading = fetch("scimago-2025.json").then((r) => r.json()).then((d) => (SJR = d)).catch(() => { sjrLoading = null; return null; });
    return sjrLoading;
  }
  function parseCats(str) {
    return String(str || "").split(";").map((c) => c.trim()).filter(Boolean).map((c) => {
      const m = c.match(/^(.*)\s\((Q[1-4])\)$/);
      return m ? { subject: m[1], q: m[2] } : { subject: c, q: "" };
    });
  }
  function sjrInfo(issns) {
    if (!SJR) return null;
    for (const i of issns) {
      const k = String(i).replace(/-/g, "").toUpperCase();
      if (k in SJR.i) {
        const j = SJR.j[SJR.i[k]];
        const cats = parseCats(j[3]);
        const best = cats.filter((c) => c.q).sort((a, b) => a.q.localeCompare(b.q))[0] || (j[2] ? { subject: "", q: j[2] } : null);
        return { src: "sjr", inScopus: true, title: j[0], sjr: j[1], best, cats, sid: j[4], year: SJR.year };
      }
    }
    return { src: "sjr", inScopus: false, year: SJR.year };
  }
  const scopusMode = () => !!getKey() && !state.journalBlocked;

  // journal cache: ISSN -> {t, d}
  function cacheGet(issn) {
    const c = store.get("journals", {})[issn];
    return c && Date.now() - c.t < JOURNAL_TTL ? c.d : undefined;
  }
  function cacheSet(issns, d) {
    const all = store.get("journals", {});
    const slim = d && d.inScopus ? { inScopus: true, title: d.title, best: d.best, citescore: d.citescore, sourceId: d.sourceId } : { inScopus: false };
    for (const i of issns) all[i] = { t: Date.now(), d: slim };
    const keys = Object.keys(all);
    if (keys.length > 3000) keys.sort((a, b) => all[a].t - all[b].t).slice(0, 500).forEach((k) => delete all[k]);
    store.set("journals", all);
  }

  // ------------------------------------------------------------------ state
  const state = {
    mode: "keywords",
    authorId: "", authorLabel: "",
    page: 1, total: 0, items: [], params: null, run: 0,
    journals: {},            // ISSN key "a|b" -> data | null(pending)
    journalQueue: [],
    journalBusy: false,
    journalBlocked: "",
  };
  let saved = store.get("saved", []);

  // ------------------------------------------------------------------ tabs
  function showTab(name) {
    if (!$(`#panel-${name}`)) name = "search";
    $$(".tab").forEach((t) => t.setAttribute("aria-selected", String(t.dataset.tab === name)));
    $$(".panel").forEach((p) => (p.hidden = p.id !== `panel-${name}`));
    const active = $(`.tab[data-tab="${name}"]`);
    if (active && active.scrollIntoView) active.scrollIntoView({ block: "nearest", inline: "nearest" });
    if (name === "saved") renderSaved();
    if (name === "key") renderKeyState();
    if (location.hash !== "#" + name) history.replaceState(null, "", "#" + name);
  }
  $$(".tab").forEach((t) => t.addEventListener("click", () => showTab(t.dataset.tab)));
  window.addEventListener("hashchange", () => showTab(location.hash.slice(1)));

  // ------------------------------------------------------------------ search modes
  const HINTS = {
    keywords: 'يبحث في العنوان والملخص. استخدم <code>AND</code> و <code>OR</code> و <code>NOT</code> بأحرف كبيرة، و<code>"..."</code> للعبارة المطابقة، والأقواس للتجميع.',
    title: "اكتب العنوان كاملاً أو جزءاً منه.",
    author: "اكتب اسم المؤلف بالإنجليزية كما يظهر في بحوثه ثم اضغط «ابحث»، أو اختره من القائمة إن ظهرت. رقم ORCID هو الأدق.",
    doi: 'مثال: <code>10.1038/nature14539</code>',
    all: "يبحث في العنوان والملخص والنص الكامل حيث يتوفر. نتائجه أكثر وأقل دقة.",
  };
  const PLACEHOLDERS = {
    keywords: '(steganography OR "information hiding") AND "deep learning"',
    title: "Deep learning for medical image segmentation",
    author: "Ahmed Ali Alsamman",
    doi: "10.1038/nature14539",
    all: '"water pollution" AND Iraq',
  };
  function setMode(m) {
    state.mode = m;
    $$(".mode").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.mode === m)));
    $("#mode-hint").innerHTML = HINTS[m];
    $("#q").placeholder = PLACEHOLDERS[m];
    $("#q").dir = "auto";
    $("#author-suggest").hidden = true;
    $("#uni-row").hidden = m !== "author";
    if (m !== "author") clearAuthor();
    $("#q").focus();
  }
  $$(".mode").forEach((b) => b.addEventListener("click", () => setMode(b.dataset.mode)));

  // author autocomplete
  let acTimer = null, acRun = 0;
  $("#q").addEventListener("input", () => {
    if (state.mode !== "author") return;
    clearTimeout(acTimer);
    const q = $("#q").value.trim();
    if (q.length < 3 || backupActive() || ORCID_RE.test(q)) { $("#author-suggest").hidden = true; return; }
    acTimer = setTimeout(() => authorSuggest(q), 600);
  });
  async function authorSuggest(q) {
    const run = ++acRun;
    try {
      const data = await openalex("authors", { search: q, per_page: 8, select: "id,display_name,works_count,cited_by_count,last_known_institutions" });
      if (run !== acRun) return;
      const list = $("#author-suggest");
      const res = (data.results || []).map((a) => {
        const inst = (a.last_known_institutions || [])[0] || {};
        return { ...a, hint: [inst.display_name, inst.country_code].filter(Boolean).join(", ") };
      });
      list.innerHTML = res.length ? res.map((a, i) => `
        <li><button type="button" data-i="${i}">
          <span class="ltr">${esc(a.display_name)}</span>
          <small>${esc(a.hint || "بلا انتماء")} | ${num(a.works_count)} عمل | ${num(a.cited_by_count)} اقتباس</small>
        </button></li>`).join("") : `<li><button type="button" disabled>لا يوجد مؤلف بهذا الاسم</button></li>`;
      list.hidden = false;
      $$("button[data-i]", list).forEach((b) => b.addEventListener("click", () => {
        const a = res[+b.dataset.i];
        chooseAuthor(shortId(a.id), `${a.display_name}${a.hint ? " (" + a.hint + ")" : ""}`);
      }));
    } catch (err) {
      if (err.code === 429) store.set("backup", today());
      $("#author-suggest").hidden = true;
    }
  }
  function chooseAuthor(id, label) {
    state.authorId = id; state.authorLabel = label;
    $("#author-suggest").hidden = true;
    const c = $("#author-chosen");
    c.hidden = false;
    c.innerHTML = `المؤلف المختار: <strong class="ltr">${esc(label)}</strong> <button type="button" id="author-x">إلغاء</button>`;
    $("#author-x").addEventListener("click", clearAuthor);
    runSearch();
  }
  function clearAuthor() {
    state.authorId = ""; state.authorLabel = "";
    $("#author-chosen").hidden = true;
  }
  document.addEventListener("click", (e) => { if (!e.target.closest(".searchbar")) $("#author-suggest").hidden = true; });

  // ------------------------------------------------------------------ search
  $("#search-form").addEventListener("submit", (e) => { e.preventDefault(); runSearch(); });
  $("#more").addEventListener("click", () => loadPage(state.page + 1));
  ["#f-oa", "#f-type", "#f-src", "#f-country", "#f-lang", "#f-sort"].forEach((s) =>
    $(s).addEventListener("change", () => { if (state.items.length) runSearch(); }));
  $("#f-scopus").addEventListener("change", () => renderResults());

  function notice(html, kind = "") {
    $("#notices").insertAdjacentHTML("beforeend", `<p class="notice ${kind}">${html}</p>`);
  }

  async function runSearch() {
    const text = $("#q").value.trim();
    $("#notices").innerHTML = "";
    if (state.mode === "author" && !state.authorId && text.length >= 3) {
      // search by the typed name directly
    } else if (state.mode === "author" && !state.authorId) {
      if (text.length >= 3) { authorSuggest(text); notice("اختر المؤلف الصحيح من القائمة تحت خانة البحث."); }
      else notice("اكتب اسم المؤلف (ثلاثة أحرف على الأقل) ثم اختره من القائمة.");
      return;
    }
    if (state.mode !== "author" && !text) { notice("اكتب ما تبحث عنه أولاً."); $("#q").focus(); return; }
    state.items = []; state.total = 0; state.page = 1; state.noMore = false;
    state.text = text;
    $("#results").innerHTML = "";
    await loadPage(1);
  }

  async function loadPage(page) {
    const run = ++state.run;
    const btn = $("#go"), more = $("#more");
    btn.disabled = true; more.disabled = true;
    $("#empty-start").hidden = true;
    $("#status").innerHTML = `<span class="spinner"></span> جارٍ البحث...`;
    try {
      let items, total, skipped = [];
      if (!backupActive()) {
        try {
          const params = buildParams(state.mode, state.text, state.authorId, page);
          const data = await openalex("works", params);
          items = (data.results || []).map(flatten);
          total = (data.meta || {}).count || 0;
          // a typed name (not picked from the list, not an ORCID): keep only papers where one author really has that name
          if (state.mode === "author" && !state.authorId && !ORCID_RE.test(state.text)) {
            const apiTotal = total;
            items = items.filter((x) => x.authors.some((a) => sameName(a, state.text)));
            total = (page === 1 ? 0 : state.items.length) + items.length;
            state.noMore = page * (params.per_page || PER_PAGE) >= apiTotal;
          }
        } catch (err) {
          if (err.code !== 429) throw err;
          store.set("backup", today());
        }
      }
      if (!items) {
        if (page === 1) state.usedBackup = true;
        let exactName;
        ({ items, total, skipped, exactName } = await crossrefSearch(state.mode, state.text, page));
        if (exactName) {
          state.noMore = true;
          if (page === 1 && !items.length) notice(state.mode === "author"
            ? "لم نجد بحوثاً بهذا الاسم بالضبط الآن. اكتب الاسم كما يظهر في بحوثك، أو الصق رقم ORCID فهو الأدق."
            : "لم نجد نتائج تحتوي كل الكلمات والعبارات المطلوبة في عناوينها أو ملخصاتها. جرّب كلمات أقل، أو أزل علامات التنصيص.");
        }
        if (page === 1 && skipped.length) notice(`فلتر ${skipped.join(" و")} غير متاح مؤقتاً في هذا البحث، فظهرت النتائج من دونه. بقية الفلاتر مطبّقة.`);
      }
      if (run !== state.run) return;
      const uniOk = state.mode === "author" ? uniMatcher($("#f-uni").value) : null;
      if (uniOk) {
        const before = items.length;
        items = items.filter(uniOk);
        if (page === 1 && before && !items.length) notice("لم نجد بحوثاً لهذا المؤلف مسجّلة بهذه الجامعة. تأكد من كتابة اسم الجامعة بالإنجليزية، أو اترك الخانة فارغة.");
        if (state.noMore) total = items.length;
      }
      state.total = total;
      state.page = page;
      state.items = page === 1 ? items : state.items.concat(items);
      renderResults();
      queueJournals(items);
    } catch (err) {
      if (run !== state.run) return;
      $("#status").textContent = "";
      notice(esc(err.message), "error");
      if (page > 1) { state.noMore = true; $("#more").hidden = true; notice("تعذّر تحميل نتائج إضافية. ضيّق البحث بالفلاتر أو رتّب النتائج حسب الأكثر اقتباساً."); }
    } finally {
      btn.disabled = false; more.disabled = false;
    }
  }

  function journalKey(item) { return item.issns.join("|"); }
  function journalFor(item) {
    if (!item.issns.length) return { status: "none" };
    const k = journalKey(item);
    if (k in state.journals) return state.journals[k] ? { status: "done", d: state.journals[k] } : { status: "wait" };
    for (const i of item.issns) { const c = cacheGet(i); if (c) { state.journals[k] = c; return { status: "done", d: c }; } }
    if (scopusMode()) return { status: "wait" };
    if (!SJR) return { status: "wait" };
    return { status: "done", d: sjrInfo(item.issns) };
  }

  function queueJournals(items) {
    if (!getKey() || state.journalBlocked) {
      if (items.length && !$("#notices .nokey")) {
        notice('الأرباع المعروضة حسب تصنيف SCImago (SJR 2025). لربع CiteScore الرسمي من سكوبس، <a href="#key">أضف مفتاح سكوبس المجاني</a>.', "nokey");
      }
      loadScimago().then(() => renderResults());
      return;
    }
    for (const it of items) {
      const k = journalKey(it);
      if (!it.issns.length || k in state.journals) continue;
      const cached = it.issns.map(cacheGet).find((x) => x);
      if (cached) { state.journals[k] = cached; continue; }
      state.journals[k] = null;
      state.journalQueue.push(it.issns);
    }
    renderResults();
    pumpJournals();
  }

  async function pumpJournals() {
    if (state.journalBusy) return;
    state.journalBusy = true;
    try {
      while (state.journalQueue.length) {
        const issns = state.journalQueue.shift();
        const k = issns.join("|");
        let found = null;
        try {
          for (const issn of issns) {
            const list = await serialLookup({ issn });
            await sleep(350); // Elsevier allows about 3 requests per second
            if (list && list.length) { found = list[0]; break; }
          }
          const d = found ? { inScopus: true, title: found.title, best: found.best, citescore: found.citescore, sourceId: found.sourceId } : { inScopus: false };
          state.journals[k] = d;
          cacheSet(issns, found);
        } catch (err) {
          if (err.code === 401 || err.code === 429 || err.code === "nokey" || err.code === "cors") {
            state.journalBlocked = err.message;
            state.journalQueue = [];
            for (const key of Object.keys(state.journals)) if (state.journals[key] === null) delete state.journals[key];
            notice(esc(err.message) + (err.code === 401 ? ' <a href="#key">راجع المفتاح</a>.' : ""), "error");
          } else {
            state.journals[k] = { inScopus: null };
          }
        }
        updateTiles();
      }
    } finally {
      state.journalBusy = false;
      renderResults();
    }
  }

  // ------------------------------------------------------------------ rendering
  function tileHtml(item) {
    const j = journalFor(item);
    if (j.status === "none") return `<div class="tile out" title="لا يوجد ISSN">بلا<br>ISSN</div>`;
    if (j.status === "nokey" || j.status === "blocked") return `<div class="tile out" title="أضف مفتاح سكوبس">—</div>`;
    if (j.status === "wait") return `<div class="tile wait" title="جارٍ فحص المجلة"><span class="spinner"></span></div>`;
    const d = j.d;
    if (d.src === "sjr") {
      if (!d.inScopus) return `<div class="tile out" title="غير موجودة في تصنيف SCImago ${d.year}">غير<br>مصنفة</div>`;
      if (d.best && d.best.q) return `<div class="tile ${d.best.q.toLowerCase()}" title="SJR ${d.year}${d.best.subject ? " — " + esc(d.best.subject) : ""}">${d.best.q}<small>SJR</small></div>`;
      return `<div class="tile in" title="مصنفة في SCImago">SJR</div>`;
    }
    if (d.inScopus === null) return `<div class="tile out" title="تعذّر الفحص">؟</div>`;
    if (!d.inScopus) return `<div class="tile out" title="المجلة غير موجودة في سكوبس">ليست في<br>سكوبس</div>`;
    if (d.best && d.best.q) return `<div class="tile ${d.best.q.toLowerCase()}" title="${esc(d.best.subject)} — المئين ${esc(d.best.percentile)}">${d.best.q}<small>سكوبس</small></div>`;
    return `<div class="tile in" title="في سكوبس">سكوبس</div>`;
  }

  function hitHtml(item, i, where) {
    const isSaved = saved.some((s) => s.id === item.id);
    const authors = item.authors.length > 6 ? item.authors.slice(0, 6).join("، ") + ` و${item.authors.length - 6} آخرون` : item.authors.join("، ");
    const link = item.doi ? `https://doi.org/${item.doi}` : `https://scholar.google.com/scholar?q=${encodeURIComponent(item.title)}`;
    const j = journalFor(item);
    const inSc = j.status === "done" && j.d.inScopus;
    const pages = item.volume ? `المجلد ${esc(item.volume)}${item.issue ? "، العدد " + esc(item.issue) : ""}${item.pages ? "، ص " + esc(item.pages) : ""}` : "";
    return `
      <article class="hit" data-id="${esc(item.id)}" data-where="${where}">
        <div class="tile-slot">${tileHtml(item)}</div>
        <div>
          <h3 dir="auto"><a href="${esc(link)}" target="_blank" rel="noopener">${esc(item.title)}</a></h3>
          <p class="by" dir="auto">${esc(authors) || "مؤلف غير معروف"}</p>
          <p class="src"><em dir="auto">${esc(item.source || "مصدر غير معروف")}</em>${item.year ? ` (${esc(item.year)})` : ""}${pages ? " " + pages : ""}</p>
          <div class="meta">
            <span class="pill">${num(item.cites)} اقتباس</span>
            ${item.oa ? `<span class="pill oa">وصول مفتوح</span>` : ""}
            ${inSc ? (j.d.src === "sjr" ? `<span class="pill sc">SJR ${j.d.year}: ${esc(j.d.sjr ?? "—")}</span>` : `<span class="pill sc">مجلة في سكوبس${j.d.citescore ? " | CiteScore " + esc(j.d.citescore) : ""}</span>`) : ""}
            ${item.type && item.type !== "article" && TYPE_AR[item.type] ? `<span class="pill">${esc(TYPE_AR[item.type])}</span>` : ""}
          </div>
          <div class="actions">
            ${item.abstract ? `<button class="btn-quiet" data-act="abs" aria-expanded="false">الملخص</button>` : ""}
            <button class="btn-quiet" data-act="cite">نسخ المرجع (APA)</button>
            ${where === "saved" ? `<span class="btn-quiet is-saved" aria-label="محفوظة">محفوظة</span><button class="btn-quiet btn-del" data-act="del">حذف</button>` : `<button class="btn-quiet" data-act="save" aria-pressed="${isSaved}">${isSaved ? "محفوظة" : "احفظ"}</button>`}
            ${item.oaUrl ? `<a class="btn-quiet" href="${esc(item.oaUrl)}" target="_blank" rel="noopener">النص الكامل</a>` : ""}
          </div>
        </div>
      </article>`;
  }
  const TYPE_AR = { review: "مراجعة", "book-chapter": "فصل كتاب", book: "كتاب", dissertation: "أطروحة", preprint: "مسودة", editorial: "افتتاحية", letter: "رسالة", dataset: "بيانات", "proceedings-article": "بحث مؤتمر", other: "أخرى", paratext: "ملحق", "conference-abstract": "ملخص مؤتمر", erratum: "تصحيح", retraction: "سحب", "peer-review": "تحكيم", standard: "معيار", report: "تقرير" };

  function visibleItems() {
    if (!$("#f-scopus").checked) return state.items;
    return state.items.filter((it) => { const j = journalFor(it); return j.status === "done" && j.d.inScopus; });
  }

  function renderResults() {
    const items = visibleItems();
    const shown = state.items.length;
    if (!shown && !state.total) {
      $("#results").innerHTML = state.text !== undefined ? `<div class="empty"><p><strong>لا توجد نتائج.</strong></p><p>جرّب كلمات أعم، أو أزل بعض الفلاتر، أو استخدم «بحث شامل».</p></div>` : "";
      $("#status").textContent = "";
      $("#summary").hidden = true; $("#more").hidden = true;
      return;
    }
    let s = `<strong>${num(state.total)}</strong> نتيجة، معروض منها ${num(shown)}`;
    if ($("#f-scopus").checked) s += `، منها ${num(items.length)} في مجلات سكوبس`;
    const pending = Object.values(state.journals).filter((v) => v === null).length;
    if (pending) s += ` <span class="hint">(جارٍ فحص ${num(pending)} مجلة في سكوبس)</span>`;
    $("#status").innerHTML = s;
    $("#results").innerHTML = items.map((it, i) => hitHtml(it, i, "results")).join("") ||
      `<div class="empty"><p>لا توجد بين النتائج المعروضة أوراق في مجلات سكوبس بعد. انتظر انتهاء الفحص أو اعرض نتائج أكثر.</p></div>`;
    $("#more").hidden = state.noMore || shown >= state.total || shown >= 10000;
    renderSummary();
  }

  function updateTiles() {
    if ($("#f-scopus").checked) { renderResults(); return; }
    for (const el of $$("#results .hit")) {
      const it = state.items.find((x) => x.id === el.dataset.id);
      if (it) {
        const slot = $(".tile-slot", el);
        const html = tileHtml(it);
        if (slot.innerHTML.trim() !== html.trim()) {
          slot.innerHTML = html;
          const j = journalFor(it);
          const meta = $(".meta", el);
          if (j.status === "done" && j.d.inScopus && !$(".pill.sc", meta)) {
            meta.insertAdjacentHTML("beforeend", `<span class="pill sc">مجلة في سكوبس${j.d.citescore ? " | CiteScore " + esc(j.d.citescore) : ""}</span>`);
          }
        }
      }
    }
    renderSummary();
    const pending = Object.values(state.journals).filter((v) => v === null).length;
    const st = $("#status .hint");
    if (st) st.textContent = pending ? `(جارٍ فحص ${num(pending)} مجلة في سكوبس)` : "";
  }

  function renderSummary() {
    const items = state.items;
    if (!items.length) { $("#summary").hidden = true; return; }
    $("#summary").hidden = false;
    const years = items.map((x) => +x.year).filter(Boolean);
    const bars = $("#year-bars"), axis = $("#year-axis");
    if (years.length) {
      const lo = Math.min(...years), hi = Math.max(...years);
      const start = Math.max(lo, hi - 24);
      const counts = {};
      years.forEach((y) => { const k = Math.max(y, start); counts[k] = (counts[k] || 0) + 1; });
      const max = Math.max(...Object.values(counts));
      let html = "";
      for (let y = start; y <= hi; y++) html += `<span style="height:${((counts[y] || 0) / max) * 100}%" title="${y}${y === start && lo < start ? " وقبلها" : ""}: ${counts[y] || 0}"></span>`;
      bars.innerHTML = html;
      axis.innerHTML = `<span>${start}</span><span>${hi}</span>`;
    }
    const qc = { Q1: 0, Q2: 0, Q3: 0, Q4: 0, in: 0, out: 0 };
    let checked = 0;
    for (const it of items) {
      const j = journalFor(it);
      if (j.status !== "done" || j.d.inScopus === null) continue;
      checked++;
      if (!j.d.inScopus) qc.out++;
      else if (j.d.best && j.d.best.q) qc[j.d.best.q]++;
      else qc.in++;
    }
    const box = $("#q-dist");
    if (!checked) {
      box.innerHTML = `<p class="hint" style="margin:0">${getKey() ? "يظهر هنا بعد فحص المجلات." : '<a href="#key">أضف مفتاح سكوبس</a> لترى أرباع المجلات.'}</p>`;
      return;
    }
    const row = (label, n, color) => `<div class="qrow"><b style="background:${color}">${label}</b><span class="track"><i style="width:${(n / checked) * 100}%;background:${color}"></i></span><span>${n}</span></div>`;
    box.innerHTML = row("Q1", qc.Q1, "var(--q1)") + row("Q2", qc.Q2, "var(--q2)") + row("Q3", qc.Q3, "var(--q3)") + row("Q4", qc.Q4, "var(--q4)") +
      (qc.in ? row("✓", qc.in, "var(--lapis)") : "") + row("✗", qc.out, "#aab2c3") +
      `<p class="hint" style="margin:6px 0 0">${scopusMode() ? "حسب CiteScore من سكوبس. ✓ في سكوبس دون ربع معروف، ✗ ليست في سكوبس" : "حسب SCImago (SJR 2025). ✓ مصنفة دون ربع، ✗ غير مصنفة"}</p>`;
  }

  // per-result actions (delegated)
  document.addEventListener("click", (e) => {
    const b = e.target.closest("[data-act]");
    if (!b) return;
    const art = b.closest(".hit");
    const pool = art.dataset.where === "saved" ? saved : state.items;
    const item = pool.find((x) => x.id === art.dataset.id);
    if (!item) return;
    const act = b.dataset.act;
    if (act === "abs") {
      let box = $(".abstract", art);
      if (box) { box.remove(); b.setAttribute("aria-expanded", "false"); return; }
      art.querySelector(".actions").insertAdjacentHTML("afterend", `<p class="abstract" dir="${isLatin(item.abstract) ? "ltr" : "auto"}">${esc(item.abstract)}</p>`);
      b.setAttribute("aria-expanded", "true");
    } else if (act === "cite") {
      copy(apa(item)).then(() => toast("نُسخ المرجع بصيغة APA"));
    } else if (act === "del") {
      const idx = saved.findIndex((s) => s.id === item.id);
      if (idx >= 0) { saved.splice(idx, 1); store.set("saved", saved); updateSavedCount(); renderSaved(); toast("حُذفت الورقة من المحفوظات"); }
    } else if (act === "save") {
      const idx = saved.findIndex((s) => s.id === item.id);
      if (idx >= 0) { saved.splice(idx, 1); toast("أُزيلت من المحفوظات"); }
      else { const { abstract, ...rest } = item; saved.unshift({ ...rest, abstract: abstract.slice(0, 4000) }); toast("حُفظت الورقة"); }
      store.set("saved", saved);
      updateSavedCount();
      if (art.dataset.where === "saved") renderSaved();
      else { b.setAttribute("aria-pressed", String(idx < 0)); b.textContent = idx < 0 ? "محفوظة" : "احفظ"; }
    }
  });

  async function copy(text) {
    try { await navigator.clipboard.writeText(text); }
    catch {
      const t = document.createElement("textarea"); t.value = text; document.body.appendChild(t); t.select();
      try { document.execCommand("copy"); } finally { t.remove(); }
    }
  }

  function apaName(n) {
    const parts = String(n).trim().split(/\s+/);
    if (parts.length < 2) return n;
    const last = parts.pop();
    return `${last}, ${parts.map((p) => p[0] + ".").join(" ")}`;
  }
  function apa(it) {
    const names = it.authors.map(apaName);
    let au = "";
    if (names.length === 1) au = names[0];
    else if (names.length <= 20) au = names.slice(0, -1).join(", ") + ", & " + names[names.length - 1];
    else au = names.slice(0, 19).join(", ") + ", ... " + names[names.length - 1];
    let s = `${au} (${it.year || "n.d."}). ${it.title}.`;
    if (it.source) s += ` ${it.source}`;
    if (it.volume) s += `, ${it.volume}`;
    if (it.issue) s += `(${it.issue})`;
    if (it.pages) s += `, ${it.pages}`;
    if (it.source) s += ".";
    if (it.doi) s += ` https://doi.org/${it.doi}`;
    return s.replace(/\s+/g, " ").trim();
  }

  // ------------------------------------------------------------------ saved
  document.addEventListener("click", (e) => {
    if (!e.target.closest("#saved-clear")) return;
    if (!saved.length || !confirm(`حذف كل الأوراق المحفوظة (${saved.length})؟ لا يمكن التراجع.`)) return;
    saved.length = 0; store.set("saved", saved); updateSavedCount(); renderSaved(); toast("حُذفت كل المحفوظات");
  });
  function updateSavedCount() {
    const c = $("#saved-count");
    c.hidden = !saved.length; c.textContent = saved.length;
  }
  function renderSaved() {
    const box = $("#saved-list");
    const clr = $("#saved-clear"); if (clr) clr.hidden = !saved.length;
    box.innerHTML = saved.length ? saved.map((it, i) => hitHtml(it, i, "saved")).join("")
      : `<div class="empty"><p><strong>لا توجد أوراق محفوظة بعد.</strong></p><p>اضغط «احفظ» تحت أي ورقة في نتائج البحث لتجمعها هنا.</p></div>`;
  }

  // ------------------------------------------------------------------ export
  function rowsFor(items) {
    return items.map((it) => {
      const j = journalFor(it);
      const d = j.status === "done" ? j.d : null;
      return {
        "Title": it.title, "Authors": it.authors.join("; "), "Year": it.year, "Source": it.source,
        "Publisher": it.publisher, "ISSN": it.issns.join("; "), "Volume": it.volume, "Issue": it.issue,
        "Pages": it.pages, "Type": it.type, "Citations": it.cites, "DOI": it.doi,
        "Open access": it.oa ? "Yes" : "No", "Full text link": it.oaUrl,
        "Journal in Scopus": d ? (d.inScopus ? "Yes" : d.inScopus === false ? (d.src === "sjr" ? "Not ranked in SCImago" : "No") : "") : "",
        "Best quartile": d && d.best ? d.best.q : "", "Best subject": d && d.best ? d.best.subject : "",
        "CiteScore": d ? d.citescore || "" : "",
        "SJR": d && d.src === "sjr" ? d.sjr ?? "" : "",
        "Quartile source": d ? (d.src === "sjr" ? `SCImago SJR ${d.year}` : "Scopus CiteScore") : "",
        "Affiliations": it.affiliations.join("; "), "Countries": it.countries.join("; "),
        "Abstract": it.abstract,
      };
    });
  }
  function download(name, data, type) {
    const blob = data instanceof Blob ? data : new Blob([data], { type });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob); a.download = name;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  }
  function csv(rows) {
    if (!rows.length) return "";
    const head = Object.keys(rows[0]);
    const cell = (v) => { v = String(v ?? ""); return /[",\n\r]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v; };
    return "﻿" + [head.map(cell).join(","), ...rows.map((r) => head.map((h) => cell(r[h])).join(","))].join("\r\n");
  }
  function ris(items) {
    return items.map((it) => {
      const ty = { book: "BOOK", "book-chapter": "CHAP", dissertation: "THES" }[it.type] || "JOUR";
      const L = [`TY  - ${ty}`, `TI  - ${it.title}`, ...it.authors.map((a) => `AU  - ${a}`)];
      const [sp, ep] = it.pages.split("-");
      [["PY", it.year], ["T2", it.source], ["VL", it.volume], ["IS", it.issue], ["SP", sp], ["EP", ep],
       ["DO", it.doi], ["SN", it.issns[0]], ["PB", it.publisher], ["AB", it.abstract], ["UR", it.doi ? "https://doi.org/" + it.doi : ""]]
        .forEach(([t, v]) => { if (v) L.push(`${t}  - ${v}`); });
      L.push("ER  - ");
      return L.join("\r\n");
    }).join("\r\n\r\n") + "\r\n";
  }
  function bib(items) {
    const used = new Set();
    const e = (s) => String(s ?? "").replace(/[{}]/g, "").replace(/&/g, "\\&");
    return items.map((it) => {
      const kind = { book: "book", "book-chapter": "incollection", dissertation: "phdthesis" }[it.type] || "article";
      const last = ((it.authors[0] || "anon").trim().split(/\s+/).pop() || "anon").replace(/[^A-Za-z]/g, "") || "ref";
      const word = ((it.title.match(/[A-Za-z]{4,}/) || ["paper"])[0]).toLowerCase();
      let key = `${last}${it.year}${word}`, n = 1;
      while (used.has(key)) key = `${last}${it.year}${word}${++n}`;
      used.add(key);
      const f = { title: it.title, author: it.authors.join(" and "), [kind === "article" ? "journal" : "booktitle"]: it.source,
        year: it.year, volume: it.volume, number: it.issue, pages: it.pages.replace("-", "--"), doi: it.doi, publisher: it.publisher };
      return `@${kind}{${key},\n` + Object.entries(f).filter(([, v]) => v).map(([k, v]) => `  ${k} = {${e(v)}}`).join(",\n") + "\n}";
    }).join("\n\n");
  }
  function loadSheetJs() {
    if (window.XLSX) return Promise.resolve(window.XLSX);
    return new Promise((res, rej) => {
      const s = document.createElement("script");
      s.src = "https://cdn.jsdelivr.net/npm/xlsx@0.18.5/dist/xlsx.full.min.js";
      s.onload = () => res(window.XLSX); s.onerror = () => rej(new Error("xlsx"));
      document.head.appendChild(s);
    });
  }
  $$("[data-export]").forEach((box) => box.addEventListener("click", async (e) => {
    const b = e.target.closest("[data-fmt]");
    if (!b) return;
    const items = box.dataset.export === "saved" ? saved : visibleItems();
    if (!items.length) { toast("لا توجد أوراق لتنزيلها"); return; }
    const stamp = new Date().toISOString().slice(0, 10);
    const base = `bahith_${box.dataset.export === "saved" ? "saved" : "results"}_${stamp}`;
    const fmt = b.dataset.fmt;
    if (fmt === "csv") download(base + ".csv", csv(rowsFor(items)), "text/csv;charset=utf-8");
    else if (fmt === "ris") download(base + ".ris", ris(items), "application/x-research-info-systems");
    else if (fmt === "bib") download(base + ".bib", bib(items), "text/plain;charset=utf-8");
    else if (fmt === "xlsx") {
      try {
        const X = await loadSheetJs();
        const ws = X.utils.json_to_sheet(rowsFor(items));
        const wb = X.utils.book_new(); X.utils.book_append_sheet(wb, ws, "results");
        X.writeFile(wb, base + ".xlsx");
      } catch { toast("تعذّر تحميل أداة Excel. نزّل CSV بدلاً منه، فهو يُفتح في Excel."); }
    }
  }));

  // ------------------------------------------------------------------ journal check
  $("#journal-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const out = $("#journal-out");
    const rawIssn = $("#j-issn").value.trim(), title = $("#j-title").value.trim();
    const issn = normIssn(rawIssn);
    if (rawIssn && !issn) { out.innerHTML = `<p class="notice error">صيغة ISSN غير صحيحة. مثال صحيح: 0957-4174</p>`; return; }
    if (!issn && !title) { out.innerHTML = `<p class="notice">اكتب ISSN المجلة أو اسمها.</p>`; return; }
    const btn = $("#j-go"); btn.disabled = true;
    out.innerHTML = `<p class="status"><span class="spinner"></span> جارٍ الفحص...</p>`;
    let html = "";
    let scList = null;
    if (getKey()) {
      try {
        scList = await serialLookup(issn ? { issn } : { title });
        if (!scList.length) {
          html += `<div class="journal-card"><div class="journal-head"><div class="tile out">ليست في<br>سكوبس</div><div><h3>لم نجد هذه المجلة في سكوبس</h3><p>${issn ? "تأكد من رقم ISSN، وجرّب الرقم الإلكتروني (e-ISSN) أيضاً." : "جرّب كتابة الاسم الكامل بالإنجليزية، أو ابحث بالـ ISSN فهو أدق."}</p></div></div></div>`;
        } else {
          html += scList.slice(0, 5).map(journalCard).join("");
          if (issn) cacheSet([issn], scList[0]);
        }
      } catch (err) {
        html += `<p class="notice error">${esc(err.message)}</p>`;
      }
    } else {
      html += `<p class="notice">تظهر هنا بيانات SCImago المفتوحة. لـ CiteScore وربع سكوبس الرسمي، <a href="#key">أضف مفتاح سكوبس المجاني</a>.</p>`;
    }
    // SCImago (SJR) card: always shown; the only quartile source when there is no key
    const sj = await loadScimago();
    if (sj) {
      let matches = [];
      if (issn) { const x = sjrInfo([issn]); if (x && x.inScopus) matches = [x]; }
      else if (scList && scList.length) { const x = sjrInfo([scList[0].issn, scList[0].eissn].filter(Boolean)); if (x && x.inScopus) matches = [x]; }
      else {
        const t = title.toLowerCase();
        const hits = [];
        for (let n = 0; n < sj.j.length && hits.length < 5; n++) if (sj.j[n][0].toLowerCase().includes(t)) hits.push(n);
        const exact = hits.find((n) => sj.j[n][0].toLowerCase() === t);
        const order = exact !== undefined ? [exact, ...hits.filter((n) => n !== exact)] : hits;
        const byIdx = {};
        for (const [k, v] of Object.entries(sj.i)) if (order.includes(v) && !(v in byIdx)) byIdx[v] = k;
        matches = order.map((n) => sjrInfo([byIdx[n]])).filter((x) => x && x.inScopus);
      }
      if (matches.length) html += matches.slice(0, 3).map(sjrCard).join("");
      else if (!getKey()) html += `<div class="journal-card"><div class="journal-head"><div class="tile out">غير<br>مصنفة</div><div><h3>لم نجد هذه المجلة في تصنيف SCImago ${sj.year}</h3><p>${issn ? "تأكد من رقم ISSN، وجرّب الرقم الإلكتروني (e-ISSN) أيضاً. وقد تكون المجلة غير مفهرسة في سكوبس." : "جرّب كتابة الاسم الكامل بالإنجليزية، أو ابحث بالـ ISSN فهو أدق."}</p></div></div></div>`;
    }
    try {
      const firstIssn = issn || (scList && scList[0] && (scList[0].issn || scList[0].eissn));
      let src = null;
      if (firstIssn) src = await openalex(`sources/issn:${firstIssn}`, {}).catch(() => null);
      else {
        const r = await openalex("sources", { search: title, per_page: 1 });
        src = (r.results || [])[0] || null;
      }
      if (src) html += openCard(src);
    } catch { /* optional block */ }
    out.innerHTML = html || `<p class="notice">لا توجد معلومات عن هذه المجلة.</p>`;
    btn.disabled = false;
  });

  function trendSvg(trend) {
    if (trend.length < 2) return "";
    const W = 600, H = 80, P = 6;
    const vals = trend.map((t) => t[1]);
    const max = Math.max(...vals), min = Math.min(...vals, 0);
    const x = (i) => P + (i * (W - 2 * P)) / (trend.length - 1);
    const y = (v) => H - P - ((v - min) / (max - min || 1)) * (H - 2 * P);
    const pts = trend.map((t, i) => `${x(i).toFixed(1)},${y(t[1]).toFixed(1)}`).join(" ");
    return `<div class="trend"><h4 style="margin:0 0 6px;font-weight:600;font-size:var(--step-0)">تطور CiteScore</h4>
      <svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img" aria-label="CiteScore من ${trend[0][0]} إلى ${trend[trend.length - 1][0]}">
        <polyline points="${pts}" fill="none" stroke="#1d3a8f" stroke-width="2.5" vector-effect="non-scaling-stroke"/>
      </svg>
      <div class="bars-axis"><span>${trend[0][0]}: ${trend[0][1]}</span><span>${trend[trend.length - 1][0]}: ${trend[trend.length - 1][1]}</span></div></div>`;
  }

  function journalCard(s) {
    const q = s.best && s.best.q;
    const tile = q ? `<div class="tile ${q.toLowerCase()}">${q}<small>سكوبس</small></div>` : `<div class="tile in">سكوبس</div>`;
    const rows = s.ranks.map((r) => `<tr><td dir="auto">${esc(r.subject)}</td><td><span class="qbadge" style="background:var(--${r.q.toLowerCase()})">${r.q}</span></td><td>${esc(r.percentile)}</td><td>${esc(r.rank)}</td></tr>`).join("");
    return `
      <article class="journal-card">
        <div class="journal-head">${tile}
          <div>
            <h3 dir="auto">${esc(s.title)}</h3>
            <p>مفهرسة في سكوبس${s.publisher ? " | الناشر: " + esc(s.publisher) : ""}${s.coverage ? " | التغطية: " + esc(s.coverage) : ""}</p>
            <p>${s.issn ? "ISSN " + esc(s.issn) : ""}${s.eissn ? " | e-ISSN " + esc(s.eissn) : ""}</p>
          </div>
        </div>
        <div class="metrics">
          <div class="metric"><span>CiteScore ${esc(s.citescoreYear)}</span><b>${esc(s.citescore || "—")}</b></div>
          <div class="metric"><span>CiteScore Tracker</span><b>${esc(s.tracker || "—")}</b></div>
          <div class="metric"><span>SJR ${s.sjr ? esc(s.sjr[0]) : ""}</span><b>${s.sjr ? esc(s.sjr[1]) : "—"}</b></div>
          <div class="metric"><span>SNIP ${s.snip ? esc(s.snip[0]) : ""}</span><b>${s.snip ? esc(s.snip[1]) : "—"}</b></div>
        </div>
        ${rows ? `<table class="ranks"><thead><tr><th>التخصص</th><th>الربع</th><th>المئين</th><th>الترتيب</th></tr></thead><tbody>${rows}</tbody></table>`
               : `<p class="hint" style="padding:0 20px 14px">لم تُرجع Elsevier ترتيب التخصصات لهذه المجلة، لذلك لا يظهر الربع.</p>`}
        ${trendSvg(s.trend)}
        <details class="glossary">
          <summary>ما معنى هذه الأرقام؟</summary>
          <dl>
            <dt>CiteScore</dt><dd>متوسط الاقتباسات التي حصلت عليها بحوث المجلة خلال أربع سنوات. كلما ارتفع كانت المجلة أكثر تأثيراً.</dd>
            <dt>CiteScore Tracker</dt><dd>تقدير CiteScore للسنة الحالية، يتحدّث شهرياً قبل صدور الرقم الرسمي.</dd>
            <dt>SJR</dt><dd>مقياس لتأثير المجلة يعطي وزناً أكبر للاقتباسات القادمة من مجلات قوية.</dd>
            <dt>SNIP</dt><dd>تأثير المجلة بعد مراعاة عادات الاقتباس في تخصصها، فيصلح للمقارنة بين التخصصات.</dd>
            <dt>المئين</dt><dd>موقع المجلة بين مجلات تخصصها. المئين 97 يعني أنها أفضل من 97% منها.</dd>
            <dt>الربع</dt><dd>يُحسب من المئين: Q1 من 75 فما فوق، Q2 من 50 إلى أقل من 75، Q3 من 25 إلى أقل من 50، Q4 أقل من 25.</dd>
            <dt>الترتيب</dt><dd>تسلسل المجلة في تخصصها؛ الترتيب 10 يعني أنها العاشرة.</dd>
          </dl>
        </details>
        <div class="journal-foot">
          ${s.sourceId ? `<a href="https://www.scopus.com/sourceid/${esc(s.sourceId)}" target="_blank" rel="noopener">صفحة المجلة في سكوبس</a>` : ""}
          <span>تنبيه: قد تُوقف سكوبس تغطية بعض المجلات (Discontinued). راجع قائمة Scopus Discontinued Titles قبل الإرسال.</span>
        </div>
      </article>`;
  }

  function sjrCard(x) {
    const q = x.best && x.best.q;
    const tile = q ? `<div class="tile ${q.toLowerCase()}">${q}<small>SJR</small></div>` : `<div class="tile in">SJR</div>`;
    const rows = x.cats.map((c) => `<tr><td dir="auto">${esc(c.subject)}</td><td>${c.q ? `<span class="qbadge" style="background:var(--${c.q.toLowerCase()})">${c.q}</span>` : "—"}</td></tr>`).join("");
    return `
      <article class="journal-card">
        <div class="journal-head">${tile}
          <div>
            <h3 dir="auto">${esc(x.title)}</h3>
            <p>تصنيف SCImago لسنة ${x.year} (مبني على بيانات سكوبس)</p>
          </div>
        </div>
        <div class="metrics">
          <div class="metric"><span>SJR ${x.year}</span><b>${esc(x.sjr ?? "—")}</b></div>
          <div class="metric"><span>أفضل ربع (SJR)</span><b>${esc(q || "—")}</b></div>
        </div>
        ${rows ? `<table class="ranks"><thead><tr><th>التخصص</th><th>الربع حسب SJR</th></tr></thead><tbody>${rows}</tbody></table>` : ""}
        <details class="glossary">
          <summary>ما معنى هذه الأرقام؟</summary>
          <dl>
            <dt>SJR</dt><dd>مقياس لتأثير المجلة تحسبه SCImago من بيانات سكوبس، ويعطي وزناً أكبر للاقتباسات القادمة من مجلات قوية.</dd>
            <dt>الربع حسب SJR</dt><dd>ترتيب المجلة بين مجلات كل تخصص حسب قيمة SJR: Q1 أفضل 25%، ثم Q2، ثم Q3، ثم Q4.</dd>
          </dl>
        </details>
        <div class="journal-foot">
          ${x.sid ? `<a href="https://www.scimagojr.com/journalsearch.php?q=${esc(x.sid)}&tip=sid" target="_blank" rel="noopener">صفحة المجلة في SCImago</a>` : ""}
          <span>المصدر: SCImago Journal &amp; Country Rank. ربع SJR قد يختلف عن ربع CiteScore في سكوبس.</span>
        </div>
      </article>`;
  }

  function openCard(src) {
    const st = src.summary_stats || {};
    return `
      <article class="journal-card">
        <div class="journal-head" style="grid-template-columns:1fr">
          <div><h3 dir="auto" style="font-size:var(--step-1)">${esc(src.display_name)}</h3>
          <p>معلومات مفتوحة${src.host_organization_name ? " | " + esc(src.host_organization_name) : ""}</p></div>
        </div>
        <div class="metrics">
          <div class="metric"><span>عدد الأعمال</span><b>${num(src.works_count)}</b></div>
          <div class="metric"><span>h-index</span><b>${esc(st.h_index ?? "—")}</b></div>
          <div class="metric"><span>متوسط الاقتباس لسنتين</span><b>${st["2yr_mean_citedness"] != null ? (+st["2yr_mean_citedness"]).toFixed(2) : "—"}</b></div>
          <div class="metric"><span>رسوم النشر (APC)</span><b>${src.apc_usd ? "$" + num(src.apc_usd) : "—"}</b></div>
        </div>
        <details class="glossary">
          <summary>ما معنى هذه الأرقام؟</summary>
          <dl>
            <dt>h-index</dt><dd>إذا كان h-index المجلة 50 فيعني أن فيها 50 بحثاً، اقتُبس كل منها 50 مرة على الأقل.</dd>
            <dt>متوسط الاقتباس لسنتين</dt><dd>معدل الاقتباسات التي حصلت عليها بحوث المجلة المنشورة في السنتين الأخيرتين.</dd>
            <dt>رسوم النشر (APC)</dt><dd>المبلغ الذي تطلبه المجلة من الباحث لنشر البحث بوصول مفتوح، إن وُجد.</dd>
          </dl>
        </details>
        <div class="journal-foot"><span>وصول مفتوح: ${src.is_oa ? "نعم" : "لا"}</span><span>في دليل DOAJ: ${src.is_in_doaj ? "نعم" : "لا"}</span></div>
      </article>`;
  }

  // ------------------------------------------------------------------ key
  function renderKeyState(msg, kind) {
    const k = getKey();
    const el = $("#key-state");
    $("#key").value = k;
    el.className = "key-state " + (kind || (k ? "ok" : ""));
    el.textContent = msg || (k ? "المفتاح محفوظ على هذا الجهاز." : "لم يُحفظ مفتاح بعد.");
  }
  $("#key-show").addEventListener("click", () => {
    const i = $("#key"); i.type = i.type === "password" ? "text" : "password";
    $("#key-show").textContent = i.type === "password" ? "إظهار" : "إخفاء";
  });
  $("#key-clear").addEventListener("click", () => {
    store.del("key"); $("#key").value = ""; state.journalBlocked = "";
    renderKeyState("حُذف المفتاح من هذا الجهاز.");
  });
  $("#key-save").addEventListener("click", async () => {
    const k = $("#key").value.trim().replace(/\s+/g, "");
    if (!/^[A-Za-z0-9]{20,64}$/.test(k)) { renderKeyState("هذا لا يشبه مفتاح Elsevier. انسخ السطر الطويل كاملاً من صفحة مفاتيحك.", "bad"); return; }
    store.set("key", k);
    state.journalBlocked = "";
    renderKeyState("جارٍ التحقق من المفتاح...", "");
    try {
      const r = await serialLookup({ issn: "0957-4174" });
      if (r && r.length) {
        renderKeyState("المفتاح يعمل. ستظهر الآن أرباع المجلات بجانب نتائج البحث.", "ok");
        if (state.items.length) queueJournals(state.items);
      } else renderKeyState("حُفظ المفتاح، لكن لم نتمكن من التحقق منه الآن.", "");
    } catch (err) {
      renderKeyState(err.message, "bad");
    }
  });

  // ------------------------------------------------------------------ developer
  function renderDeveloper() {
    const D = window.DEVELOPER || {};
    const initials = (D.nameAr || D.name || "ب").trim()[0];
    const photo = D.photo ? `<img class="avatar" src="${esc(D.photo)}" alt="${esc(D.name)}" onerror="this.outerHTML='<span class=&quot;avatar&quot;>${esc(initials)}</span>'">` : `<span class="avatar">${esc(initials)}</span>`;
    $("#credit").innerHTML = `
      <p class="credit-note">مصادر البيانات: قواعد البيانات العلمية المفتوحة (Crossref وغيرها)، و Elsevier Scopus، و SCImago Journal &amp; Country Rank. للاستخدام الأكاديمي غير التجاري.</p>`;
    if (D.logo) {
      $(".brand").insertAdjacentHTML("afterbegin", `<img class="brand-logo" src="${esc(D.logo)}" alt="${esc(D.logoAlt || "")}" title="${esc(D.logoAlt || "")}" onerror="this.remove()">`);
    }
    const links = (D.links || []).filter((l) => l.url);
    $("#about").innerHTML = `
      <h2 class="about-heading">من نحن</h2>
      <p class="lede">«باحث» أداة مجانية لمساعدة الباحثين على إيجاد الأوراق العلمية ومعرفة فهرسة المجلات في سكوبس وأرباعها.</p>
      ${D.logo ? `<div class="about-org"><img src="${esc(D.logo)}" alt="" onerror="this.parentNode.remove()">${D.logoAlt ? `<span>${esc(D.logoAlt)}</span>` : ""}</div>` : ""}
      <div class="about">
        ${D.photo ? `<img class="about-photo" src="${esc(D.photo)}" alt="${esc(D.name)}" onerror="this.outerHTML='<span class=&quot;about-photo avatar&quot;>${esc(initials)}</span>'">` : `<span class="about-photo avatar">${esc(initials)}</span>`}
        <div>
          <p class="about-role">تطوير</p>
          <h2>${esc(D.nameAr || D.name || "")}</h2>
          ${D.nameAr && D.name ? `<p class="ltr about-latin">Developed by ${esc(D.name)}</p>` : ""}
          ${D.title ? `<p class="about-title">${esc(D.title)}</p>` : ""}
          ${D.bio ? `<p class="about-bio">${esc(D.bio)}</p>` : ""}
          ${links.length ? `<div class="about-links">${links.map((l) => `<a class="btn-quiet" href="${esc(l.url)}" target="_blank" rel="noopener">${esc(l.label)}</a>`).join("")}</div>` : ""}
          ${D.email ? `<p class="about-mail"><a href="mailto:${esc(D.email)}">${esc(D.email)}</a></p>` : ""}
        </div>
      </div>
      <div class="about-motto"><p class="motto-main">صُنع بأيدٍ عراقية</p><p>أداة مجانية لكل الباحثين.</p><p class="motto-dua">نسأل الله أن يتقبّل منّا هذا القليل خدمةً للباحثين.</p></div>
      ${D.created ? `<p class="about-date">تاريخ الإصدار: ${esc(D.created)} (النسخة الأولى)</p>` : ""}`;
  }

  // ------------------------------------------------------------------ init
  if (/^https?:/.test(location.origin)) $("#site-origin").textContent = location.origin;
  setMode("keywords");
  $("#q").blur();
  updateSavedCount();
  renderDeveloper();
  showTab(location.hash.slice(1) || "search");

  // exposed for tests
  window.__bahith = { parseSerial, flatten, buildParams, sanitizeQuery, apa, bib, ris, csv, rowsFor, state };
})();
