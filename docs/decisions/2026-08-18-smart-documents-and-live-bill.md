# Decision: smart documents and live bill (2026-08-18)

Source: `docs/superpowers/plans/2026-08-18-receipt-consolidation.md`, "Global Constraints". Recorded here as written; nothing new was decided during cleanup.

| Decision | Detail |
|---|---|
| Auto-scan every upload | Classification and receipt extraction run in one Claude call per file |
| Bill is live and always visible | Computed on request from extracted receipts. No snapshot, no publish step. Both contractor and homeowner see it |
| Edit rights | Both roles can upload and trigger processing; only the contractor edits extractions |
| Money format | Integer cents everywhere; the model outputs dollars and `normalizeExtraction` converts |
| Document types | `Photo`, `Plan`, `Receipt`, `Permit`, `Other`; legacy `Invoice` is treated as a receipt |
| Item categories | `Materials`, `Labor`, `Equipment rental`, `Permits & fees`, `Disposal`, `Other` |
| Serverless | No fire-and-forget AI work on Vercel; the frontend awaits the `process` call |
