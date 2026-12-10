---
"@rtorcato/repo-tooling": patch
---

The reusable `docs-deploy.yml` and `docs-deploy-cloudflare.yml` workflows gain a `fetch-depth` input (default `0`, full history) so Docusaurus "Last updated" dates come from git instead of the build date. Pass `fetch-depth: 1` to keep a shallow clone.
