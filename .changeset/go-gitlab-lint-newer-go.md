---
'@rtorcato/repo-tooling': patch
---

`fix go-gitlab-ci`: when `go.mod` declares a Go release newer than the pinned golangci-lint image supports, the generated GitLab lint job now installs golangci-lint with the pipeline's Go instead of using the prebuilt image, which refuses the module. This matches the GitHub job (#1141).
