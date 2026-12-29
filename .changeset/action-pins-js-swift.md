---
'@rtorcato/repo-tooling': minor
---

`doctor` now runs the `Action pins` check on JavaScript and Swift repos too, and the new `fix action-pins` re-pins the actions in every workflow to a commit SHA. **A repo with a tag ref in any workflow now reports drift**, so a CI gate that runs `doctor` can start failing: run `fix action-pins`, then pin whatever it lists by hand.
