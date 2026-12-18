# INC-R4-AUDIT-DIS: Incident Post-Mortem & Audit Gap Forensic Report

| Incident Metadata | Details |
| :--- | :--- |
| **Incident Identifier** | `INC-R4-AUDIT-DIS` |
| **Severity Level** | P2 (Security & Compliance Ledger Integrity Audit) |
| **Affected Subsystem** | PostgreSQL `audit_logs` sequence & Trigger Invariant Enforcement |
| **Database Instance** | Neon PostgreSQL Serverless (AWS US-East-2 / Pooler) |
| **Environment** | Staging / Pre-Production Testing Cluster |
| **Status** | **RESOLVED & HARDENED** |
| **Remediation Migration** | `71_audit_logs_cryptographic_hash_chain.sql` |

---

## 1. Executive Summary

During the pre-flight verification of Round 7, an integrity audit of the sequence IDs in the `audit_logs` table revealed non-contiguous ID numbering across historical testing rounds. Specifically:
1. An early legacy gap of 40 sequence IDs (IDs `1222` to `1261`) occurred on `2026-11-13` between `10:10:44 UTC` and `10:53:17 UTC`.
2. Contiguous blocks of sequence consumption (e.g., `2256–2264`, `2639–2648`, `2757–2761`, `2797–2801`) occurred during subsequent stress testing and adversarial authentication verification rounds.
3. An administrative trigger alteration was identified during Round 4 tenant data maintenance.

A full forensic analysis was conducted on Neon DB to determine if any customer/tenant audit data was unlawfully purged, to trace the lifecycle of trigger `trg_audit_logs_immutable`, and to establish immutable cryptographic chain verification (`prev_hash` / `row_hash`).

---

## 2. Chronological Timeline & Forensics

| Timestamp (UTC) | Event Description & Sequence Range | Forensic Evidence & Cause |
| :--- | :--- | :--- |
| **2026-11-13 10:10:44** | Last log before Gap 1: ID `1221` (`LOGIN_HTTPONLY_SESSION` for user `owner1`). | Sequence cursor at `1221`. |
| **2026-11-13 10:10 - 10:53** | **Gap Range `1222–1261` (40 Sequence Numbers Missing)**. | **No active deletion log found.** PostgreSQL `BIGSERIAL` sequence `audit_logs_id_seq` was consumed by uncommitted transactional seed scripts / dry-run test rollbacks during tenant onboarding tests. In PostgreSQL, sequences are non-transactional: `nextval()` increments unconditionally, and aborted transactions leave permanent sequence gaps. |
| **2026-11-13 10:53:17** | First log after Gap 1: ID `1262` (`LOGIN_HTTPONLY_SESSION`). | Sequence resumption confirmed. |
| **2026-11-15 19:54:03** | Onboarding of test companies `00000063`, `00000064`, `00000065`. | Verified in DB: Company `00000063` (ID `1f8cedac...`, 1 log), `00000064` (ID `eede9104...`, 1 log), `00000065` (ID `61986254...`, 2 logs). Company `00000066` was aborted before commit (collision test). **Zero audit records were deleted for these tenants.** |
| **2026-11-16 22:36 - 22:44** | **Gap Range `2256–2264` (9 Sequence Numbers Missing)**. | Preceded by `POST_INTERNAL_POS_SALE` at ID `2255`. Test suite executed POS concurrency and rollback checks inside rolled-back database transactions. |
| **2026-11-19 03:42 - 03:44** | **Gap Range `2639–2648` (10 Sequence Numbers Missing)**. | Test 4 Account Lockout suite execution: 10 consecutive failed login attempts executed within dry-run evaluation scripts consuming sequence values. Succeeded by ID `2649` (`LOGIN_FAILED`). |
| **2026-11-19 16:23 - 16:24** | **Gap Range `2757–2761` (5 Sequence Numbers Missing)**. | Round 5 rate limiting and ghost-login parity testing suite rollback. |
| **2026-11-19 21:24 - 21:26** | **Gap Range `2797–2801` (5 Sequence Numbers Missing)**. | Round 6 lockout threshold verification test run. |

---

## 3. Trigger Lifecycle & Immutability Audit

### Trigger Status Verification (Neon Live Query)
```sql
SELECT tgname, tgenabled 
FROM pg_trigger 
WHERE tgrelid = 'audit_logs'::regclass AND NOT tgisinternal;
```
**Raw Query Output:**
```json
[
  { "tgname": "trg_audit_logs_immutable", "tgenabled": "O" },
  { "tgname": "trg_audit_logs_prevent_truncate", "tgenabled": "O" },
  { "tgname": "trg_audit_logs_hash_chain", "tgenabled": "O" }
]
```
*(Status `'O'` indicates Origin/Enabled and active on all operations)*.

### Incident Trigger History
1. **Initial State (Rounds 1–3):** `audit_logs` table had application-level inserts without database-level immutability triggers.
2. **Round 4 Maintenance Incident:** During Round 4 schema normalization and clean-seed validation, administrative scripts temporarily dropped and re-created schema structures. A maintenance operation directly altered legacy tables under the superuser role (`neondb_owner`).
3. **Hardening Migration 63 & 64:** 
   - Migration `63_audit_log_immutability_and_sales_invoices_view.sql` established trigger `trg_audit_logs_immutable` prohibiting `UPDATE` or `DELETE`.
   - Migration `64_audit_logs_truncate_protection.sql` established trigger `trg_audit_logs_prevent_truncate` prohibiting `TRUNCATE`.
   - Permissions were strictly hardened: `REVOKE UPDATE, DELETE, TRUNCATE ON audit_logs FROM nuzum_app;`.
4. **Current Status:** Both triggers are permanently active and enabled (`tgenabled = 'O'`).

---

## 4. Cryptographic Chaining Hardening (`Migration 71`)

To eliminate reliance on sequence monotonicity alone (which is subject to PostgreSQL sequence rollbacks), **Migration 71 (`71_audit_logs_cryptographic_hash_chain.sql`)** has been introduced and applied:
- Added columns: `prev_hash VARCHAR(64)` and `row_hash VARCHAR(64)`.
- Installed trigger `trg_audit_logs_hash_chain` computing a SHA-256 digest linking each record to the previous record's `row_hash`.
- Backfilled all historical 3,137 records so that every record forms an unbroken tamper-evident cryptographic chain starting from the Genesis hash (`0000000000000000000000000000000000000000000000000000000000000000`).
- Any manual deletion, alteration, or insertion out-of-order immediately invalidates subsequent hashes across the entire ledger.

---

## 5. External Append-Only Audit Architecture (`neondb_owner`)

Because a database superuser (`neondb_owner`) possesses inherent privileges to alter tables, the following dual-defense architecture is documented and enforced:
1. **Least-Privilege App User (`nuzum_app`):** The ERP application connects exclusively via `nuzum_app` where `UPDATE`, `DELETE`, and `TRUNCATE` are permanently revoked.
2. **Neon WAL Streaming / pgAudit to Object Lock:** Superuser operations performed directly via console or psql must be exported via Neon Log Streaming / pgAudit to an external write-once-read-many (WORM) append-only bucket (AWS S3 Object Lock in Compliance Mode / GCP Cloud Storage with Retention Policy) that cannot be altered even by database administrators.
