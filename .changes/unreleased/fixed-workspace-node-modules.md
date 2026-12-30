---
kind: fixed
summary: A skipped install keeps workspace packages and reads every tracked lockfile
---

In the releases layout, a skipped install now also copies the `node_modules` of each workspace folder, not only the root one. The install fingerprint now reads tracked lockfiles in subfolders. The first deploy after the upgrade installs in full once.
