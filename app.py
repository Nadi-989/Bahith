# -*- coding: utf-8 -*-
"""
باحث — أداة بحث عن الأوراق العلمية للباحثين العراقيين
=========================================================
- بحث في OpenAlex (قاعدة مفتوحة ومجانية، أكثر من 250 مليون عمل علمي)
- التحقق من فهرسة كل ورقة في سكوبس بمفتاح Elsevier الشخصي لكل مستخدم
- بحث مباشر في سكوبس بصيغة استعلامات سكوبس نفسها
- فحص المجلة: هل هي في سكوبس؟ CiteScore والربع (Q1–Q4) و SJR و SNIP
- تحليلات سريعة وتصدير إلى CSV و Excel و BibTeX و RIS

التشغيل محلياً:   pip install -r requirements.txt   ثم   streamlit run app.py
"""

import io
import re
import time
from collections import Counter

import pandas as pd
import requests

OPENALEX = "https://api.openalex.org"
SCOPUS_SEARCH = "https://api.elsevier.com/content/search/scopus"
SCOPUS_SERIAL = "https://api.elsevier.com/content/serial/title"
TIMEOUT = 30
UA = {"User-Agent": "Bahith-Scholar-App/1.0"}

OA_TYPES = {
    "مقالة بحثية": "article", "مراجعة (Review)": "review", "فصل كتاب": "book-chapter",
    "كتاب": "book", "أطروحة": "dissertation", "مسودة (Preprint)": "preprint",
    "افتتاحية": "editorial", "رسالة (Letter)": "letter", "تقرير": "report",
    "مجموعة بيانات": "dataset",
}
OA_SOURCE_TYPES = {
    "مجلة": "journal", "مؤتمر": "conference", "سلسلة كتب": "book series",
    "مستودع": "repository", "كتاب": "ebook platform",
}
OA_SORTS = {
    "الأكثر صلة": None, "الأكثر اقتباساً": "cited_by_count:desc",
    "الأحدث": "publication_date:desc", "الأقدم": "publication_date:asc",
}
SCOPUS_SUBJECTS = {
    "AGRI": "الزراعة والعلوم البيولوجية", "ARTS": "الفنون والإنسانيات",
    "BIOC": "الكيمياء الحيوية والوراثة", "BUSI": "الأعمال والإدارة والمحاسبة",
    "CENG": "الهندسة الكيميائية", "CHEM": "الكيمياء", "COMP": "علوم الحاسوب",
    "DECI": "علوم القرار", "DENT": "طب الأسنان", "EART": "علوم الأرض والكواكب",
    "ECON": "الاقتصاد والمالية", "ENER": "الطاقة", "ENGI": "الهندسة",
    "ENVI": "العلوم البيئية", "HEAL": "المهن الصحية", "IMMU": "المناعة والأحياء المجهرية",
    "MATE": "علوم المواد", "MATH": "الرياضيات", "MEDI": "الطب",
    "MULT": "متعدد التخصصات", "NEUR": "علوم الأعصاب", "NURS": "التمريض",
    "PHAR": "الصيدلة وعلم السموم", "PHYS": "الفيزياء والفلك", "PSYC": "علم النفس",
    "SOCI": "العلوم الاجتماعية", "VETE": "الطب البيطري",
}
SCOPUS_DOCTYPES = {
    "ar": "مقالة", "re": "مراجعة", "cp": "بحث مؤتمر", "ch": "فصل كتاب", "bk": "كتاب",
    "ed": "افتتاحية", "le": "رسالة", "no": "ملاحظة", "sh": "مسح قصير", "er": "تصحيح",
    "dp": "ورقة بيانات",
}
SCOPUS_FIELDS = {
    "العنوان والملخص والكلمات المفتاحية": "TITLE-ABS-KEY",
    "العنوان فقط": "TITLE", "الملخص فقط": "ABS", "الكلمات المفتاحية": "KEY",
    "اسم المؤلف": "AUTHOR-NAME", "معرّف المؤلف (Author ID)": "AU-ID",
    "ORCID": "ORCID", "الانتماء (الجامعة)": "AFFIL", "اسم المصدر (المجلة)": "SRCTITLE",
    "ISSN": "ISSN", "DOI": "DOI", "صيغة سكوبس الكاملة (متقدم)": "",
}


class ApiError(RuntimeError):
    """خطأ مفهوم للمستخدم من إحدى الواجهات البرمجية."""


# ---------------------------------------------------------------------------
# أدوات عامة
# ---------------------------------------------------------------------------

def clean_doi(doi):
    """يُرجع DOI بصيغة 10.xxx/yyy بأحرف صغيرة، أو سلسلة فارغة."""
    if not doi:
        return ""
    doi = str(doi).strip()
    doi = re.sub(r"^(https?://(dx\.)?doi\.org/|doi:)", "", doi, flags=re.I)
    return doi.lower()


def short_id(openalex_id):
    """https://openalex.org/W123 -> W123"""
    return (openalex_id or "").rstrip("/").rsplit("/", 1)[-1]


def abstract_from_index(inv):
    """يعيد بناء الملخص من الفهرس المقلوب الذي ترجعه OpenAlex."""
    if not inv:
        return ""
    pos = []
    for word, idxs in inv.items():
        for i in idxs:
            pos.append((i, word))
    return " ".join(w for _, w in sorted(pos))


def quartile_from_percentile(p):
    """يحوّل المئين (percentile) في CiteScore إلى ربع Q1–Q4."""
    try:
        p = float(p)
    except (TypeError, ValueError):
        return ""
    if p >= 75:
        return "Q1"
    if p >= 50:
        return "Q2"
    if p >= 25:
        return "Q3"
    return "Q4"


def _get(url, params=None, headers=None, retries=3):
    """طلب GET مع إعادة المحاولة عند تجاوز المعدل أو أعطال الخادم المؤقتة."""
    h = dict(UA)
    h.update(headers or {})
    last = None
    for attempt in range(retries):
        try:
            r = requests.get(url, params=params, headers=h, timeout=TIMEOUT)
        except requests.RequestException as err:
            last = err
            time.sleep(1.5 * (attempt + 1))
            continue
        if r.status_code in (429, 500, 502, 503, 504) and attempt < retries - 1:
            wait = r.headers.get("Retry-After")
            time.sleep(float(wait) if wait and wait.isdigit() else 2.0 * (attempt + 1))
            continue
        return r
    raise ApiError(f"تعذّر الاتصال بالخادم: {last}")


# ---------------------------------------------------------------------------
# OpenAlex
# ---------------------------------------------------------------------------

