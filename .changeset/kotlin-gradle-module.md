---
"@rtorcato/repo-tooling": minor
---

Kotlin / Android (Gradle) language module (#1090), detected from `settings.gradle.kts` / `build.gradle.kts`. `doctor` checks the Gradle wrapper and its distribution checksum, the version catalog, ktlint, detekt, `.gitignore` and CI on JDK 21 with `gradle/actions/setup-gradle`; `fix` adds `kotlin-gitignore`, `kotlin-ci` and `kotlin-gitlab-ci`. Dependabot covers `gradle` and CodeQL scans `java-kotlin`. No `setup` preset yet. A repo declaring `"language": "none"` is unchanged.
