---
title: Kotlin / Android
description: The Gradle checks doctor runs on a Kotlin or Android repo, and what fix can repair.
---

:::note Partial support
Kotlin is a partial language module: see the [supported stack](../guides/supported-stack.md). `doctor` and `fix` work, with no `setup` preset and no guarantees.
:::

`doctor` and `fix` detect a Gradle Kotlin repo from `settings.gradle.kts` or `build.gradle.kts` at the root, and layer these checks on top of the language-agnostic ones (CI, CodeQL, Dependabot, GitHub repo settings). A root `package.json` with no `main`, `exports` or `bin` (one that only drives a docs site) doesn't make it a JS repo. With no root `package.json`, Python, Perl and Swift markers are read before the Gradle scripts. Groovy `build.gradle` isn't detected.

A repo whose `.repo-tooling.json` declares `"language": "none"` stays that way. Change it to `"kotlin"` to get these checks.

## Checks

| Check | Status when absent | Fix target |
|---|---|---|
| Gradle wrapper | `missing` | — (`gradle wrapper`) |
| Gradle distribution checksum | `drift` | — (`./gradlew wrapper --gradle-distribution-sha256-sum <sum>`) |
| Version catalog | `missing` | — (`gradle/libs.versions.toml`) |
| ktlint | `missing` | — (Spotless with `ktlint()`, or ktlint-gradle) |
| detekt | `missing` | — (the detekt plugin) |
| Kotlin .gitignore | `missing` / `drift` | `kotlin-gitignore` |
| Gradle CI | `missing` / `drift` | `kotlin-ci` |

`Gradle wrapper` also reports `drift` when `gradlew` isn't executable.

The plugin checks read build scripts and `build-logic` / `buildSrc` convention plugins as text. Gradle files are programs, and `doctor` never runs code from the repo it audits, so a plugin applied in a way the text doesn't show reads as absent. Declare that in `rules.exceptions`.

## CI

```bash
npx @rtorcato/repo-tooling fix kotlin-ci --diff   # review
npx @rtorcato/repo-tooling fix kotlin-ci          # .github/workflows/ci.yml
```

The workflow sets up JDK 21 and `gradle/actions/setup-gradle`, then runs `./gradlew build`. It sets `cache-provider: basic`, the open-source (MIT) Gradle cache; `setup-gradle`'s default, `enhanced`, is [proprietary, with its own terms](https://github.com/gradle/actions/blob/main/DISTRIBUTION.md). Remove the line to opt into it. Spotless, ktlint-gradle, detekt and Android lint all attach to `check`, which `build` runs. `fix` overwrites `ci.yml`, so compare the diff first if yours has steps of its own.

`fix kotlin-gitlab-ci` writes a `.gitlab-ci.yml` for JVM builds. An Android build needs an image with the Android SDK.

## Dependabot and CodeQL

`fix dependabot` adds the `gradle` ecosystem. Dependabot can't tell a runtime Gradle dependency from a build one, so no Gradle bump auto-merges. An existing config passes with whatever groups it has, as long as it covers `gradle`.

`fix codeql` scans `java-kotlin`, with a JDK and CodeQL's autobuild step. CodeQL's Kotlin support can lag new Kotlin releases.