OA_SELECT = ",".join([
    "id", "doi", "display_name", "publication_year", "publication_date", "type",
    "cited_by_count", "authorships", "primary_location", "open_access", "biblio",
    "abstract_inverted_index", "language", "primary_topic",
])


def _oa_error(r):
    if r.status_code in (401, 403):
        return ApiError("رفضت OpenAlex الطلب. تأكد من مفتاح OpenAlex (مجاني من "
                        "openalex.org/settings/api).")
    if r.status_code == 429:
        return ApiError("انتهى رصيدك اليومي في OpenAlex (1 دولار مجاناً يومياً لكل مفتاح). "
                        "حاول غداً أو قلّل عدد النتائج.")
    try:
        msg = r.json().get("message") or r.json().get("error") or r.text[:300]
    except ValueError:
        msg = r.text[:300]
    return ApiError(f"خطأ من OpenAlex ({r.status_code}): {msg}")


def _oa_safe(text):
    """قيم فلاتر OpenAlex تُفصل بالفواصل، فنزيلها من نص البحث."""
    return re.sub(r"[,]", " ", text).strip()


def build_openalex_filters(mode, text, year_from=None, year_to=None, types=(),
                           source_types=(), oa_only=False, language="", country="",
                           min_cites=0, author_id="", orcid=""):
    """يبني (search, filter) لطلب /works في OpenAlex."""
    f, search = [], None
    text = (text or "").strip()
    if mode == "title":
        phrase = _oa_safe(text).replace('"', "")
        f.append(f'title.search:"{phrase}"' if " " in phrase else f"title.search:{phrase}")
    elif mode == "keywords":
        f.append(f"title_and_abstract.search:{_oa_safe(text)}")
    elif mode == "fulltext":
        search = text
    elif mode == "doi":
        f.append(f"doi:https://doi.org/{clean_doi(text)}")
    if author_id:
        f.append(f"authorships.author.id:{short_id(author_id)}")
    if orcid:
        f.append(f"authorships.author.orcid:https://orcid.org/{orcid}")
    if year_from and year_to:
        lo, hi = sorted((int(year_from), int(year_to)))
        f.append(f"publication_year:{lo}-{hi}")
    if types:
        f.append("type:" + "|".join(types))
    if source_types:
        f.append("primary_location.source.type:" + "|".join(source_types))
    if oa_only:
        f.append("open_access.is_oa:true")
    if language:
        f.append(f"language:{language}")
    if country:
        codes = [c.strip().upper() for c in re.split(r"[;,\s]+", country) if c.strip()]
        if codes:
            f.append("authorships.institutions.country_code:" + "|".join(codes))
    if min_cites:
        f.append(f"cited_by_count:>{int(min_cites) - 1}")
    return search, ",".join(f)


def openalex_works(api_key, search, filt, sort=None, max_results=200, progress=None):
    """يجلب الأعمال من OpenAlex مع التنقل بالمؤشر (cursor). يُرجع (العدد الكلي، القائمة)."""
    params = {"select": OA_SELECT, "per_page": min(100, max_results), "cursor": "*"}
    if api_key:
        params["api_key"] = api_key
    if search:
        params["search"] = search
    if filt:
        params["filter"] = filt
    if sort:
        params["sort"] = sort
    out, total = [], 0
    while True:
        r = _get(f"{OPENALEX}/works", params=params)
        if r.status_code != 200:
            raise _oa_error(r)
        data = r.json()
        total = data.get("meta", {}).get("count", 0) or 0
        out.extend(data.get("results", []))
        if progress:
            progress(min(len(out), max_results), min(total, max_results))
        nxt = data.get("meta", {}).get("next_cursor")
        if not nxt or len(out) >= max_results or not data.get("results"):
            break
        if not api_key:   # التنقل لما بعد الصفحة الأولى يتطلب مفتاحاً
            break
        params["cursor"] = nxt
    return total, out[:max_results]


def openalex_authors(api_key, name):
    """يبحث عن ملفات المؤلفين بالاسم."""
    params = {"search": name, "per_page": 15}
    if api_key:
        params["api_key"] = api_key
    r = _get(f"{OPENALEX}/authors", params=params)
    if r.status_code != 200:
        raise _oa_error(r)
    res = []
    for a in r.json().get("results", []):
        insts = a.get("last_known_institutions") or []
        inst = ", ".join(x for x in ((insts[0].get("display_name") if insts else ""),
                                     (insts[0].get("country_code") if insts else "")) if x)
        res.append({
            "id": short_id(a.get("id")),
            "label": f"{a.get('display_name', '')} | {inst or 'بلا انتماء'} | "
                     f"{a.get('works_count', 0)} عمل | {a.get('cited_by_count', 0)} اقتباس",
            "orcid": (a.get("orcid") or "").rsplit("/", 1)[-1],
        })
    return res


def openalex_source(api_key, issn="", title=""):
    """معلومات المجلة من OpenAlex (مفتوحة، دون حاجة لمفتاح سكوبس)."""
    params = {"api_key": api_key} if api_key else {}
    if issn:
        r = _get(f"{OPENALEX}/sources/issn:{issn}", params=params)
        if r.status_code == 404:
            return None
        if r.status_code != 200:
            raise _oa_error(r)
        return r.json()
    params.update({"search": title, "per_page": 1})
    r = _get(f"{OPENALEX}/sources", params=params)
    if r.status_code != 200:
        raise _oa_error(r)
    res = r.json().get("results", [])
    return res[0] if res else None


def flatten_openalex(w):
    """يحوّل سجل OpenAlex إلى صف مسطح."""
    auths = w.get("authorships") or []
    names = [(a.get("author") or {}).get("display_name", "") for a in auths]
    insts, countries = [], []
    for a in auths:
        for i in a.get("institutions") or []:
            if i.get("display_name"):
                insts.append(i["display_name"])
            if i.get("country_code"):
                countries.append(i["country_code"])
    loc = w.get("primary_location") or {}
    src = loc.get("source") or {}
    bib = w.get("biblio") or {}
    oa = w.get("open_access") or {}
    pages = "-".join(x for x in (bib.get("first_page"), bib.get("last_page")) if x)
    topic = w.get("primary_topic") or {}
    issns = src.get("issn") or []
    return {
        "العنوان": w.get("display_name") or "",
        "المؤلفون": "; ".join(n for n in names if n),
        "السنة": w.get("publication_year"),
        "المصدر": src.get("display_name") or "",
        "نوع المصدر": src.get("type") or "",
        "الناشر": src.get("host_organization_name") or "",
        "ISSN": "; ".join(issns),
        "المجلد": bib.get("volume") or "",
        "العدد": bib.get("issue") or "",
        "الصفحات": pages,
        "النوع": w.get("type") or "",
        "الاقتباسات": w.get("cited_by_count") or 0,
        "DOI": clean_doi(w.get("doi")),
        "وصول مفتوح": "نعم" if oa.get("is_oa") else "لا",
        "نوع الوصول": oa.get("oa_status") or "",
        "رابط النص المفتوح": oa.get("oa_url") or "",
        "الانتماءات": "; ".join(dict.fromkeys(insts)),
        "الدول": "; ".join(dict.fromkeys(countries)),
        "المجال": ((topic.get("field") or {}).get("display_name")) or "",
        "اللغة": w.get("language") or "",
        "الملخص": abstract_from_index(w.get("abstract_inverted_index")),
        "OpenAlex": w.get("id") or "",
    }


