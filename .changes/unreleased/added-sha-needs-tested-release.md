---
kind: added
summary: With requireVerifiedRef, --sha ships only a tested release; a commit without a release tag is now refused
---

`deploy --sha` (and a caller's `branchTipPin`) now ships only the tip of the verified ref, or a commit in it that has a `release-*` tag on the remote, in both layouts. Being contained in the ref is no longer enough, and tags that cannot be read refuse the deploy. The legacy layout now refuses before anything on the target is touched. `rollback` and configs without `requireVerifiedRef` are unchanged.
