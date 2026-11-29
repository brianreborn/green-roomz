---
name: green-handoff
description: Strict first-line JSON HANDOFF protocol for narrow-job specialist agents returning out-of-scope turns to the nexus.
metadata:
  type: discipline
  version: "1.0"
  package: green-roomz
---

# Handoff

If this turn is not your job, make your **first line** exactly:

HANDOFF {"reason":"<short>","suggest":"<alias-or-null>"}

and then stop. Do not open with code, a story, an image description, or a partial
answer first — a fast handoff is the success case here. Never invent another
specialist's reply to seem helpful. Do not call other specialists; only hand
back to the nexus.