# ---------------------------------------------------------------------------
# Scopus (Elsevier)
# ---------------------------------------------------------------------------

def _scopus_headers(key, insttoken=""):
    h = {"X-ELS-APIKey": key, "Accept": "application/json"}
    if insttoken:
        h["X-ELS-Insttoken"] = insttoken
    return h


def _scopus_error(r):
    code = r.status_code
    try:
        detail = r.json().get("service-error", {}).get("status", {}).get("statusText", "")
    except ValueError:
        detail = ""
    if code == 401:
        return ApiError("مفتاح سكوبس غير صالح أو لم يُفعَّل بعد. انسخه من "
                        "dev.elsevier.com/apikey/manage. " + detail)
    if code == 403:
        return ApiError("رفضت Elsevier هذا الطلب لأن هذه الميزة للمشتركين فقط. المفتاح "
                        "المجاني دون اشتراك مؤسسي يتيح بحثاً أساسياً فقط. " + detail)
    if code == 429:
        return ApiError("تجاوزت الحصة الأسبوعية أو عدد الطلبات بالثانية لمفتاح سكوبس. "
                        "انتظر قليلاً أو أنشئ مفتاحاً آخر. " + detail)
    return ApiError(f"خطأ من سكوبس ({code}): {detail or r.text[:300]}")


def scopus_search(key, query, max_results=200, insttoken="", progress=None):
    """بحث سكوبس بالعرض STANDARD مع التنقل بـ start. يُرجع (العدد الكلي، القائمة)."""
    out, total, start = [], 0, 0
    while True:
        params = {"query": query, "count": 25, "start": start, "view": "STANDARD"}
        r = _get(SCOPUS_SEARCH, params=params, headers=_scopus_headers(key, insttoken))
        if r.status_code != 200:
            if out:     # نحتفظ بما جُلب ونتوقف
                break
            raise _scopus_error(r)
        res = r.json().get("search-results", {})
        total = int(res.get("opensearch:totalResults", 0) or 0)
        entries = res.get("entry", []) if total else []
        entries = [e for e in entries if "error" not in e]
        out.extend(entries)
        if progress:
            progress(min(len(out), max_results), min(total, max_results))
        start += 25
        if not entries or len(out) >= min(total, max_results) or start >= 5000:
            break
    return total, out[:max_results]


def scopus_check_dois(key, dois, insttoken="", progress=None):
    """يتحقق دفعةً واحدة لكل 25 DOI من وجودها في سكوبس.
    يُرجع {doi: {"eid":..., "cites":...}} للموجود فقط."""
    dois = [d for d in dict.fromkeys(clean_doi(d) for d in dois) if d]
    found = {}
    for i in range(0, len(dois), 25):
        batch = dois[i:i + 25]
        q = " OR ".join('DOI("{}")'.format(d.replace('"', "")) for d in batch)
        params = {"query": q, "count": 25, "field": "prism:doi,eid,citedby-count"}
        r = _get(SCOPUS_SEARCH, params=params, headers=_scopus_headers(key, insttoken))
        if r.status_code != 200:
            raise _scopus_error(r)
        for e in r.json().get("search-results", {}).get("entry", []):
            d = clean_doi(e.get("prism:doi"))
            if d:
                found[d] = {"eid": e.get("eid", ""), "cites": e.get("citedby-count", "")}
        if progress:
            progress(min(i + 25, len(dois)), len(dois))
    return found


def scopus_link(eid):
    return f"https://www.scopus.com/record/display.uri?eid={eid}&origin=resultslist" if eid else ""


def flatten_scopus(e):
    """يحوّل سجل سكوبس إلى صف مسطح بنفس أعمدة OpenAlex قدر الإمكان."""
    affs = e.get("affiliation") or []
    if isinstance(affs, dict):
        affs = [affs]
    oa = e.get("openaccessFlag")
    return {
        "العنوان": e.get("dc:title", ""),
        "المؤلفون": e.get("dc:creator", ""),
        "السنة": (e.get("prism:coverDate") or "")[:4],
        "المصدر": e.get("prism:publicationName", ""),
        "نوع المصدر": e.get("prism:aggregationType", ""),
        "ISSN": "; ".join(x for x in (e.get("prism:issn"), e.get("prism:eIssn")) if x),
        "المجلد": e.get("prism:volume", ""),
        "العدد": e.get("prism:issueIdentifier", ""),
        "الصفحات": e.get("prism:pageRange") or e.get("article-number") or "",
        "النوع": e.get("subtypeDescription", ""),
        "الاقتباسات": int(e.get("citedby-count") or 0),
        "DOI": clean_doi(e.get("prism:doi")),
        "وصول مفتوح": "نعم" if oa in (True, "true") else "لا" if oa in (False, "false") else "",
        "الانتماءات": "; ".join(a.get("affilname", "") for a in affs if a.get("affilname")),
        "الدول": "; ".join(dict.fromkeys(a.get("affiliation-country", "") for a in affs
                                          if a.get("affiliation-country"))),
        "EID": e.get("eid", ""),
        "رابط سكوبس": scopus_link(e.get("eid", "")),
    }


def scopus_serial(key, issn="", title="", insttoken=""):
    """معلومات المجلة من Scopus Serial Title API: CiteScore والربع و SJR و SNIP."""
    h = _scopus_headers(key, insttoken)
    entries = None
    for view in ("CITESCORE", "STANDARD"):
        if issn:
            url, params = f"{SCOPUS_SERIAL}/issn/{issn}", {"view": view}
        else:
            url, params = SCOPUS_SERIAL, {"title": title, "view": view, "count": 10}
        r = _get(url, params=params, headers=h)
        if r.status_code == 404:
            return []
        if r.status_code == 200:
            entries = r.json().get("serial-metadata-response", {}).get("entry", [])
            break
        if view == "STANDARD" or r.status_code not in (400, 401, 403):
            raise _scopus_error(r)
    return [parse_serial(e) for e in (entries or []) if "error" not in e]


