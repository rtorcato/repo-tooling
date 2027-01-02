---
'@rtorcato/repo-tooling': patch
---

`doctor` no longer crashes on an entry in `.github/workflows` that can't be read: a directory or broken symlink named like a workflow, or a file without read permission. It skips the entry and reports it in a new `Workflow files` row. A broken symlink or a file without read permission is never read as "no such workflow": `fix github-settings` leaves the Actions pull-request setting as it is, and `fix milestones` refuses to close a milestone.
