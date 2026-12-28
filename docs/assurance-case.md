# Assurance case

This answers the OpenSSF Best Practices criterion `assurance_case`, each claim linked to its
evidence. "Not verified" marks a claim I could not check here. To report a problem, see
[SECURITY.md](../SECURITY.md).

## Threat model

The project is the web app at <https://credit.duinlab.nl>, the `credit-matrix` npm package built
from [`src/core`](../src/core/README.md), and the census in [`census/`](../census/README.md).
There is no server, so there are no accounts, passwords or server-side drafts
([ADR 0002](adr/0002-no-accounts-or-server-side-storage.md), [ADR 0003](adr/0003-static-export.md)).

What could be harmed:

- **Drafts** in `localStorage`: co-authors' names, ORCID iDs and roles, unencrypted.
- **Share and reply links**, which hold a draft or one row in the URL fragment
  ([`share-link.ts`](../src/core/share-link.ts)).
- **ORCID proofs** in reply links ([`orcid-proof.ts`](../src/core/orcid-proof.ts)). A forged one
  would let someone answer in another person's name.
- **The npm package and CLI**, which other tools run.
- **The deployed files.** Tampered files run in every visitor's browser, and the service worker
  ([`public/sw.js`](../public/sw.js)) serves the last build offline.
- **The census outputs**: [`field-norms.json`](../src/data/field-norms.json) and the snapshot
  manifests and hashes ([census README](../census/README.md#what-makes-a-run-reproducible)).

Threats come from crafted links, files and names, forged replies, hijacked dependencies or CI
jobs, and the outside services. Attacks that need the user's device are out of
[scope](../SECURITY.md#scope).

## Trust boundaries

| Boundary | What crosses it | Treatment |
| --- | --- | --- |
| User's browser | All app code and drafts | Trusted |
| Browser agent (WebMCP) | Contributor names, ORCID iDs and roles from the open draft | The browser provides access to its agent. The app excludes co-author answers from tool results and shows an Undo action for changes ([WebMCP](interface.md#webmcp)) |
| Static host (Cloudflare) | Built files, headers in [`_headers`](../public/_headers) | Trusted to serve what CI built. Runs no code of ours |
| ORCID | An iD out, a name back; sign-in; public signing keys | Schema-checked ([`orcid-lookup.ts`](../src/core/orcid-lookup.ts), [`orcid-proof.ts`](../src/core/orcid-proof.ts)) |
| Crossref, DataCite | A DOI out, metadata back | Schema-checked ([`doi-lookup.ts`](../src/core/doi-lookup.ts)) |
| Statement reader | The model's files from huggingface.co, pinned to the commit in [`census/model.json`](../census/model.json); the statement stays in the browser | Lazy worker, the only context whose CSP allows the Hub; the worker refuses a model file whose size or SHA-256 differs from the pin, and the file's size is capped in CI ([`statement-reader.ts`](../src/lib/statement-reader.ts), [`check-bundle-size.mjs`](../scripts/check-bundle-size.mjs)) |
| Citation converter | Pyodide runtime (pinned by the pnpm lockfile) and checksum-pinned Python wheels, both served from this site; no file uploaded | Lazy, isolated worker with its own CSP ([`citation-import.ts`](../src/lib/citation-import.ts), [`citesync-worker.js`](../public/citesync-worker.js)) |
| Share and reply links | A draft or one row from someone else | Untrusted (T7, T8) |
| Imported files, pasted text | JATS XML, JSON, CSV, tenzing, citation metadata, name lists, statements | Untrusted ([`import.ts`](../src/core/import.ts), T4 to T6) |
| npm consumers | Users of the package or web element | They trust us. The element fetches any `src` the page gives it ([`element.ts`](../src/core/element.ts)) |
| Census inputs (PMC, Europe PMC, OpenAlex) | Article XML, journal fields | Untrusted (T14) |
| GitHub Actions, npm, Renovate | Code, dependencies, the release | Trusted with pins and narrow rights (T10 to T12) |

## Secure design principles

- **Economy of mechanism.** No server, accounts or database (ADR 0002, ADR 0003). `src/core` has
  `zod` for validation and Lingui for translation ([architecture](architecture.md)).
- **Minimal attack surface.** No code runs per request. `connect-src` allows only pub.orcid.org,
  orcid.org, api.crossref.org and api.datacite.org, and the statement reader's worker the Hugging
  Face Hub (huggingface.co, *.hf.co) as well ([`_headers`](../public/_headers)).
- **Fail-safe defaults.** Bad links open the normal app (T7), bad proofs are dropped (T9), and the
  build fails rather than ship a wrong CSP (T2).
- **Least privilege.** CI starts at `contents: read` and only the jobs that need OIDC or secrets get
  them (T11). `Permissions-Policy` denies camera, microphone and geolocation.
- **Complete mediation.** Imports go through `importAny`, links through `decodeShareHash`, rosters
  through `normalizeRoster`. The lead's app re-checks a proof on every import instead of trusting a
  stored flag ([`ask.ts`](../src/core/ask.ts)).
- **Separation of privilege.** Releases need a `v*` tag and the `npm-release` environment; deploys
  need `main` and the `production` environment ([GOVERNANCE.md](../GOVERNANCE.md),
  [deploy](deploy.md)).
- **Open design.** Code, CSP and the ORCID client id are public. The implicit flow has no secret.

## Weaknesses countered

| # | Weakness | Counter | Evidence |
| --- | --- | --- | --- |
| T1 | XSS through rendering | React escapes draft text. The site inserts markup from repository Markdown and build-time scripts. The web element's SVG passes every name and label through `escapeXml` | [`markdown.ts`](../src/lib/markdown.ts), [`layout.tsx`](../src/app/layout.tsx), [`element.ts`](../src/core/element.ts), [`heatmap-svg.ts`](../src/core/export/heatmap-svg.ts) |
| T2 | Injected inline script | Pages use a CSP header and a second policy in each page that allows its inline scripts by hash. The build fails if it cannot add that policy. The citation and statement reader workers have their own CSP headers. `'wasm-unsafe-eval'` permits WebAssembly compilation without permitting JavaScript `eval` | [`_headers`](../public/_headers), [`postbuild.mjs`](../scripts/postbuild.mjs) |
| T3 | Injection through exports | XML and SVG escape the five entities and drop characters XML cannot hold. CSV prefixes cells a spreadsheet could read as a formula | [`escape-xml.ts`](../src/core/export/escape-xml.ts), [`csv.ts`](../src/core/export/csv.ts) |
| T4 | Oversized input | 2 MB cap on files, pasted text and the element's fetch. Names capped at 500 characters, drafts at 420 contributors | [`author.ts`](../src/core/author.ts), [`ImportModal.tsx`](../src/components/ImportModal.tsx), [`parse-authors.ts`](../src/core/parse-authors.ts) |
| T5 | Malformed input | JSON through a Zod schema. Property tests feed random strings to `importAny` and random JSON to the share payload reader | [`json.ts`](../src/core/export/json.ts), [`properties.test.ts`](../src/core/__tests__/properties.test.ts) |
| T6 | XML entity attacks (XXE, billion laughs) | `parseXml` refuses `<!ENTITY` and `<!ATTLIST` (any case) before `DOMParser` (app) or linkedom (CLI, after a tag-balance check) runs | [`xml-import.ts`](../src/core/export/xml-import.ts), [`cli.ts`](../src/core/cli.ts), [`xml.test.ts`](../src/core/__tests__/xml.test.ts) |
| T7 | Malicious share link | Must match `#s=` plus base64url, with a length cap. Inflate stops at 2 MB. Payload must be version 2 or 3 with a consistent envelope. Scores clamp to 0 to 100. Failure opens the normal app | [`share-link.ts`](../src/core/share-link.ts), [`share-payload.ts`](../src/core/share-payload.ts) |
| T8 | Reply overwrites the lead's data | An ask link holds only one co-author's row. A reply sits beside the lead's row until settled by hand in Review | [`share-payload.ts`](../src/core/share-payload.ts), [ADR 0002](adr/0002-no-accounts-or-server-side-storage.md) |
| T9 | Forged ORCID proof | `nonce` is the SHA-256 of the reply payload. RS256 against ORCID's key set over HTTPS, issuer `https://orcid.org`, audience includes our client id. Random `state` in `sessionStorage`. The lead re-checks on arrival and on import, and keeps a proof only for the row id it signed and that answer. Details below. | [`orcid-proof.ts`](../src/core/orcid-proof.ts), [`orcid-sign-in.ts`](../src/lib/orcid-sign-in.ts), [`ask.ts`](../src/core/ask.ts), [`ReviewPanel.tsx`](../src/components/ReviewPanel.tsx) |
| T10 | Hijacked dependency or action | Frozen `pnpm-lock.yaml` and `census/uv.lock`. pnpm refuses releases under 3 days old; Renovate and uv wait 7 days. Actions pinned by digest | [`ci.yml`](../.github/workflows/ci.yml), [`pnpm-workspace.yaml`](../pnpm-workspace.yaml), [`renovate.json5`](../renovate.json5), [`pyproject.toml`](../census/pyproject.toml) |
| T11 | Stolen CI credentials | Default `contents: read`. The site's `attest` job, npm's `publish` and `release` jobs, and Scorecard can request OIDC without running project code. Both CodSpeed jobs can request OIDC and run project code (see below). Fork PRs receive no Cloudflare secrets | [`codspeed.yml`](../.github/workflows/codspeed.yml), [`scorecard.yml`](../.github/workflows/scorecard.yml), [deploy](deploy.md) |
| T12 | Tampered build or release | Provenance attested for each deployed file and release tarball. Release drafts include the `credit-matrix` tarball, its provenance bundle and an attested SBOM (for that tarball only). npm publishes with `--provenance` and no stored token; `credit-matrix-fonts` has npm provenance only. CLI-downloaded figure fonts from jsDelivr must match shipped SHA-256 hashes or they are refused. Scorecard runs | [`release-core.yml`](../.github/workflows/release-core.yml), [`scorecard.yml`](../.github/workflows/scorecard.yml) |
| T13 | Data leaving the browser | No Cloudflare Worker code. Lookups send only the typed iD or DOI, plus the site's contact address as Crossref's `mailto`. Citation files convert in a browser worker from this site's own files and are never uploaded. Links use the fragment, cleared once read | [`HeaderActions.tsx`](../src/components/HeaderActions.tsx), [`doi-lookup.ts`](../src/core/doi-lookup.ts), [`_headers`](../public/_headers) |
| T14 | Hostile census XML | lxml with `resolve_entities=False`, `no_network=True`, no comments or processing instructions. Bulk files checked against committed SHA-256 hashes. Output reaches the app only as a committed JSON file of counts and shares, no names | [`jats.py`](../census/src/census/jats.py), [`rows.py`](../census/src/census/rows.py), [`bulk.py`](../census/src/census/bulk.py), [`field-norms.ts`](../src/lib/field-norms.ts) |

**T9 details.** Review warns when the sign-in names a different iD from the row's. A failed check drops the proof; when ORCID's keys cannot be fetched it is kept apart, as unchecked, and not shown. On import, the signed row id, name and iD are compared with the row the answer lands on; any difference keeps the proof and shows it in Review as a warning, not as verified. A file that repeats a row id is refused.

The lead trusts the channel a reply arrives by (email, Slack), and the sign-in proves the iD and the answers. A copied file can bring a true sign-in into another draft, because exports have no draft id; Review then shows the title the sign-in was given for when it differs from the draft's. Nothing outside the app relies on the mark (the Crossref export never sets `authenticated`).

## Residual risk

- **Undeclared entity references** such as `&eacute;`. linkedom keeps them as text; what each
  browser's `DOMParser` does is not verified, so the app and CLI may read a name differently.
- **Previews hold a Cloudflare token.** For a ready, same-repo pull request from a non-bot account, the
  `preview` job runs that branch's `wrangler` with the `preview` token. What the token can do beyond
  uploading a preview is not verified.
- **Deploy holds a Cloudflare token.** Renovate automerges minor and patch updates and `main`
  deploys, so a hijacked `wrangler` or dependency could take the token. The 7-day wait is the guard.
- **Benchmarks hold an OIDC token.** CodSpeed can run both the Census and TypeScript benchmarks
  from pull requests. npm and Cloudflare do not accept the CodSpeed token.
- **Browser agents can read draft data.** With WebMCP, the browser agent can receive names,
  ORCID iDs and roles. Its handling of tool results depends on the agent.
- **The CLI bundles `zod` and linkedom**, so their fixes reach CLI users only in a new release
  ([`tsdown.config.ts`](../src/core/tsdown.config.ts)). The CLI has no size cap, but reads only
  local input.
- **Unsigned replies are not authenticated.** A proof shows which ORCID account signed, not that it
  is the row's contributor, and a row without an iD gets no warning.
- **No expiry check on the lead's side.** The token lives ten minutes, so a signed reply can be
  replayed, but only with the exact answer it signed.
- **`style-src 'unsafe-inline'`** stays for React style attributes, so injected markup could style.
- **No CSP under `vite`.** CI runs E2E against `wrangler dev`, which applies it.
- **Links are bearer secrets and drafts are unencrypted**
  ([SECURITY.md](../SECURITY.md#security-model)). Nothing expires a link.
- **Outside services.** No rate limiting of our own; lookups count against each visitor's limits.
  A compromised ORCID would make proofs meaningless.
- **One maintainer** holds every key, so nobody else reviews changes
  ([GOVERNANCE.md](../GOVERNANCE.md)).