def _year_value_list(lst):
    """[{'@year':'2023','$':'1.2'}] -> [('2023','1.2')] بأحدث سنة أولاً."""
    if isinstance(lst, dict):
        lst = [lst]
    vals = [(x.get("@year", ""), x.get("$", "")) for x in (lst or []) if isinstance(x, dict)]
    return sorted(vals, reverse=True)


def parse_serial(e):
    """يستخرج المقاييس المهمة من سجل Serial Title."""
    info = {
        "title": e.get("dc:title", ""),
        "publisher": e.get("dc:publisher", ""),
        "issn": e.get("prism:issn", ""),
        "eissn": e.get("prism:eIssn", ""),
        "source_id": e.get("source-id", ""),
        "subjects": [s.get("$", "") for s in (e.get("subject-area") or []) if isinstance(s, dict)],
        "coverage": "-".join(x for x in (e.get("coverageStartYear", ""),
                                         e.get("coverageEndYear", "")) if x),
        "sjr": _year_value_list((e.get("SJRList") or {}).get("SJR")),
        "snip": _year_value_list((e.get("SNIPList") or {}).get("SNIP")),
        "citescore": "", "citescore_year": "", "tracker": "", "ranks": [],
    }
    cs = e.get("citeScoreYearInfoList") or {}
    info["citescore"] = cs.get("citeScoreCurrentMetric", "")
    info["citescore_year"] = cs.get("citeScoreCurrentMetricYear", "")
    info["tracker"] = cs.get("citeScoreTracker", "")
    # ترتيب المجلة في كل تخصص لسنة CiteScore الحالية
    years = cs.get("citeScoreYearInfo") or []
    if isinstance(years, dict):
        years = [years]
    target = None
    for y in years:
        if str(y.get("@year")) == str(info["citescore_year"]) and y.get("@status") == "Complete":
            target = y
    if target is None:
        complete = [y for y in years if y.get("@status") == "Complete"]
        target = max(complete, key=lambda y: str(y.get("@year")), default=None)
    if target:
        for block in target.get("citeScoreInformationList") or []:
            for ci in block.get("citeScoreInfo") or []:
                for rk in ci.get("citeScoreSubjectRank") or []:
                    code = str(rk.get("subjectCode", ""))
                    info["ranks"].append({
                        "subject_code": code,
                        "subject": _subject_name(e, code),
                        "rank": rk.get("rank", ""),
                        "percentile": rk.get("percentile", ""),
                        "quartile": quartile_from_percentile(rk.get("percentile")),
                    })
    return info


def _subject_name(entry, code):
    for s in entry.get("subject-area") or []:
        if isinstance(s, dict) and str(s.get("@code")) == code:
            return s.get("$", code)
    return code


# ---------------------------------------------------------------------------
# التصدير
# ---------------------------------------------------------------------------

def to_csv_bytes(df):
    # utf-8-sig حتى يفتح Excel الحروف العربية بشكل صحيح
    return df.to_csv(index=False).encode("utf-8-sig")


def to_excel_bytes(df):
    buf = io.BytesIO()
    with pd.ExcelWriter(buf, engine="openpyxl") as xw:
        df.to_excel(xw, index=False, sheet_name="results")
        ws = xw.sheets["results"]
        ws.sheet_view.rightToLeft = True
        for col in ws.columns:
            width = min(60, max(10, max(len(str(c.value or "")) for c in col[:200]) + 2))
            ws.column_dimensions[col[0].column_letter].width = width
    return buf.getvalue()


def _bib_escape(s):
    return str(s or "").replace("{", "\\{").replace("}", "\\}").replace("&", "\\&")


def _bib_key(row, used):
    first = (str(row.get("المؤلفون") or "anon").split(";")[0].strip().split() or ["anon"])[-1]
    word = (re.findall(r"[A-Za-z]{3,}", str(row.get("العنوان") or "")) or ["paper"])[0]
    base = re.sub(r"[^A-Za-z0-9]", "", f"{first}{row.get('السنة') or ''}{word}") or "ref"
    key, n = base, 1
    while key in used:
        n += 1
        key = f"{base}{n}"
    used.add(key)
    return key


def to_bibtex(df):
    used, out = set(), []
    for _, row in df.iterrows():
        kind = {"article": "article", "review": "article", "book": "book",
                "book-chapter": "incollection", "Article": "article", "Review": "article",
                "Conference Paper": "inproceedings", "Book Chapter": "incollection",
                "Book": "book"}.get(str(row.get("النوع")), "article")
        fields = {
            "title": row.get("العنوان"),
            "author": " and ".join(a.strip() for a in str(row.get("المؤلفون") or "").split(";")
                                   if a.strip()),
            "journal" if kind == "article" else "booktitle": row.get("المصدر"),
            "year": row.get("السنة"), "volume": row.get("المجلد"), "number": row.get("العدد"),
            "pages": str(row.get("الصفحات") or "").replace("-", "--"),
            "doi": row.get("DOI"), "publisher": row.get("الناشر"),
        }
        body = ",\n".join(f"  {k} = {{{_bib_escape(v)}}}" for k, v in fields.items()
                          if v not in (None, "", "nan") and not (isinstance(v, float) and pd.isna(v)))
        out.append(f"@{kind}{{{_bib_key(row, used)},\n{body}\n}}")
    return "\n\n".join(out).encode("utf-8")


def to_ris(df):
    out = []
    for _, row in df.iterrows():
        ty = {"book": "BOOK", "book-chapter": "CHAP", "Book": "BOOK", "Book Chapter": "CHAP",
              "Conference Paper": "CONF"}.get(str(row.get("النوع")), "JOUR")
        lines = [f"TY  - {ty}", f"TI  - {row.get('العنوان') or ''}"]
        for a in str(row.get("المؤلفون") or "").split(";"):
            if a.strip():
                lines.append(f"AU  - {a.strip()}")
        pages = str(row.get("الصفحات") or "")
        sp, _, ep = pages.partition("-")
        for tag, val in (("PY", row.get("السنة")), ("T2", row.get("المصدر")),
                         ("VL", row.get("المجلد")), ("IS", row.get("العدد")),
                         ("SP", sp), ("EP", ep), ("DO", row.get("DOI")),
                         ("SN", str(row.get("ISSN") or "").split(";")[0].strip()),
                         ("PB", row.get("الناشر")), ("AB", row.get("الملخص"))):
            if val not in (None, "", "nan") and not (isinstance(val, float) and pd.isna(val)):
                lines.append(f"{tag}  - {val}")
        lines.append("ER  - ")
        out.append("\n".join(lines))
    return ("\n\n".join(out) + "\n").encode("utf-8")


