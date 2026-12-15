---
"@rtorcato/repo-tooling": patch
---

The generated `ci` gate now passes only when every needed job is `success` or `skipped`. Before, a job that was never assigned a runner reported `abandoned` in `needs` and the required check went green.

**Existing workflows need a hand edit.** `fix github-actions` does not rewrite a `ci.yml` you already have, and `doctor` does not flag the old gate. In the `ci` job of `.github/workflows/ci.yml`, replace this line:

```sh
[[ " $RESULTS " != *" failure "* && " $RESULTS " != *" cancelled "* ]]
```

with:

```sh
for result in $RESULTS; do
  [[ $result == success || $result == skipped ]] || exit 1
done
```
