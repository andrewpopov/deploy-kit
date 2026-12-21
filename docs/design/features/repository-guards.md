---
kind: design
summary: "How verify-tunnel-config and verify-no-secrets read deploy-kit.guards.json, what each rule kind checks and the matching rules for cloudflared ingress"
owner: architect
reviewed: 2026-12-20
---
# Repository guards (verify-tunnel-config, verify-no-secrets)

## What it does

Two standalone commands let an application keep its policy in a checked-in `deploy-kit.guards.json` while deploy-kit owns the checks. `verify-tunnel-config` checks Cloudflare ingress rules. `verify-no-secrets` checks that secret-shaped filenames are neither tracked nor stageable. Neither reads `.deploy-kit.config.json`.

## How it works

These standalone commands let each application keep its own policy in a
checked-in `deploy-kit.guards.json` while deploy-kit owns the verification
mechanics. Neither command reads `.deploy-kit.config.json`.

```json
{
  "tunnel": {
    "configFile": "cloudflared-config.yml",
    "requiredRules": [
      { "hostname": "app.example.com", "path": "^/api(/.*)?$", "service": "http://127.0.0.1:3002" },
      { "hostname": "app.example.com", "path": "^/health$", "service": "http://127.0.0.1:3002" }
    ],
    "requiredHostnameRules": [
      {
        "hostname": "ha.example.com",
        "service": "http://127.0.0.1:8124",
        "allowPath": false
      }
    ],
    "forbiddenServiceIncludes": [":8123"],
    "requireAnchoredPaths": true,
    "finalService": "http_status:404"
  },
  "secrets": {
    "patterns": [
      { "name": ".env", "kind": "basename-equals", "value": ".env" },
      { "name": ".env.bak*", "kind": "basename-prefix", "value": ".env.bak" },
      { "name": "*.pem", "kind": "basename-suffix", "value": ".pem" },
      { "name": ".gnupg/", "kind": "path-segment", "value": ".gnupg" },
      { "name": "backups/", "kind": "root-path", "value": "backups" }
    ]
  }
}
```

`verify-tunnel-config` checks that each required rule's `hostname`+`path`
exists, routes to its exact service, and appears before the first catch-all
that could shadow it — an every-path rule only shadows a required path when
the rule itself has no hostname (a global fallback, including a bare `*`
hostname) or its hostname matches the required rule's; an every-path rule
scoped to a *different* host never shadows it. Hostname matching
mirrors cloudflared's own ingress rules: an exact hostname matches only
itself, and a `*.example.com` wildcard matches any subdomain of
`example.com` (one or more labels deep) but never the apex `example.com` —
so a wildcard rule can both shadow an exact-host required route listed after
it, and satisfy one listed before it. A bare `*` hostname is different: it
is cloudflared's every-hostname fallback, not a DNS binding, so it can never
by itself satisfy a host-scoped `requiredRules`/`requiredHostnameRules`
entry — only its shadowing reach counts, exactly like a hostless rule.

Beyond that catch-all check, `requiredRules` also rejects an earlier
hostname-applicable path regex that isn't itself a catch-all but already
matches the later required route's concrete path — because cloudflared
stops at the first ingress rule that matches, a broader earlier pattern
(e.g. `^/api(/.*)?$` ahead of `^/api/webhook$`) intercepts the request
before the later, more specific rule is ever reached. This overlap check is
deliberately conservative: it only fires when the required route's path is
an anchored, slash-prefixed literal made only of letters, digits, `/`, `_`,
and `-` between the `^…$` anchors, so it safely reduces to one concrete request path, and the
earlier rule's own pattern compiles as a valid regex. A required path that
isn't reducible to a single literal (alternation, character classes,
quantifiers) and a malformed earlier regex both back off without flagging
anything, rather than guessing at regex equivalence.

The same matching backs `requiredHostnameRules`. When more than one ingress
declaration applies to a required hostname (e.g. an exact rule and a later
`*.`-wildcard fallback both naming it), cloudflared stops at the first match
it evaluates top-to-bottom, so the guard checks that *first* declaration
against policy rather than requiring there be exactly one — a wildcard rule
listed ahead of the exact one is the effective rule and is judged on its own
service/path, not the exact rule below it. An earlier catch-all (global,
bare-`*`, or wildcard) that would receive the hostname's traffic first still
shadows the entry rather than silently checking a rule that can never be
reached. It also checks anchored path regexes, required full-host routes,
forbidden direct origins, and the final fallback when configured.

"Matches every path" is a finite, documented set of regex spellings
(`.*`, `^.*$`, `^(.*)$`, `/*`, `^/.*$`, `^.+$`, `^(.+)$`) — not general
regex-equivalence detection. The `.+` spellings are included because an
HTTP request path is never empty, so `.+` is exactly as permissive as `.*`
in this position; a similar-looking but non-universal pattern (e.g. one with
a literal suffix) is never misidentified as a catch-all.
`verify-no-secrets` checks both tracked paths and untracked, unignored paths
that `git add -A` could stage. It is deliberately a filename-policy guard,
not a content secret scanner.

```bash
npx deploy-kit verify-tunnel-config
npx deploy-kit verify-no-secrets
```

Use `--dir PATH`, `--guard-config PATH`, or `--json` when a repository needs a
non-default root/config path or machine-readable output. Supported secret
pattern kinds are `basename-equals`, `basename-prefix`, `basename-suffix`,
`path-segment`, and `root-path`.

## Rules

- F1. A required rule must exist, route to its exact service and appear before any catch-all that could shadow it. Guard: `src/__tests__/tunnel-config-guard.test.ts`.
- F2. Hostname matching mirrors cloudflared: an exact name matches itself, `*.example.com` matches any subdomain but never the apex, and a bare `*` is a shadowing fallback that never satisfies a host-scoped rule. Guard: `src/__tests__/tunnel-config-guard.test.ts`.
- F3. "Matches every path" is the finite spelling set `.*`, `^.*$`, `^(.*)$`, `/*`, `^/.*$`, `^.+$`, `^(.+)$`. Guard: `src/__tests__/tunnel-config-guard.test.ts`.
- F4. `verify-no-secrets` checks tracked paths and untracked, unignored paths that `git add -A` could stage. It is a filename guard and never reads content. Guard: `src/__tests__/secret-file-guard.test.ts`.
- F5. Both commands run without a deploy-kit config and exit 1 on a violation or an unreadable guard config. Guard: `src/__tests__/repository-guards-cli.test.ts`.

## Where it lives

- Guard config loader: `src/guard-config.js` (`DEFAULT_GUARD_CONFIG`). Tunnel checker: `src/tunnel-config-guard.js`. Secret checker: `src/secret-file-guard.js`. CLI dispatch: `src/cli.js`.
- Tunnel launcher (not a guard): `src/tunnel.js` (`startTunnel`).

## Known gaps

None known.

## How we got here

- 2026-12-20: moved here from the README (BRAIN-5105).