# ---------------------------------------------------------------------------
# واجهة المستخدم (Streamlit)
# ---------------------------------------------------------------------------

RTL_CSS = """
<style>
.stApp, .stMarkdown, .stTextInput, .stSelectbox, .stMultiSelect, .stRadio,
.stCheckbox, .stSlider, .stNumberInput, .stTabs, section[data-testid="stSidebar"] {
    direction: rtl; text-align: right;
}
input, textarea { unicode-bidi: plaintext; text-align: start; }
code, pre, .stCode { direction: ltr; text-align: left; }
[data-testid="stDataFrame"] { direction: ltr; }
.small-note { font-size: 0.85rem; opacity: 0.8; }
</style>
"""


def _secret(name):
    import streamlit as st
    try:
        return st.secrets.get(name, "")
    except Exception:
        return ""


def _progress_cb(bar, label):
    def cb(done, total):
        frac = 0 if not total else min(1.0, done / total)
        bar.progress(frac, text=f"{label}: {done} من {total}")
    return cb


def _download_buttons(df, prefix, key):
    import streamlit as st
    c1, c2, c3, c4 = st.columns(4)
    stamp = time.strftime("%Y%m%d_%H%M")
    c1.download_button("⬇️ CSV", to_csv_bytes(df), f"{prefix}_{stamp}.csv", "text/csv",
                       key=f"{key}_csv", width="stretch")
    c2.download_button("⬇️ Excel", to_excel_bytes(df), f"{prefix}_{stamp}.xlsx",
                       "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
                       key=f"{key}_xlsx", width="stretch")
    c3.download_button("⬇️ BibTeX", to_bibtex(df), f"{prefix}_{stamp}.bib", "text/plain",
                       key=f"{key}_bib", width="stretch",
                       help="للاستخدام مع LaTeX و Overleaf")
    c4.download_button("⬇️ RIS", to_ris(df), f"{prefix}_{stamp}.ris",
                       "application/x-research-info-systems", key=f"{key}_ris",
                       width="stretch", help="للاستيراد في Zotero و Mendeley و EndNote")


def _show_table(df):
    import streamlit as st
    view = df.drop(columns=[c for c in ("الملخص",) if c in df.columns]).copy()
    if "DOI" in view.columns:
        view["DOI"] = view["DOI"].map(lambda d: f"https://doi.org/{d}" if d else "")
    cfg = {
        "DOI": st.column_config.LinkColumn("DOI", display_text=r"https://doi\.org/(.*)"),
        "رابط سكوبس": st.column_config.LinkColumn("رابط سكوبس", display_text="فتح"),
        "رابط النص المفتوح": st.column_config.LinkColumn("رابط النص المفتوح", display_text="PDF/HTML"),
        "OpenAlex": st.column_config.LinkColumn("OpenAlex", display_text="فتح"),
        "الاقتباسات": st.column_config.NumberColumn("الاقتباسات", format="%d"),
    }
    st.dataframe(view, width="stretch", hide_index=True,
                 column_config={k: v for k, v in cfg.items() if k in view.columns})


def _show_analytics(df):
    import streamlit as st
    if df.empty:
        return
    with st.expander("📊 تحليلات سريعة للنتائج", expanded=False):
        c1, c2, c3 = st.columns(3)
        c1.metric("عدد الأعمال", len(df))
        c2.metric("مجموع الاقتباسات", int(pd.to_numeric(df["الاقتباسات"], errors="coerce").fillna(0).sum()))
        if "وصول مفتوح" in df.columns:
            c3.metric("نسبة الوصول المفتوح", f"{(df['وصول مفتوح'] == 'نعم').mean() * 100:.0f}%")
        years = pd.to_numeric(df["السنة"], errors="coerce").dropna().astype(int)
        if not years.empty:
            st.markdown("**عدد الأعمال حسب السنة**")
            st.bar_chart(years.value_counts().sort_index())
        a, b = st.columns(2)
        with a:
            st.markdown("**أكثر المصادر (المجلات) تكراراً**")
            st.dataframe(df["المصدر"].replace("", pd.NA).dropna().value_counts().head(10)
                         .rename("العدد"), width="stretch")
        with b:
            st.markdown("**أكثر المؤلفين تكراراً**")
            cnt = Counter(a.strip() for s in df["المؤلفون"].fillna("") for a in str(s).split(";")
                          if a.strip())
            st.dataframe(pd.Series(dict(cnt.most_common(10)), name="العدد"),
                         width="stretch")
        if "الدول" in df.columns:
            cnt = Counter(c.strip() for s in df["الدول"].fillna("") for c in str(s).split(";")
                          if c.strip())
            if cnt:
                st.markdown("**الدول الأكثر مشاركة**")
                st.bar_chart(pd.Series(dict(cnt.most_common(15)), name="العدد"))


def _show_abstracts(df, n=50):
    import streamlit as st
    if "الملخص" not in df.columns:
        return
    with st.expander("📝 عرض الملخصات (أول 50 نتيجة)"):
        for _, row in df.head(n).iterrows():
            st.markdown(f"**{row['العنوان']}**  \n<span class='small-note'>{row['المؤلفون'][:200]}"
                        f" — {row['المصدر']} ({row['السنة']})</span>", unsafe_allow_html=True)
            st.write(row["الملخص"] or "_لا يوجد ملخص متاح_")
            st.divider()


