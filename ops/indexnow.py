#!/usr/bin/env python3
"""Submit the public sitemap URLs to IndexNow (Bing, Yandex, Seznam).

Google does not use IndexNow; for Google, verify the property in Search Console
and submit https://4dots.app/sitemap.xml there once. This script covers the
engines that do accept a push.

Usage:
    python3 ops/indexnow.py            # submit every URL in public/sitemap.xml
    python3 ops/indexnow.py --dry-run  # print the payload, send nothing
"""

import argparse
import json
import sys
import urllib.request
from pathlib import Path
from xml.etree import ElementTree

HOST = "4dots.app"
ENDPOINT = "https://api.indexnow.org/indexnow"
ROOT = Path(__file__).resolve().parent.parent
PUBLIC = ROOT / "public"


def key_from_public() -> str:
    """The key file is named after the key and its contents must match."""
    candidates = [
        path for path in PUBLIC.glob("*.txt")
        if path.stem.isalnum() and len(path.stem) in (8, 16, 32, 64, 128)
        and path.read_text(encoding="utf-8").strip() == path.stem
    ]
    if len(candidates) != 1:
        raise SystemExit("expected exactly one IndexNow key file in public/")
    return candidates[0].stem


def sitemap_urls() -> list[str]:
    tree = ElementTree.parse(PUBLIC / "sitemap.xml")
    namespace = {"s": "http://www.sitemaps.org/schemas/sitemap/0.9"}
    return [node.text.strip() for node in tree.findall(".//s:loc", namespace) if node.text]


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--dry-run", action="store_true")
    args = parser.parse_args()

    key = key_from_public()
    urls = sitemap_urls()
    payload = {
        "host": HOST,
        "key": key,
        "keyLocation": f"https://{HOST}/{key}.txt",
        "urlList": urls,
    }

    if args.dry_run:
        print(json.dumps(payload, indent=2))
        return 0

    request = urllib.request.Request(
        ENDPOINT,
        data=json.dumps(payload).encode(),
        headers={
            "content-type": "application/json; charset=utf-8",
            "user-agent": "4dots-indexnow/1.0",
        },
        method="POST",
    )
    with urllib.request.urlopen(request, timeout=20) as response:
        print(f"{response.status} {response.reason}: {len(urls)} URLs submitted")
    return 0


if __name__ == "__main__":
    sys.exit(main())
