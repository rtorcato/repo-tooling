---
'@rtorcato/repo-tooling': patch
---

`setup` now scaffolds current majors: commitizen 6, cz-conventional-changelog 6, Vite 8 (with `@vitejs/plugin-react` 6) and jsdom 31. A new app that gets one of these also gets `engines.node` `^22.23.5 || ^24.22.3 || >=26.13.1` instead of `>=22`; libraries keep their range. A React app that already declares a `vite` below 8 gets `@vitejs/plugin-react` 5 when the plugin is missing.