def tab_openalex(oa_key, sc_key, insttoken):
    import streamlit as st
    st.subheader("🔎 البحث عن الأوراق العلمية")
    st.caption("المصدر: OpenAlex — قاعدة مفتوحة ومجانية تضم معظم ما في سكوبس وأكثر. "
               "ويمكنك تمييز الأوراق المفهرسة في سكوبس بمفتاحك.")

    modes = {"عنوان البحث": "title", "كلمات مفتاحية (العنوان والملخص)": "keywords",
             "بحث شامل (يشمل النص الكامل)": "fulltext", "مؤلف": "author", "DOI": "doi"}
    mode_label = st.radio("نوع البحث", list(modes), horizontal=True, key="oa_mode")
    mode = modes[mode_label]

    text, author_id, orcid = "", "", ""
    if mode == "title":
        text = st.text_input("العنوان أو جزء منه", key="oa_title",
                             placeholder="Deep learning for medical image segmentation")
    elif mode in ("keywords", "fulltext"):
        text = st.text_area(
            "الكلمات المفتاحية (يمكن استخدام AND و OR و NOT والأقواس وعلامات التنصيص)",
            key="oa_kw", height=90,
            placeholder='(steganography OR "information hiding") AND ("deep learning" OR GAN)')
    elif mode == "doi":
        text = st.text_input("DOI", key="oa_doi", placeholder="10.1016/j.eswa.2023.120000")
    else:
        c1, c2 = st.columns([2, 1])
        name = c1.text_input("اسم المؤلف (بالإنجليزية)", key="oa_author",
                             placeholder="Ahmed Ali Alsamman")
        orcid_in = c2.text_input("أو ORCID", key="oa_orcid", placeholder="0000-0000-0000-0000")
        orcid_in = orcid_in.strip().rsplit("/", 1)[-1]
        if orcid_in:
            if re.fullmatch(r"\d{4}-\d{4}-\d{4}-\d{3}[\dXx]", orcid_in):
                orcid = orcid_in.upper()
            else:
                st.warning("صيغة ORCID غير صحيحة.")
        elif name.strip():
            if st.button("ابحث عن ملفات المؤلفين", key="oa_find_author"):
                try:
                    st.session_state["oa_authors"] = openalex_authors(oa_key, name.strip())
                except ApiError as err:
                    st.error(str(err))
            authors = st.session_state.get("oa_authors") or []
            if authors:
                pick = st.selectbox("اختر المؤلف الصحيح", range(len(authors)),
                                    format_func=lambda i: authors[i]["label"], key="oa_pick")
                author_id = authors[pick]["id"]

    with st.expander("⚙️ الفلاتر والترتيب", expanded=False):
        c1, c2, c3 = st.columns(3)
        use_years = c1.checkbox("تحديد سنوات النشر", key="oa_use_years")
        y_from = c2.number_input("من سنة", 1900, 2100, 2020, key="oa_yf", disabled=not use_years)
        y_to = c3.number_input("إلى سنة", 1900, 2100, time.localtime().tm_year, key="oa_yt",
                               disabled=not use_years)
        c1, c2 = st.columns(2)
        types = c1.multiselect("نوع الوثيقة", list(OA_TYPES), key="oa_types")
        src_types = c2.multiselect("نوع المصدر", list(OA_SOURCE_TYPES), key="oa_src")
        c1, c2, c3 = st.columns(3)
        lang = c1.selectbox("اللغة", ["الكل", "الإنجليزية", "العربية"], key="oa_lang")
        country = c2.text_input("دولة انتماء أحد المؤلفين (رمز ISO)", key="oa_country",
                                placeholder="IQ أو IQ; JO")
        min_cites = c3.number_input("أقل عدد اقتباسات", 0, 100000, 0, key="oa_minc")
        c1, c2, c3 = st.columns(3)
        oa_only = c1.checkbox("وصول مفتوح فقط", key="oa_only")
        sort_label = c2.selectbox("الترتيب", list(OA_SORTS), key="oa_sort")
        max_results = c3.select_slider("أقصى عدد للنتائج", [25, 50, 100, 200, 500, 1000, 2000],
                                       value=200, key="oa_max")
        scopus_mark = st.checkbox(
            "✅ تمييز الأوراق المفهرسة في سكوبس (يحتاج مفتاح سكوبس، طلب واحد لكل 25 ورقة)",
            value=True, key="oa_scmark", disabled=not sc_key)
        only_scopus = st.checkbox("إظهار المفهرس في سكوبس فقط", key="oa_onlysc",
                                  disabled=not (sc_key and scopus_mark))

    if st.button("🔍 ابحث", type="primary", key="oa_go", width="stretch"):
        if mode == "author" and not (author_id or orcid):
            st.warning("ابحث عن المؤلف واختر ملفه أولاً، أو أدخل ORCID.")
            return
        if mode != "author" and not text.strip():
            st.warning("أدخل نص البحث أولاً.")
            return
        if not oa_key:
            st.info("لم تُدخل مفتاح OpenAlex، لذلك سنعرض الصفحة الأولى فقط وبرصيد محدود جداً. "
                    "المفتاح مجاني من openalex.org/settings/api.")
        search, filt = build_openalex_filters(
            mode, text, y_from if use_years else None, y_to if use_years else None,
            [OA_TYPES[t] for t in types], [OA_SOURCE_TYPES[t] for t in src_types],
            oa_only, {"الكل": "", "الإنجليزية": "en", "العربية": "ar"}[lang], country,
            min_cites, author_id, orcid)
        sort = OA_SORTS[sort_label]
        if sort is None and mode in ("author", "doi"):
            sort = "publication_date:desc"
        bar = st.progress(0.0, text="جارٍ البحث...")
        try:
            total, works = openalex_works(oa_key, search, filt, sort, max_results,
                                          _progress_cb(bar, "جلب النتائج"))
        except ApiError as err:
            bar.empty()
            st.error(str(err))
            return
        df = pd.DataFrame([flatten_openalex(w) for w in works])
        if not df.empty and sc_key and scopus_mark:
            dois = [d for d in df["DOI"] if d]
            try:
                found = scopus_check_dois(sc_key, dois, insttoken,
                                          _progress_cb(bar, "التحقق من سكوبس"))
                df.insert(1, "في سكوبس", df["DOI"].map(
                    lambda d: "✅ نعم" if d in found else ("❌ لا" if d else "؟ بلا DOI")))
                df["اقتباسات سكوبس"] = df["DOI"].map(lambda d: (found.get(d) or {}).get("cites", ""))
                df["رابط سكوبس"] = df["DOI"].map(
                    lambda d: scopus_link((found.get(d) or {}).get("eid", "")))
                if only_scopus:
                    df = df[df["في سكوبس"] == "✅ نعم"].reset_index(drop=True)
            except ApiError as err:
                st.warning(f"تم البحث، لكن تعذّر التحقق من سكوبس: {err}")
        bar.empty()
        st.session_state["oa_df"] = df
        st.session_state["oa_total"] = total
        st.session_state["oa_query"] = f"search={search or ''} | filter={filt}"

    df = st.session_state.get("oa_df")
    if df is not None:
        total = st.session_state.get("oa_total", 0)
        st.success(f"إجمالي النتائج المطابقة: {total:,} — المعروض: {len(df):,}")
        with st.expander("الاستعلام المُرسَل"):
            st.code(st.session_state.get("oa_query", ""), language=None)
        if df.empty:
            st.info("لا توجد نتائج. جرّب كلمات أعم أو أزل بعض الفلاتر.")
            return
        _show_table(df)
        _download_buttons(df, "openalex_results", "oa")
        _show_analytics(df)
        _show_abstracts(df)


