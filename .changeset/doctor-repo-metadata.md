---
"@rtorcato/repo-tooling": minor
---

`doctor` checks the repo's GitHub description and topics (#1057). No description or no topics is drift; fewer than 3 topics is a warning. The hint gives the exact `gh repo edit` command, and the check skips cleanly with no GitHub remote, no `gh`, no auth or `--offline`.
