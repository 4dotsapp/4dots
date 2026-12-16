#!/usr/bin/env python3
"""Checks what a crawler sees: metadata, links, sitemap and redirects.

Starts its own server on port 8094 and reads the pages over HTTP.
"""
import html
import http.client
import json
import os
import re
import subprocess
import sys
import tempfile
import time
from pathlib import Path

HOME = "https://4dots.app"
REPO = Path(__file__).resolve().parent
PUBLIC = REPO / "public"
PORT = 8094
ok = True


def check(label, condition, detail=""):
    global ok
    ok = ok and bool(condition)
    print(f"  [{'PASS' if condition else 'FAIL'}] {label} {detail if not condition else ''}")


def get(path):
    """One raw request, so redirects and odd paths are seen as they are."""
    conn = http.client.HTTPConnection("127.0.0.1", PORT, timeout=10)
    conn.putrequest("GET", path)
    conn.endheaders()
    res = conn.getresponse()
    body = res.read().decode("utf-8", "replace")
    conn.close()
    return res.status, res.headers, body


def first(pattern, text):
    match = re.search(pattern, text, re.S)
    return html.unescape(match[1]) if match else ""


data = Path(tempfile.mkdtemp(prefix="4dots-seo-"))
(data / "ram").mkdir()
env = dict(os.environ, FOURDOTS_HOST="127.0.0.1", FOURDOTS_PORT=str(PORT), FOURDOTS_DATA=str(data),
           FOURDOTS_SSD_DIR=str(data / "drops"), FOURDOTS_RAM_DIR=str(data / "ram"),
           FOURDOTS_PUBLIC=str(PUBLIC))
proc = subprocess.Popen([sys.executable, str(REPO / "server.py")], env=env,
                        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
try:
    for _ in range(60):
        time.sleep(0.1)
        try:
            if get("/api/config")[0] == 200:
                break
        except OSError:
            continue

    indexable, hidden = [], []
    for file in sorted(PUBLIC.glob("*.html")):
        noindex = 'name="robots" content="noindex' in file.read_text(encoding="utf-8")
        path = "/" if file.stem == "index" else f"/{file.stem}"
        (hidden if noindex else indexable).append(path)

    titles, descriptions, linked = [], [], set()
    for path in indexable:
        print(f"=== {path} ===")
        status, _, page = get(path)
        title = first(r"<title>(.*?)</title>", page)
        description = first(r'<meta name="description" content="(.*?)"', page)
        titles.append(title)
        descriptions.append(description)
        check("answers 200", status == 200, status)
        check("title is 10 to 65 characters", 10 <= len(title) <= 65, f"{len(title)}: {title}")
        check("description is 70 to 160 characters", 70 <= len(description) <= 160, len(description))
        check("canonical points at itself",
              first(r'rel="canonical" href="(.*?)"', page) == HOME + path)
        check("one h1", page.count("<h1") == 1, page.count("<h1"))
        check("social preview is complete",
              all(f'property="og:{name}"' in page for name in ("title", "description", "url", "image"))
              and 'name="twitter:card"' in page)
        try:
            blocks = [json.loads(b) for b in re.findall(
                r'<script type="application/ld\+json">(.*?)</script>', page, re.S)]
            check("structured data parses", blocks)
        except ValueError as exc:
            check("structured data parses", False, exc)
        links = {html.unescape(h).split("#")[0].split("?")[0]
                 for h in re.findall(r'<a [^>]*href="(/[^"]*)"', page)}
        linked |= links - {path}
        broken = [link for link in links if link and get(link)[0] != 200]
        check("internal links work", not broken, broken)

    print("\n=== site ===")
    check("titles are unique", len(set(titles)) == len(titles))
    check("descriptions are unique", len(set(descriptions)) == len(descriptions))
    sitemap = {u.removeprefix(HOME) for u in re.findall(r"<loc>(.*?)</loc>", get("/sitemap.xml")[2])}
    check("sitemap lists exactly the indexable pages", sitemap == set(indexable),
          sitemap ^ set(indexable))
    check("every page is linked from another", set(indexable) <= linked, set(indexable) - linked)
    robots = get("/robots.txt")[2]
    blocked = [p for p in hidden if f"Disallow: {p}" in robots]
    check("noindex pages stay crawlable, or the tag is never read", not blocked, blocked)

    print("\n=== one URL per page ===")
    for path, want in (("/faq/", "/faq"), ("/faq.html", "/faq"), ("/index.html", "/"),
                       ("/faq/?a=1", "/faq?a=1"), ("//faq.html", "/faq"), ("//faq/", "/faq")):
        status, headers, _ = get(path)
        check(f"{path} redirects to {want}", (status, headers.get("location")) == (301, want),
              (status, headers.get("location")))
    for path in ("/nope", "/nope/"):
        status, headers, _ = get(path)
        check(f"{path} is a real 404", status == 404 and headers.get("x-robots-tag") == "noindex", status)
finally:
    proc.terminate()
    proc.wait(timeout=10)

print("\nALL GREEN" if ok else "\nFAILURES ABOVE")
sys.exit(0 if ok else 1)
