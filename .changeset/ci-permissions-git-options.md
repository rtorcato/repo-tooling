---
'@rtorcato/repo-tooling': patch
---

`fix ci-permissions` now refuses to make `ci.yml` read-only when a job pushes with git options between `git` and `push` (`git -C site push`, `git -c user.name=x push`), and `cli.md` lists the `ci-permissions` target in "Available targets" (#1145).