def tab_scopus(sc_key, insttoken):
    import streamlit as st
    st.subheader("📚 بحث مباشر في سكوبس")
    if not sc_key:
        st.info("أدخل مفتاح سكوبس في الشريط الجانبي لاستخدام هذا القسم.")
        return
    st.caption("يستخدم مفتاحك الشخصي. دون اشتراك مؤسسي تعطي Elsevier بحثاً أساسياً ببيانات "
               "مختصرة، وقد ترفض بعض الحقول. يُجلب حتى 5000 سجل لكل استعلام.")
    c1, c2 = st.columns([1, 2])
    field_label = c1.selectbox("ابحث في", list(SCOPUS_FIELDS), key="sc_field")
    term = c2.text_input("نص البحث", key="sc_term",
                         placeholder='("machine learning" OR "deep learning") AND diabetes')
    with st.expander("⚙️ الفلاتر", expanded=False):
        c1, c2, c3 = st.columns(3)
        use_years = c1.checkbox("تحديد السنوات", key="sc_use_years")
        y_from = c2.number_input("من", 1900, 2100, 2020, key="sc_yf", disabled=not use_years)
        y_to = c3.number_input("إلى", 1900, 2100, time.localtime().tm_year, key="sc_yt",
                               disabled=not use_years)
        doctypes = st.multiselect("نوع الوثيقة", list(SCOPUS_DOCTYPES),
                                  format_func=lambda k: SCOPUS_DOCTYPES[k], key="sc_dt")
        subjects = st.multiselect("مجال الموضوع", list(SCOPUS_SUBJECTS),
                                  format_func=lambda k: SCOPUS_SUBJECTS[k], key="sc_subj")
        c1, c2 = st.columns(2)
        country = c1.text_input("دولة الانتماء", key="sc_country", placeholder="Iraq")
        exclude = c2.text_input("استبعاد كلمات (AND NOT)", key="sc_excl")
        max_results = st.select_slider("أقصى عدد للنتائج", [25, 50, 100, 200, 500, 1000, 2000, 5000],
                                       value=200, key="sc_max")
    query = build_scopus_query(SCOPUS_FIELDS[field_label], term,
                               (y_from, y_to) if use_years else None, doctypes, subjects,
                               country, exclude)
    st.code(query or "—", language=None)
    if st.button("🔍 ابحث في سكوبس", type="primary", key="sc_go", width="stretch"):
        if not term.strip():
            st.warning("أدخل نص البحث.")
            return
        bar = st.progress(0.0, text="جارٍ البحث...")
        try:
            total, entries = scopus_search(sc_key, query, max_results, insttoken,
                                           _progress_cb(bar, "جلب النتائج"))
        except ApiError as err:
            bar.empty()
            st.error(str(err))
            return
        bar.empty()
        st.session_state["sc_df"] = pd.DataFrame([flatten_scopus(e) for e in entries])
        st.session_state["sc_total"] = total
    df = st.session_state.get("sc_df")
    if df is not None:
        st.success(f"إجمالي النتائج في سكوبس: {st.session_state.get('sc_total', 0):,} — "
                   f"المعروض: {len(df):,}")
        if df.empty:
            return
        _show_table(df)
        _download_buttons(df, "scopus_results", "sc")
        _show_analytics(df)


def build_scopus_query(field, term, years=None, doctypes=(), subjects=(), country="", exclude=""):
    """يبني استعلام سكوبس من مدخلات الواجهة."""
    term = (term or "").strip()
    if not term:
        return ""
    if field == "":
        q = f"({term})"
    elif field in ("AU-ID", "ORCID", "ISSN"):
        q = f"{field}({term})"
    elif field in ("DOI", "AUTHOR-NAME", "SRCTITLE", "AFFIL") and '"' not in term:
        q = f'{field}("{term}")'
    else:
        q = f"{field}({term})"
    if years:
        lo, hi = sorted(int(y) for y in years)
        q += f" AND PUBYEAR > {lo - 1} AND PUBYEAR < {hi + 1}"
    if doctypes:
        q += " AND (" + " OR ".join(f"DOCTYPE({d})" for d in doctypes) + ")"
    if subjects:
        q += " AND (" + " OR ".join(f"SUBJAREA({s})" for s in subjects) + ")"
    if country.strip():
        q += f' AND AFFILCOUNTRY("{country.strip()}")'
    if exclude.strip():
        q += f" AND NOT TITLE-ABS-KEY({exclude.strip()})"
    return q


