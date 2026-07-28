# dist-contracts

**Generated — do not edit.** Produced by `npm run emit:contracts` in the backend repo from
`src/contracts/`, which is the source of truth for the FE/BE contract.

| Path | What |
|------|------|
| `src/` | Canonical TypeScript sources. The frontend's `npm run sync:contracts` copies these. |
| `types/` | Per-module `.d.ts`, for consumers that only need declarations. |
| `index.d.ts` | Declaration entry point. |
| `schemas.json` | JSON Schema (draft 2020-12) for every wire type. |
| `manifest.json` | sha256 per file plus a combined `contractsHash`, used by the CI drift check. |

Changing the protocol means editing `backend/src/contracts/`, re-running `emit:contracts`,
committing the result, and re-running `sync:contracts` in the frontend.
