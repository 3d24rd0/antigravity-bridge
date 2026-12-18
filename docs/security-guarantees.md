# Security guarantees

Every guarantee below maps to a regression test that fails when the guarantee breaks. A row without a passing test is a claim, not a guarantee; fix the row or the test.

| Guarantee | Regression check | Owner |
|---|---|---|
| `redactText` replaces secret-shaped material in free text: API-key prefixes (`AIza`, `sk-`, `npm_`, `gh*_`), Google access/refresh tokens (`ya29.`, `1//`), authorization codes (`4/0A...`), client secrets (`GOCSPX-...`), bare JWTs, URL userinfo credentials, credential header lines (whole value incl. Basic credentials and every cookie pair), bare Bearer credentials, and token-ish fields (`access_token`, `refresh_token`, `id_token`, `client_secret`, `api_key`, `password`/`passwd`, `authorization`). Deliberate bounds: Bearer values must carry a digit or run 24+ chars, JWT header segments cap at 256 chars (payload length is uncapped; hostile dot-free runs stay linear-time) | `tests/redact.test.ts` | `src/redact.ts` |
| Ordinary text survives `redactText` byte-for-byte: prose with pattern fragments (`desk-...`, `Bearer authentication failed`, `the Bearer of bad news`), `PWD=` env paths, and URLs with `@` only in the path | `tests/redact.test.ts` (word-boundary, bearer, password, and userinfo cases) | `src/redact.ts` |
| Context-digest tool-call summaries redact secrets via `redactText` before capping arguments at 200 chars, preventing boundary leaks | `tests/provider-digest.test.ts` | `src/prompt-digest.ts` |
| The daily log redacts secrets embedded in string values (not only known keys) and never throws on logging failures | `tests/daily-log.test.ts` | `src/daily-log.ts` |
| Auth-state detection (`hasAntigravityAuthMetadata`) inspects credential paths via `statSync` metadata only — zero content bytes are ever opened or read — and reclassified auth failures settle fail-fast without echoing raw upstream error text | `tests/auth-state.test.ts`, `tests/provider-quota.test.ts` | `src/auth-state.ts`, `src/provider.ts` |
| The bridge MCP listener answers 403 on a missing, wrong, or revoked `x-bridge-token`, including wrong-length tokens (without throwing inside `timingSafeEqual`) and same-length wrong tokens (constant-time compare) | `tests/mcp-server.test.ts` | `src/mcp-server.ts` |
| Multi-session realm dispatch fails closed on zero or ambiguous sessions/claims and isolates per-session routes and approvals | `tests/runtime.test.ts`, `tests/entry-realm.test.ts` | `src/runtime.ts` |
| Read-only and plan-mode safety refuses provider turns and `AskAntigravity` visibly (never faked), and unrecognized `readOnly` config values fail closed to `true` | `tests/readonly.test.ts` | `src/config.ts`, `src/provider.ts`, `src/ask-tool.ts` |
| A web tool answer ships only when the run shows an observed allowed-tool step (`search_web` or `read_url_content`); an answer with no observed step, a disallowed step, or an ERROR result is refused | `tests/web-tools.test.ts` | `src/web-tools.ts` |
| A web run past its deadline is killed and fails; `sweepStaleWebAgents` removes dead-pid and stale marker-less agent dirs while keeping live-pid, fresh, and foreign dirs | `tests/web-tools.test.ts` | `src/web-tools.ts` |
| Approval-gate decisions fail closed for policy throws, aborts, forged tickets, and stale tickets | `tests/approval-gate.test.ts` | `src/approval-gate.ts` |
| Approval-gate parks fail closed on timeout, unwired gate, `close()`, and `failAll()` | `tests/approval-park.test.ts` | `src/mcp-server.ts`, `src/tool-roundtrips.ts` |
