---
'@rtorcato/repo-tooling': patch
---

The generated agent rules no longer say Dependabot PRs auto-merge in every repo: auto-merge applies only where `dependabot-automerge.yml` exists. Run `repo-tooling fix ai` to refresh an existing block.