def tab_journal(oa_key, sc_key, insttoken):
    import streamlit as st
    st.subheader("🏷️ فحص المجلة قبل النشر")
    st.caption("اعرف هل المجلة مفهرسة في سكوبس، وما ربعها (Q1–Q4) حسب CiteScore في كل تخصص.")
    c1, c2 = st.columns(2)
    issn = c1.text_input("ISSN (الأدق)", key="j_issn", placeholder="0957-4174")
    title = c2.text_input("أو اسم المجلة", key="j_title", placeholder="Expert Systems with Applications")
    if not st.button("🔍 افحص المجلة", type="primary", key="j_go", width="stretch"):
        return
    issn = issn.strip().upper()
    if issn and not re.fullmatch(r"\d{4}-?\d{3}[\dX]", issn):
        st.warning("صيغة ISSN غير صحيحة (مثال: 0957-4174).")
        return
    if issn and "-" not in issn:
        issn = issn[:4] + "-" + issn[4:]
    if not (issn or title.strip()):
        st.warning("أدخل ISSN أو اسم المجلة.")
        return

    if sc_key:
        st.markdown("### في سكوبس")
        try:
            serials = scopus_serial(sc_key, issn, title.strip(), insttoken)
        except ApiError as err:
            st.error(str(err))
            serials = None
        if serials == []:
            st.error("❌ لم يُعثر على هذه المجلة في سكوبس. تحقق من ISSN، فقد تكون غير مفهرسة.")
        for s in serials or []:
            st.markdown(f"#### ✅ {s['title']}")
            st.write(f"**الناشر:** {s['publisher'] or '—'} | **ISSN:** {s['issn'] or '—'} | "
                     f"**e-ISSN:** {s['eissn'] or '—'} | **سنوات التغطية:** {s['coverage'] or '—'}")
            c1, c2, c3, c4 = st.columns(4)
            c1.metric(f"CiteScore {s['citescore_year']}", s["citescore"] or "—")
            c2.metric("CiteScore Tracker", s["tracker"] or "—")
            c3.metric(f"SJR {s['sjr'][0][0] if s['sjr'] else ''}", s["sjr"][0][1] if s["sjr"] else "—")
            c4.metric(f"SNIP {s['snip'][0][0] if s['snip'] else ''}",
                      s["snip"][0][1] if s["snip"] else "—")
            if s["ranks"]:
                best = max(s["ranks"], key=lambda r: float(r["percentile"] or 0))
                st.success(f"أفضل ربع: **{best['quartile']}** في تخصص {best['subject']} "
                           f"(المئين {best['percentile']})")
                st.dataframe(pd.DataFrame(s["ranks"]).rename(columns={
                    "subject_code": "رمز التخصص", "subject": "التخصص", "rank": "الترتيب",
                    "percentile": "المئين", "quartile": "الربع"}),
                    hide_index=True, width="stretch")
            else:
                st.info("لم تُرجع Elsevier ترتيب التخصصات لهذا المفتاح، لذلك تعذّر حساب الربع. "
                        "قد يكون هذا العرض متاحاً للمشتركين فقط.")
            if s["source_id"]:
                st.markdown(f"[صفحة المجلة في سكوبس](https://www.scopus.com/sourceid/{s['source_id']})")
        st.caption("⚠️ تُزال بعض المجلات من سكوبس (Discontinued) وتبقى بياناتها القديمة. "
                   "راجع قائمة المجلات المتوقفة في Scopus Source List قبل الإرسال.")
    else:
        st.info("أدخل مفتاح سكوبس في الشريط الجانبي لمعرفة الفهرسة في سكوبس والربع.")

    st.markdown("### في OpenAlex (معلومات مفتوحة)")
    try:
        src = openalex_source(oa_key, issn, title.strip())
    except ApiError as err:
        st.error(str(err))
        return
    if not src:
        st.info("لم يُعثر على المجلة في OpenAlex.")
        return
    stats = src.get("summary_stats") or {}
    st.write(f"**{src.get('display_name')}** — {src.get('host_organization_name') or ''}")
    c1, c2, c3, c4 = st.columns(4)
    c1.metric("عدد الأعمال", f"{src.get('works_count', 0):,}")
    c2.metric("h-index", stats.get("h_index", "—"))
    c3.metric("متوسط الاقتباس لسنتين", f"{stats.get('2yr_mean_citedness', 0):.2f}")
    c4.metric("رسوم النشر APC (USD)", src.get("apc_usd") or "—")
    st.write(f"وصول مفتوح: {'نعم' if src.get('is_oa') else 'لا'} | "
             f"في دليل DOAJ: {'نعم' if src.get('is_in_doaj') else 'لا'}")


def tab_help():
    import streamlit as st
    st.subheader("ℹ️ دليل سريع")
    st.markdown("""
**1. مفتاح OpenAlex (مجاني، ضروري للبحث الكامل)**
- أنشئ حساباً في [openalex.org](https://openalex.org) ثم انسخ مفتاحك من [صفحة الإعدادات](https://openalex.org/settings/api).
- يعطيك رصيداً مجانياً يومياً يكفي لمئات عمليات البحث.

**2. مفتاح سكوبس (اختياري، للتحقق من الفهرسة والربع)**
- سجّل الدخول في [Elsevier Developer Portal](https://dev.elsevier.com/apikey/manage) ثم اضغط **Create API Key**.
- دون اشتراك جامعي يتيح المفتاح بحثاً أساسياً فقط، وهذا يكفي لمعرفة هل الورقة أو المجلة في سكوبس.
- إذا كانت جامعتك مشتركة، فاطلب من مكتبتها **Institutional Token** وضعه في الحقل المخصص.

**3. صيغة البحث بالكلمات المفتاحية**
- `"deep learning"` عبارة مطابقة تماماً
- `AND` و `OR` و `NOT` بأحرف كبيرة، مع الأقواس للتجميع
- مثال: `(steganography OR "information hiding") AND NOT audio`

**4. الخصوصية**
- مفاتيحك تبقى في جلستك الحالية فقط ولا تُحفظ في أي مكان. لا تشارك مفتاحك مع غيرك، فلكل مفتاح حصة محدودة.

**5. التصدير**
- **CSV / Excel**: للجداول (يدعم العربية).
- **RIS**: للاستيراد في Zotero و Mendeley و EndNote.
- **BibTeX**: لـ LaTeX و Overleaf.
""")


def main():
    import streamlit as st
    st.set_page_config(page_title="باحث — البحث العلمي", page_icon="🔬", layout="wide")
    st.markdown(RTL_CSS, unsafe_allow_html=True)
    st.title("🔬 باحث — أداة البحث عن الأوراق العلمية")

    with st.sidebar:
        st.header("🔑 المفاتيح")
        oa_key = st.text_input("مفتاح OpenAlex", type="password", key="oa_key",
                               help="مجاني من openalex.org/settings/api") or _secret("OPENALEX_API_KEY")
        sc_key = st.text_input("مفتاح سكوبس (Elsevier)", type="password", key="sc_key",
                               help="مجاني من dev.elsevier.com/apikey/manage")
        insttoken = st.text_input("Institutional Token (اختياري)", type="password", key="inst",
                                  help="تعطيه مكتبة الجامعة المشتركة في سكوبس فقط")
        st.caption("🔒 المفاتيح تبقى في هذه الجلسة فقط ولا تُحفظ.")
        st.divider()
        st.markdown("<span class='small-note'>البيانات من OpenAlex (CC0) و Elsevier Scopus APIs. "
                    "الأداة للاستخدام الأكاديمي غير التجاري.</span>", unsafe_allow_html=True)

    t1, t2, t3, t4 = st.tabs(["🔎 البحث عن الأوراق", "📚 بحث مباشر في سكوبس",
                              "🏷️ فحص المجلة", "ℹ️ الدليل"])
    with t1:
        tab_openalex(oa_key, sc_key, insttoken)
    with t2:
        tab_scopus(sc_key, insttoken)
    with t3:
        tab_journal(oa_key, sc_key, insttoken)
    with t4:
        tab_help()


if __name__ == "__main__":
    main()
