# Search and indexation

The site is a set of static documents served by `server.py`. There is no build
step, so a page is indexable as soon as it is in `public/` and linked from
somewhere. Search engines get the full HTML; JavaScript is not needed to read
the copy, the headings or the links.

## What is in place

- `public/robots.txt` allows everything except `/api/`. The admin and 404 pages
  are deliberately not listed: a blocked page is never fetched, so its `noindex`
  would never be read.
- `public/sitemap.xml` lists the eleven public URLs with real modification dates.
- Every page has a self-referencing canonical, a description, Open Graph and
  Twitter tags.
- The homepage carries `WebSite`, `Organization`, `WebApplication` and
  `FAQPage` structured data. The guide pages add `BreadcrumbList`, `FAQPage`
  and, for the explainer, `HowTo`.
- `/faq.html` and `/faq/` both redirect to `/faq`, so each page has one URL.
- Unknown paths return a real `404` with `404.html` and an `X-Robots-Tag:
  noindex` header. Before this, every invented URL answered with the homepage
  and a `200`, which reads to a crawler as an unlimited supply of duplicates.
- `/admin.html` and `/404.html` are `noindex`.
- `public/llms.txt` describes the service for language-model crawlers.

`python3 test_site_seo.py` checks all of this over HTTP. Run it after adding or
renaming a page.

## Guide pages

Each guide answers one thing people search for, and says where 4dots is the
wrong tool. Add a page only when it has its own question to answer; several
pages that reword the same pitch compete with each other.

| Page | Searches it is for |
| --- | --- |
| `/send-large-files` | send large files free, send 1 GB file |
| `/transfer-files-phone-to-pc` | phone to PC without a cable, iPhone to Windows |
| `/self-destructing-notes` | self-destructing note, burn after reading |
| `/secure-file-sharing` | encrypted file sharing |
| `/how-it-works`, `/faq` | questions about 4dots itself |

## Google Search Console

Google needs a verified property before it will report on the site or accept a
sitemap. Two ways to verify:

1. **DNS** (recommended): add the TXT record Search Console gives you at the
   Cloudflare DNS zone for `4dots.app`. Nothing in the repository changes.
2. **HTML file**: put the verification file in `public/`, rebuild, deploy, then
   press verify. The file is served by the same static handler.

After verification:

1. Submit `https://4dots.app/sitemap.xml` under Sitemaps.
2. Use URL Inspection on `/`, `/send-large-files`,
   `/transfer-files-phone-to-pc`, `/self-destructing-notes`,
   `/secure-file-sharing`, `/how-it-works` and `/faq`, and request indexing
   once for each.
3. Watch Pages → Not indexed. A new site normally sits in "Discovered —
   currently not indexed" for a few days to a few weeks. That is normal, not a
   bug in the markup.

## Bing and the other IndexNow engines

`ops/indexnow.py` posts every sitemap URL to `api.indexnow.org`, which shares
the submission with Bing, Yandex and Seznam. Run it after a deploy:

```sh
python3 ops/indexnow.py
```

The key file `public/b7e4c2a91f6d0385a4c9e7b1d2f8603c.txt` is public by design;
its only job is to prove that whoever submits URLs can also write to the site.

## Expectations

The technical work removes the reasons a crawler would skip the site, and the
guide pages give it something to rank for beyond the tool itself. It does not
guarantee a first position for broad terms such as "file sharing": those
results are held by sites with years of links and traffic. The realistic wins
are the specific questions the guides answer, and branded searches for 4dots.

Two things matter more than any meta tag after launch:

- **Links from places people actually visit.** A mention in a newsletter, a
  forum answer or a README is worth more than another keyword in a title.
- **Fresh, useful pages.** If a guide stops matching how the product works,
  update it. Stale copy is worse than no copy.
