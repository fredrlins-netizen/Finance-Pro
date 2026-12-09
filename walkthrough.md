# Security Summary

**Reviewed Files**: 26  
**Issues Resolved**: 14  

### Issues Resolved
| Area | File | Line | What Was Happening | Impact | Status | How It Was Fixed |
|---|---|---|---|---|---|---|
| Hardcoded Session Fallback Secret | `src/middleware/auth.ts` | 11 | Corporate session tokens fell back to a predictable static secret string when `SESSION_SECRET` was unset. | High | Fixed | Replaced the static fallback with `SQL_PASSWORD`-derived entropy or a runtime `crypto.randomBytes(32)` CSPRNG secret and declared `SESSION_SECRET` in `.env.example`. |
| Uninvited Admin Account Auto-Provisioning | `src/db/users.ts` | 30 | Any unrecognized Firebase sign-in auto-created a local database user, promoting matching bootstrap addresses without verifying if an initial account already existed. | High | Fixed | Restricted admin bootstrap auto-creation strictly to an empty `users` table (`0` records) and rejected unrecognized uninvited Firebase identities. |
| Predictable & Replayable CAPTCHA Challenges | `server.ts` | 218 | Math/tile CAPTCHAs used a weak `Math.random()` shuffle with a static fallback key and could be replayed across multiple login requests. | Medium | Fixed | Switched to `crypto.randomInt`, Fisher-Yates shuffling, runtime CSPRNG signing key fallback, and single-use CAPTCHA nonce invalidation (`consumedCaptchaIds`). |
| Unbounded Auth Requests & Non-Constant-Time Temp Password Check | `server.ts` | 710 | `/api/auth/login` and `/api/auth/forgot-password` lacked per-IP/email throttling and compared temporary passwords with `===`. | Medium | Fixed | Added sliding-window IP/email rate limiting (`429`) on login and forgot-password routes, and switched temporary password verification to `timingSafeEqualStr`. |
| Fail-Open Financial & Messaging Webhooks | `src/routes/santanderRoutes.ts`, `server.ts` | 1295, 1344 | Santander boleto/PIX webhooks and GoTalk/UaZapi webhooks processed unverified payloads if secret tokens were unconfigured or skipped. | High | Fixed | Enforced fail-closed `401` rejection whenever webhook secrets are unconfigured or signatures fail `timingSafeEqualStr`, declaring `SANTANDER_WEBHOOK_SECRET` in `.env.example`. |
| Server-Side Request Forgery (SSRF) on External Fetches & Integrations | `src/utils/networkSecurity.ts`, `src/services/santander.ts`, `server.ts`, `src/routes/configRoutes.ts` | 121 | Custom Santander mTLS URLs, UaZapi/GoTalk instance URLs, and webhook media downloads accepted arbitrary hosts including localhost/private/metadata ranges and open redirects. | High | Fixed | Created DNS-resolving CIDR/private-IP and link-local metadata validation (`assertSafeExternalUrl` and `safeExternalFetch`) enforcing HTTPS and redirect validation across integration services and routes. |
| Origin Header Spoofing in Generated Webhook & Agent URLs | `src/routes/migrationRoutes.ts`, `src/routes/configRoutes.ts`, `server.ts` | 286 | Public callback URLs and downloadable migration agent scripts trusted attacker-controllable `x-forwarded-host` headers directly. | Medium | Fixed | Replaced direct header concatenation with `resolveTrustedPublicOrigin(req)`, which validates against `APP_URL`, explicit allowed hosts, and RFC-safe hostnames. |
| Missing Document & Unit Authorization Checks | `server.ts`, `src/routes/cadastrosRoutes.ts` | 2630, 5672 | `/api/bucket/objects/:sha256` trusted caller `?mime=` overrides without checking document access matrices; several client, admission, UaZapi call, and catalog mutation endpoints skipped unit or module permission checks. | High | Fixed | Enforced `evaluateDocumentAccess`, ignored untrusted `?mime=` overrides, forced safe `attachment` binary downloads for active file types (SVG/HTML/JS/XML), enforced `isUnitPermitted` on tenant routes, and gated Cadastros mutations via `requireAnyModule`. |
| Stored & DOM-Based XSS in Templates, Help Topics & Legal Notes | `src/utils/htmlSanitizer.ts`, `src/lib/htmlSanitizer.ts`, `src/routes/formsRoutes.ts`, `src/routes/companyLegalRoutes.ts`, `src/routes/configRoutes.ts`, `src/lib/formTemplateRenderer.ts` | 1530, 577, 2470, 88 | Server routes persisted raw HTML strings, while client renderers used brittle regexes, trusted `javascript:` links / inline SVG uploads, and embedded un-sandboxed `iframe` print frames with inline `<script>`. | High | Fixed | Added deterministic server tokenizer (`sanitizeHtmlServer`) and browser `DOMParser` (`sanitizeHtmlDom`) sanitizers, URL/image scheme validation, removed inline print scripts, and added `sandbox="allow-same-origin allow-modals"` to preview frames. |
| Archive Path Traversal & Decompression Exhaustion in `.docx` Parser | `src/services/docx.ts` | 91 | OOXML ZIP parsing lacked bounds checks, Zip-Slip entry validation, entry count limits, and decompression size limits. | High | Fixed | Enforced header bounds validation, rejected `..`, `\`, and leading `/` entry paths, capped entries (`<= 1000`), and bounded `inflateRawSync` output and total extracted volume. |
| Spreadsheet Prototype Pollution & Unbounded Memory Reads | `src/services/spreadsheetStreamReader.ts`, `src/components/modules/finance/currencyAndParsers.ts` | 227, 162 | Dynamic spreadsheet column headers could assign `__proto__`/`constructor`/`prototype` keys and process oversized buffers without upper bounds. | Medium | Fixed | Used `Object.create(null)` row objects, blocked forbidden prototype keys via `isSafeObjectKey`, and added explicit size limits before SheetJS in-memory parsing. |
| Raw Internal Exception Leakage | `server.ts`, `src/routes/*` | — | Multiple route `catch` blocks returned raw `error.message` strings containing SQL statements, connection details, or internal paths. | Medium | Fixed | Expanded `sanitizeErrorMessage` redaction patterns and applied it across route handlers so clients receive safe diagnostic messages. |
| Pipeline & Proposal Input Validation Gaps | `src/routes/negotiationsRoutes.ts` | 1677, 3024 | Deal pipeline stage transitions and proposal payloads accepted unvalidated stage/origin/status strings and unbounded numeric inputs. | Medium | Fixed | Enforced explicit allowlists for pipeline stages, proposal origins/statuses, and bounded installment/currency values. |
| Third-Party Package Advisories (`bun audit`) | `package.json` | — | Dependency scan reported advisories on upstream packages (`xlsx@0.18.5`, `exceljs > unzipper`, `jspdf > dompurify`, `firebase > websocket-driver`). | Medium | Needs Follow-Up | Code-level mitigations block spreadsheet prototype pollution, untrusted HTML sinks, and archive traversal at runtime; upstream library replacements should be scheduled alongside planned major upgrades. |

### Safeguards Verified
| Area | File | How It's Protected |
|---|---|---|
| SQL Parameterization & Report Sandbox | `src/routes/reportsRoutes.ts`, `src/db/schema.ts` | Operational queries use Drizzle parameterized builders, and custom BI queries enforce `SELECT`/`WITH`-only inspection, blocked system tables, `LIMIT 500`, and read-only PostgreSQL transactions. |
| Password Hashing & Session Lifecycle | `src/middleware/auth.ts` | Corporate credentials use salted `scryptSync` verified with `crypto.timingSafeEqual`, paired with 3-hour idle expiration, session version checks, and logout token revocation. |
| Upload File Validation | `src/services/bucketStorage.ts` | Uploaded documents pass magic-byte signature validation, filename sanitization, AES-256-GCM at-rest storage encryption, and content-addressed SHA-256 deduplication. |
| WebSocket Real-Time Updates | `server.ts` | Live WebSocket clients authenticate via token verification (`verifySocketSessionToken`) with explicit 10-second handshake timeouts before receiving broadcasts. |
| Cross-Origin & Security Headers | `server.ts` | Security headers (`X-Content-Type-Options: nosniff`, `X-Frame-Options: SAMEORIGIN`, `Referrer-Policy: no-referrer`, API `Cache-Control: no-store`) are enforced across HTTP responses. |

---

## PoC Verification

### 1. Unsigned / Unconfigured Webhook Rejection
#### Summary
| Field | Value |
|---|---|
| Issue Type | Missing Webhook Signature / Token Verification |
| Impact | High |
| Affected File | `src/routes/santanderRoutes.ts:1295`, `server.ts` |
| Test Scenario | `POST` unsigned `{}` payloads to `/api/santander/webhooks/boleto`, `/api/santander/webhooks/pix`, `/api/integrations/gotalk/webhook`, and `/api/integrations/uazapi/webhook`. |

#### How It Was Fixed
Each webhook handler now requires a configured secret/token and validates incoming headers using `timingSafeEqualStr`, returning HTTP `401` immediately when absent or mismatched.

#### Step-by-Step Trace
| Step | What Happens in the Code | Outcome |
|---|---|---|
| 1 | Unauthenticated `POST` arrives at `/api/santander/webhooks/boleto`, `/pix`, `/gotalk/webhook`, and `/uazapi/webhook`. | Enters webhook handler |
| 2 | Handler verifies configured webhook secret presence and checks header signature via `timingSafeEqualStr`. | Signature/secret check fails closed |
| 3 | Live server response verified on `http://127.0.0.1:3000`: all four endpoints returned HTTP `401`. | **Handled Safely (`401`)** |

#### Conclusion
**Fix Verified** - Unsigned or spoofed webhook requests can no longer inject fake settlement notifications or external chat events.

---

### 2. CAPTCHA Replay Prevention & Unauthenticated Access Guard
#### Summary
| Field | Value |
|---|---|
| Issue Type | Replayable Authentication Challenge & Protected Route Enforcement |
| Impact | Medium / High |
| Affected File | `server.ts:224`, `server.ts:716`, `server.ts:5672` |
| Test Scenario | Request a CAPTCHA token, submit a login attempt using that `token`, replay the identical `token` on a second `POST /api/auth/login`, and probe `/api/clients` and `/api/bucket/objects/:sha256` without a bearer token. |

#### How It Was Fixed
Solved/verified CAPTCHA IDs are recorded in `consumedCaptchaIds` on first verification, blocking reuse on any subsequent request, while protected client and bucket routes require `requireAuth` and entity/document authorization.

#### Step-by-Step Trace
| Step | What Happens in the Code | Outcome |
|---|---|---|
| 1 | `GET /api/clients` and `GET /api/bucket/objects/<sha256>` called without an `Authorization` header. | Blocked at `requireAuth` with HTTP `401` |
| 2 | First `POST /api/auth/login` submits valid CAPTCHA token; `verifyCaptchaChallenge` marks the token ID consumed. | Challenge evaluated once |
| 3 | Replayed second `POST /api/auth/login` submits the same `captchaToken` to `http://127.0.0.1:3000`. | Rejected with HTTP `400` (`Desafio CAPTCHA já utilizado`) |

#### Conclusion
**Fix Verified** - Protected data endpoints reject unauthenticated callers (`401`) and CAPTCHA tokens cannot be replayed across multiple login attempts (`400`).

---

### 3. Stored XSS & Unsafe Print Iframe Sandboxing
#### Summary
| Field | Value |
|---|---|
| Issue Type | Unsanitized HTML Persistence, Unsafe Link Schemes, and Un-sandboxed `iframe` |
| Impact | High |
| Affected File | `src/routes/formsRoutes.ts:1534`, `src/lib/formTemplateRenderer.ts:87`, `src/components/modules/forms/FormTemplatesManagerContainer.tsx:2045` |
| Test Scenario | Submitting template markup containing `<img src=x onerror=alert(1)>`, `<script>...</script>`, or `javascript:alert(1)` link URLs. |

#### How It Was Fixed
Server persistence passes template/help/legal HTML through `sanitizeHtmlServer`, client editors and renderers sanitize with `DOMParser`-based `sanitizeHtmlDom`, links require safe protocols via `sanitizeSafeLinkUrl`, and preview `iframe` elements enforce `sandbox="allow-same-origin allow-modals"` without `allow-scripts`.

#### Step-by-Step Trace
| Step | What Happens in the Code | Outcome |
|---|---|---|
| 1 | Payload `<img src=x onerror=alert(1)>` or `<script>` is submitted to `POST /api/form-templates` or pasted into the A4/Legal editor. | Reaches `sanitizeHtmlServer` / `sanitizeHtmlDom` |
| 2 | Server tokenizer and browser `DOMParser` strip `<script>`, disallow non-whitelisted tags, and remove `on*` event attributes. | Malicious attributes and script nodes removed |
| 3 | Rendered output displays inside `sandbox="allow-same-origin allow-modals"` without script execution privileges while preserving parent-driven printing. | **Handled Safely** |

#### Conclusion
**Fix Verified** - Active script payloads are stripped on both write and render paths and blocked from executing inside document previews.

---

### 4. SSRF & OOXML ZIP-Slip Input Guarding
#### Summary
| Field | Value |
|---|---|
| Issue Type | Server-Side Request Forgery & Archive Path Traversal |
| Impact | High |
| Affected File | `src/utils/networkSecurity.ts:121`, `src/services/santander.ts`, `src/services/docx.ts:95` |
| Test Scenario | Supplying `http://169.254.169.254/latest/meta-data/` as an integration URL or a ZIP entry named `../../etc/passwd` inside a `.docx` template upload. |

#### How It Was Fixed
`assertSafeExternalUrl` resolves hostnames and rejects private/loopback/link-local IPv4/IPv6 ranges and non-HTTPS endpoints before any request or redirect hop; `parseZip` validates entry paths against traversal (`..`, `\`, leading `/`), buffer boundaries, entry count (`<= 1000`), and decompressed byte caps.

#### Step-by-Step Trace
| Step | What Happens in the Code | Outcome |
|---|---|---|
| 1 | `http://169.254.169.254/...` reaches `assertSafeExternalUrl` (`src/utils/networkSecurity.ts`); `../../etc/passwd` reaches `parseZip` (`src/services/docx.ts`). | Enters validation helpers |
| 2 | `isPrivateOrReservedIpv4` flags `169.254.169.254` and `isSafeZipEntryName` flags `..` before any socket connection or buffer extraction occurs. | Rejected immediately with validation error |
| 3 | No outbound network request or out-of-bounds extraction takes place. | **Handled Safely** |

#### Conclusion
**Fix Verified** - Internal metadata/private endpoints and archive path traversal entries are blocked before reaching network sockets or document extraction.
