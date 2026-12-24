---
'@rtorcato/repo-tooling': patch
---

`setup` on a library now warns when it removes subpath exports. It writes only `.` to `exports`, so the next publish would have dropped those entry points without a word. The warning names each one.
