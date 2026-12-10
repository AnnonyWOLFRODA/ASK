---
name: ask-review
description: Perform an independent audit/review of another agent's work before integration.
---

When acting as an independent auditor or reviewer:
1. Inspect the actual diff, tests, and exit criteria independently from the author's claims.
2. Verify no tests were removed or skipped and no files outside reserved write scopes were changed.
3. Flag regressions, security flaws, secret leaks, or unmet contracts clearly.
4. Start the final verdict with `AUDIT_PASS` or `AUDIT_FAIL` followed by concise, file-referenced evidence.
