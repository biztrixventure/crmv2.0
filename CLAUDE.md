# BizTrix CRM v2.0 — Claude Code Guide

## Stack
- **Backend**: Node.js + Express, Supabase (PostgreSQL + Auth + Realtime), JWT auth via Supabase
- **Frontend**: React + Vite, Tailwind CSS (utility classes + CSS variables), React Router v6
- **Notifications**: VAPID Web Push (`web-push` lib) + Supabase Realtime + 30s polling fallback
- **Scheduler**: `callbackScheduler.js` runs every 60s via `setInterval` in the Express process

## Repo Layout
```
backend/
  routes/          # One file per resource (sales, transfers, callbacks, compliance, …)
  utils/           # logger, notificationService, pushService, callbackScheduler, featureGate
  middleware/      # authMiddleware (JWT → req.user), errorHandler
  models/          # helpers.js — hasPermission, isSuperAdmin, getUserCompanies, …
  migrations/      # Sequential SQL files (001_… to 022_…) — apply manually in Supabase
  config/database.js  # supabaseAdmin (service role) + supabaseClient (anon)
frontend/
  src/
    shells/        # One shell per role group (StaffShell, ManagerShell, ComplianceShell, AdminPanel)
    components/    # Shared + role-specific UI (Callbacks/, Closer/, Shared/, UI/, Layout/)
    contexts/      # AuthContext, ThemeContext, FeatureFlagsContext
    hooks/         # useSales, useFormFields, useSaleConfigs, useNotifications, …
    api/client.js  # Axios instance — baseURL = VITE_API_URL || http://localhost:3001/api
```

## Role Hierarchy (highest → lowest)
```
superadmin → readonly_admin → compliance_manager →
company_admin → operations_manager → closer_manager → fronter_manager →
closer → fronter
```
- Roles stored in `custom_roles` table, linked via `user_company_roles`
- `req.user.role` = the `level` field of the user's active custom role
- `isSuperAdmin()` and `hasPermission()` helpers are in `backend/models/helpers.js`
- Superadmin bypasses all permission checks

## Multi-Tenant Architecture
- **Fronter companies** generate leads → create Transfers
- **Closer companies** work leads → create Sales from Transfers
- Companies linked via `company_links` table (`fronter_company_id ↔ closer_company_id`)
- Each user belongs to one or more companies via `user_company_roles`
- `req.user.company_id` = their primary company from JWT metadata

## Authentication
- Supabase Auth — JWT tokens, refresh handled client-side
- `authMiddleware` in Express validates JWT, populates `req.user.{id, email, role, company_id}`
- Superadmin role stamped into `app_metadata.role` on startup via `syncSuperadminMetadata()`
- Frontend: `AuthContext` exposes `user`, `hasPermission(key)`, `login`, `logout`, `updateUser`

## Feature Flags
- Two tables: `feature_flags` (catalog with `default_enabled`) + `company_feature_flags` (per-company overrides)
- Frontend: `useFeatureFlags()` → `isEnabled(key)` — checks company-specific flags
- Backend gate: `requireFeature('key')` middleware (in `utils/featureGate.js`)
- **Note**: `isEnabled` from `FeatureFlagsContext` is NOT memoized — never put it in `useCallback` deps. Use it at render time only.

## Permissions
- Permissions stored per-role in `role_permissions` table
- `hasPermission(userId, companyId, key)` in `models/helpers.js` for backend
- `hasPermission(key)` from `AuthContext` for frontend
- Special override table: `user_permission_overrides` (per-user grants/denials)

## Shell Routing
```
/dashboard  → role-based redirect to the correct shell
/staff      → StaffShell   (closer, fronter)
/manager    → ManagerShell (manager roles, company_admin, operations_manager, …)
/compliance → ComplianceShell (compliance_manager)
/admin      → AdminPanel   (superadmin, readonly_admin)
```

## Compliance Role
- Can see ALL companies, ALL transfers (read-only), ALL callbacks (read-only), ALL sales (full management)
- Own routes: `GET /api/compliance/{companies,sales,transfers,callbacks,users}`
- Can approve/return/update/delete sales across all companies
- Export: all tabs have CSV export with per-user + date-range filtering

## Dynamic Form Fields
- `form_fields` table — admin-configurable fields for the Transfer and Sale forms
- Special `field_type` values: `sale_plan`, `sale_fronter`, `sale_date`, `sale_status`, `sale_down_payment`, `sale_monthly_payment`, `sale_payment_due_note`, `sale_reference_no`, `sale_client`
- Frontend: `useFormFields()` hook — fetches and caches field config
- `SaleForm.jsx` renders only dynamic fields (no hardcoded sections)

## Callback Timezone Rule
- Always store `callback_at` as UTC ISO string
- `datetime-local` input gives bare local string → convert with `new Date(str).toISOString()` before saving
- `toLocalInputValue(utcIso)` helper in `CallbacksPage.jsx` converts UTC → local for display in input

## Key Patterns

### Backend route guard
```javascript
const superadmin = await isSuperAdmin(userId);
const canDo = superadmin || await hasPermission(userId, companyId, 'permission_key');
if (!canDo) return res.status(403).json({ error: '...' });
```

### Frontend permission gate
```jsx
const canDo = isSuperadmin || hasPermission('permission_key');
// canDo && <button>...</button>
```

### useCallback with filters (safe pattern)
```javascript
// DO: stable primitive deps only
const load = useCallback(async () => { ... }, [page, search, status]);
// DON'T: isEnabled() in deps — it's a new ref every render
```

### CSV download (client-side)
```javascript
downloadCSV(rows, headers, filename)  // defined inline in compliance/manager shells
```

## Database Migrations
Files in `backend/migrations/` — apply in order via Supabase SQL editor.
Current highest: `223_compliance_manager_qa_scoring.sql` — **pending**. 221 and 222 are **applied** (SQL-verified 2026-07-30: post-dates are open 40 / pending_review 0 / cancelled 3). 208 is applied too; the warning that used to sit here was stale.

Accounting + HR (283-290) are **applied** (SQL-verified 2026-08-23: 24 tables, 25 permissions, 365 role grants, 17 triggers, 3 new role_level values). Trigger functions are search_path-pinned.

311 is **applied** (SQL-verified 2026-09-11: trainee enum value present, 6 training_* tables, 3 permissions, 64 role grants). See "Training portal" below.

291 + 292 are **applied** (SQL-verified 2026-08-23). 291 = `transfers.xfer_seq`, uniqueness moved to `(vicidial_vendor_code, created_by, xfer_seq)` so a re-transferred recycled lead creates a NEW transfer instead of overwriting the fronter's earlier one — see "Re-transferred leads" below. 292 = repaired 926 transfers whose customer name had been blanked (originals in `transfers_name_backfill_292`, reversible).

322 is **applied** (SQL-verified 2026-09-21: 3 new `distribution_batches` columns, 4 new `distribution_batch_items` columns, `fn_recall_batch_items` / `fn_expire_batch_assignments` / `app_batch_number_lookup` present; the recall path was exercised inside a rolled-back transaction — 1 named row recalled cascaded to 2, parent row unlocked). See "Lent numbers" below.

### Lent numbers — time limits + take-back (mig 322)
Numbers can be **lent, not given**: an assignment carries a deadline, and when it
passes the numbers leave the holder on their own. The loan lives on
`distribution_batches.expires_at` and is mirrored onto
`distribution_batch_items.assign_expires_at` (the row the assigner has open).
- **A take-back works on the HOLDER's rows, never on the assigner's lock alone.**
  Releasing `assigned_to` without hiding the holder's child row left the fronter
  still dialling numbers that had been handed to somebody else. One SQL function
  does it — `fn_recall_batch_items(item_ids, actor, reason)` — and it walks DOWN
  `parent_item_id`, so anyone the holder passed them to loses them too. Every
  door (`POST /recall`, `/:id/unassign`, `/:id/recall-all`, `/reassign`, the
  expiry job) calls it. Do not write a second one.
- Rows are **hidden (`recalled_at`), never deleted** — the event log and the
  disposition survive. Every list filters `recalled_at IS NULL`
  (`app_batch_items`, `app_batch_status_counts`, `app_batch_scoreboard`,
  `app_batch_roster`, `GET /my-numbers`), so a new query MUST filter it too.
- **Only untouched rows unlock.** A row carrying a real disposition keeps its
  outcome and its holder; `/reassign` skips those and says so in the response.
- `fn_mirror_item_status` no longer mirrors status `'new'` upward: a release is
  not an outcome, and mirroring it reset ancestor rows to "New" while the
  manager below still legitimately held them.
- Batch status gained `'expired'`. The holder's inbox filters to `'active'`, so
  an expired batch simply disappears for them while the sender still sees it in
  Sent / All.
- The job is `utils/batchExpiry.js` → `fn_expire_batch_assignments()`, every 5
  min from `utils/scheduler.js`. No-op for assignments without a deadline, which
  is all of them until someone sets one.
- Report: `POST /distribution-batches/number-lookup` (paste or upload a file →
  who holds each number, whole chain) — manager and up, scoped by
  `app_batch_number_lookup` exactly like the 159 roster. UI is
  `components/Distribution/NumberFinder.jsx`, opened from Batches → Find numbers.
- Deadline UI lives in ONE place: `components/Distribution/ExpiryPicker.jsx`
  (+ `utils/expiry.js` for the countdown wording). `datetime-local` → UTC before
  sending, same rule as `callback_at`.

### A number belongs to its HOLDER, not to a role (2026-10-09, fd5e0bf)
Distribution is role-agnostic by design — `distributionBatches.js`:
"**Recipients can be ANY user regardless of role**". `/recipients` filters on
rank + company only (`roleRank` has `closer: 6`, strictly below every manager),
and `/my-numbers` + `/received` key purely on `sent_to_user_id`. The ONLY thing
that was fronter-only was the screen: `StaffShell` gated Batches on
`isFronter`, so a manager could deal a closer numbers that the closer could
never see. Two closers were already holding **75 live numbers** that way.
- Batches + the floating "My Numbers" launcher are now `isFronter || isCloser`.
  `BatchInbox` needed nothing: `canSend` comes from `SENDER_ROLES`, which
  excludes closer exactly as it excludes fronter, so a closer gets the
  workspace minus the forward/assign controls.
- **The "My Numbers" TAB has no renderer in StaffShell** (grep `'numbers'`:
  the nav entry and the notification deep-link, nothing in the content area),
  so it paints an empty panel. Pre-existing on the fronter side, deliberately
  NOT extended to closers. Fix it or drop it, but do not copy it.
- The two floating launchers coexist: numbers at `bottom-20`, the closer's
  call-checklist at `bottom-4`.

### Unique numbers per agent (mig 323)
Two agents calling one customer is the failure distribution exists to prevent, so
the SAME check runs at every door a number can enter: `phoneHolderMap()` in
`routes/distributionBatches.js`, built on `app_batch_number_lookup`.
- `POST /number-check` — the upload dialog runs it on the parsed file BEFORE the
  batch exists and shows who holds each duplicate; "Upload only the new ones" is
  the default.
- `GET /:id/pool-check` — feeds the assign dialog (counts + who) and the
  workspace (per-row `elsewhere` badge, header total).
- `POST /:id/assign` **filters held numbers by default** (`exclude_held`, opt
  OUT with `false`) and reports `skipped_held`. It is FAIL-OPEN: a broken check
  must never stop a manager dealing numbers.
- Classification, and the two traps in it:
  **`passed_on` ⇒ ignore the row** (the person below is the holder) — and it
  only counts children whose batch is still `active`. 322 forgot that, so a
  number whose child batch was deleted read as held by nobody; mig 323 fixes it.
  **holder == sender and nothing dealt ⇒ POOLED**, not held: not with an agent
  yet, but re-uploading it still duplicates it.
- Baseline when this shipped (2026-09-21): 18,271 live rows, 8,459 numbers with a
  holder, **450 of them held by two or more different people**.

### Re-transferred leads (mig 291)
A VICIdial `lead_id` names a **LEAD, not a transfer EVENT** — the dialer recycles it, so a fronter transferring the same customer again sends the same `vicidial_vendor_code`. Each XFER must get its **own** transfer row so each keeps its own closer disposition; the earlier row is never edited. `a775261` broke this (it reset the old row and merged the incoming payload over its `form_data`, blanking the customer to the literal word "Lead"); fixed in `9b79a16`.
- XFER idempotency keys on **TIME** (`XFER_DEDUP_MS`, 2 min), never on the code — a duplicate webhook lands in seconds, a genuine re-transfer is minutes-to-weeks later. Restoring code-only idempotency silently collapses real transfers.
- A blank from the dialer means "no news", never "clear this field" — `stripBlank()` guards every dialer-sourced patch (~1 XFER in 6 arrives with empty first/last tokens).
- Multiple rows per code are safe because every code lookup already does `.order('created_at',desc).limit(1)`. Verify that before adding a new one.
- No name on the XFER → seeded from the same customer's last named transfer **in the same company**, then from the dialer itself via `enrichFromDialer()` (`lead_field_info`, archive-proof). Historical repair: `POST /api/vicidial/backfill/names` (superadmin, batched + cursor).

### Post-dated sales (mig 083 + 221)
A post-date is a **reminder, not a sale** — the card has not been charged, so it must never be counted as one. Identity is a string match on `closer_disposition` (`/post[\s_-]?date|postdate/i`) defined in **four places that must stay in sync**: `backend/utils/postDate.js`, `frontend/src/utils/dispositions.js`, `fn_stamp_post_date` in mig 221, and `fn_is_post_date()` in mig 332 (Company Reports).
- Use `excludePostDate(q)` from `backend/utils/postDate.js` for any new sales count. It is NULL-safe — the naive `.not('closer_disposition','ilike',…)` evaluates to NULL, not TRUE, for a NULL disposition and silently drops those rows.
- `GET /sales` takes `exclude_post_date=true` (opt-in, so exports and admin tooling still see every row).
- `post_dated_at` / `post_date_converted_at` are trigger-stamped and survive the charge — they drive the compliance `P → S` pill. Do **not** try to derive this from `policy_events`: its `charged` event fires on the scheduler's reminder stamp, not on the charge, and it never writes `post_dated` at all.
- Failed charge → `POST /sales/:id/charge-failed` (reason + new date, re-arms the reminder); history in `post_date_attempts`; reason catalog in `business_config.post_date_fail_reasons`.
- **A PDS counts on the day it is CHARGED, nowhere before (2026-11-15 sweep, migs 353-354).** Charging flips the disposition to "Sale" AND moves `sale_date` to the charge day (69 of 78), so "exclude the current post-date disposition" is the whole rule -- no date logic needed. Holes closed: `stats.js` `/team-trends`, `/user-performance/:id`, `/agent-performance` (Company Performance, Top Agents, Team Performance, User Scorecard), compliance `/companies/:id/report`, the payout tiles (`payout_kpis*` RPCs + paid-flag counts) and the payout WRITE gate (`routes/payouts.js` -- a PDS cannot be marked paid), the QA2 CRM ledger (QA2 "Closed" = dialer dispo `SALE`, so a PDS is Unclosed there too), data-analyzer per-customer counts, the HRMS incentive push, StaffShell's team Sales tab, and the machine API (`/ext/v1/sales` drops PDS unless `include_post_date=true`; every sale carries `is_post_date` + `charge_at`).
- **The timeline**: keying a PDS writes `post_dated`, charging it writes `sold` (mig 353). Before, EVERY PDS wrote `sold` at insert -- 172 rows relabelled (originals in `policy_events_backfill_353`), 72 real `sold` rows added at `post_date_converted_at` (`meta.backfill=353`).
- **`fn_log_policy_event` had recorded no status change since 2026-06-13 (mig 354).** `CASE NEW.status WHEN 'expired' …` -- the `sale_status` enum has no expired/resold/refunded, so every status-changing UPDATE raised 22P02 and `EXCEPTION WHEN OTHERS` swallowed it, discarding every event of that UPDATE. Compare enums as `::text` in a CASE. The approved/submitted/cancelled events lost in that gap are NOT backfilled (`field_audit_log` has every status change if ever needed).
- Not counters, deliberately left alone: lead search, customer profile and the "does this lead already have a sale" checks -- a PDS row still protects its lead. `pages/CloserManagerDashboard.jsx` counts in the browser but nothing routes to it.

### Training portal + trainee role (mig 311)
A trainee is a **fronter who has not been signed off yet** — so promoting one
changes their role and NOTHING else. Every training table keys on `company_id`,
never on the role, and the portal is ONE component
(`frontend/src/components/Training/TrainingPortal.jsx`) mounted by StaffShell,
ManagerShell, ComplianceShell and AdminPanel. The old "My Quizzes" nav item in
the staff/manager shells is now a TAB inside it; `MyQuizzes.jsx` is unchanged and
ComplianceShell still lists it separately.
- `trainee` sits at the **same** hierarchy rung as `fronter` (8 frontend / 6
  backend), not one below — `hasRoleAccess` tests `userLevel <= requiredLevel`,
  so a lower rung locks them out of the `/fronter` route they are routed to.
- Access is the mig 290 **two-door** rule: `training.manage` on the role (seeded
  for fronter_manager and up) OR a superadmin designation naming companies
  (`module_designations`, `module='training'`, User Control Center → Modules).
  Gate every handler with `can()`/`deny()` from `utils/moduleAccess.js` —
  calling `hasPermission` directly makes the designation invisible.
- **Pronunciation is free and must stay free**: `components/Training/useSpeech.js`
  uses the browser Web Speech API (en-US voices only). It is the only free option
  that emits `onboundary`, which is what lights each word in time with the audio.
- Car makes/models are read **live** from `vehicle_makes`/`vehicle_models`;
  `training_terms` holds only manager-added extras and uploaded name lists.
  Copying the catalog would fork it the moment an admin edits the real one.
- `GET /scenarios` strips `is_correct` for non-managers; the verdict comes from
  `POST /scenarios/:id/answer`. No option marked correct ⇒ `graded:false`.
- Files: `backend/routes/training.js`, storage bucket `training-media` (created
  lazily, like `branding.js`).

### QA department (two-tier org — mig 208)
Compliance wires the org chart only (assign companies + agents to a quality **manager**); the manager owns all the work (per-agent methods, task assignment, per-company review-type config), scoped to their companies + team. One company → one manager; one agent → one manager (`qa_manager_companies`, `qa_team_members`). `resolveAgent` (transfer→company attribution) is now deterministic. See memory: qa_two_tier_org, qa_ux_reporting_2026_07, vicidial_agent_attribution.

Notable migrations:
- `007_roles_transfers_compliance.sql` — compliance workflow
- `015_callback_numbers.sql` — callback number tracking
- `020_feature_flags.sql` — global feature catalog
- `021_per_company_feature_flags.sql` — per-company flag overrides
- `079_customer_uuid.sql` — deterministic UUIDv5(normalized_phone) customer identity on `sales`
- `085_customer_uuid_on_transfers.sql` — same customer_uuid on `transfers` (joins leads → policies)
- `086_transfer_assignments.sql` — append-only lead reassignment chain (trigger-fed)
- `087_policy_events.sql` — typed immutable policy lifecycle timeline (trigger-fed)
- `088_vin_active_policy.sql` — one active policy per VIN; `superseded_by` auto-retires the prior policy. **Reverted by 090** (its BEFORE-insert trigger broke multi-row bulk inserts).
- `090_revert_vin_active_enforcement.sql` — drops 088's VIN supersede trigger + `uq_sales_active_vin` index (they 500'd bulk uploads with same-VIN rows in one batch). Keeps the `superseded_by` columns.
- `091_vin_active_reconcile.sql` — re-adds one-active-policy-per-VIN **bulk-safely**: a STATEMENT-level AFTER trigger (`fn_reconcile_vin_active`, transition table + `pg_trigger_depth` guard) that reconciles after each insert/update instead of a per-row BEFORE trigger, plus a NON-unique lookup index. Multi-row bulk inserts with duplicate VINs always succeed; only the newest `closed_won` per VIN stays active.

> **VIN rule lesson:** never enforce one-active-per-VIN with a per-row BEFORE trigger that mutates sibling rows or a partial UNIQUE index — both break multi-row bulk inserts. Use the statement-level reconcile (091).
- `089_compliance_transfer_records_view.sql` — `v_compliance_transfer_records` view: real transfers UNION invisible `refresh` dedup attempts as synthetic rows, so compliance counts/exports reconcile 1:1 with VICIDIAL. `GET /compliance/transfers` reads it by default (falls back to `transfers` if the view is missing)

### Customer / policy data model (085–088)
- **Customer identity** = `customer_uuid` (UUIDv5 of `normalized_phone`), present on both `sales` and `transfers`. No `customers` table — the uuid IS the canonical id. Join lead history to policies on `customer_uuid`.
- **Transfer chain**: `transfer_assignments` logs every `assigned_closer_id` change. Current owner is still `transfers.assigned_closer_id`; the log gives the full A→B→C history.
- **Policy lifecycle**: `policy_events` (sold/submitted/approved/returned/cancelled/superseded/…). Fed by `trg_log_policy_event` on `sales` — never written by route code. Logging triggers swallow errors so they can never block a sale/transfer write.
- **One active policy per VIN**: active = `status='closed_won' AND superseded_by IS NULL`. A new `closed_won` on a VIN auto-stamps the prior policy's `superseded_by` (history kept). `pending_review` is intentionally NOT in the active set (compliance race allowed).
- Post-apply check: `node backend/verify_migrations.js`.

## Environment Variables (backend)
```
SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, SUPABASE_ANON_KEY
SUPERADMIN_EMAIL         # comma-separated, stamped to app_metadata on startup
VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY, VAPID_SUBJECT
PORT                     # default 3001
```

## Git Identity
- Author: Abdul Manan
- Co-author tag: `Co-Authored-By: Claude Sonnet 4.6 <noreply@anthropic.com>`
- Co-author display: `@abdulmanan69`
- Never use `mibrahim` as author name

### Accounting + HR (migs 283-290, applied 2026-08-23)
Two modules, two shells: `/accounting` (chart of accounts, double-entry journal,
invoices, expenses, P&L + balance sheet) and `/hr` (employees, attendance, leave,
payroll, performance reviews). Drafted as 225-232; those numbers were already
taken, so the set is 283-290.

**Access has two doors.** A permission on the role, OR a superadmin DESIGNATION in
`module_designations` saying someone ALSO works as the accountant / HR manager
without changing their role, shell or permissions. Same answer mig 227 gave for
quality managers, for the same reason: the job is done by people who already hold
compliance_manager / company_admin / operations_manager. Gate every handler with
`deny(req, res, companyId, '<perm>')` from `backend/utils/moduleAccess.js` --
calling `hasPermission` directly makes the designation invisible and shuts the
module for exactly the people it was built for. Shells ask `GET /accounting/my-scope`
and `/hr/my-scope` for the same reason. Toggled at User Control Center -> Modules.

**Money is trigger-fed, never route-fed.** Invoice subtotal/tax/total/amount_paid/
status, payroll entry `deduction_total` and run totals, and `hr_leave_balances.used_days`
all move in the database (see mig 284/287/288). Route code writes the child row and
re-reads the parent. Do not "fix" this by computing in a handler -- that is how the
sales denormalized columns drifted (mig 190).

**Journal balance is guarded three times**: the editor disables Post, the route 422s,
and a BEFORE UPDATE trigger raises. Posted entries are immutable -- void writes a
mirror-image reversal, never a delete. Shared primitives in `backend/utils/ledger.js`
work in integer cents.

**Self-service** (`hr.payroll.view_own`, `hr.reviews.participate`, own attendance/leave)
resolves the caller's `hr_employees` row from `(company_id, user_id)` via `selfEmployee()`.
An `employee_id` from the client is never honoured on those paths.

Payroll is MANUAL ENTRY in this phase -- no tax engine. See `TODO(tax)` in
`backend/routes/hr/payroll.js` for the three attach points.

### HR + Accounts overhaul (migs 313-318, applied 2026-09-14)
- **313 change log**: `module_audit_log` (append-only) fed by `fn_module_audit` triggers.
  Actor/reason/source travel as request headers stamped by `contextFetch`
  (`utils/requestContext.js`). A change that needs a reason answers
  `400 {needs_reason:true}`; `api/client.js` asks and resends. New audited tables
  go in `routes/moduleHistory.js` TABLES + `RecordHistory.jsx` TABLE_LABEL.
- **314 people sync**: CRM logins -> `hr_employees` via a `user_company_roles`
  trigger; deactivation opens an `hr_exit_cases` row (never auto-terminates).
- **315 ledger**: post ONLY through `createPostedEntry` / `reverseEntry`
  (`fn_post_journal` / `fn_reverse_journal`), keyed (company, source_type,
  source_id, source_event) -- idempotent. Posted entries are immutable; a
  correction is a reversal. Accounts per event = `POSTING_EVENTS` defaults,
  overridden per company in `accounting_posting_rules`; foreign amounts need an
  `fx_rates` row (never guessed).
- **316 attendance**: `fn_hr_attendance_sync` turns dialer calls (`qa2_call`)
  into SHIFT days (12:00->12:00 local; a 20:00->05:00 shift is one day).
  `hr_attendance.source` dialer/leave/holiday = the sync may rewrite;
  manual/self = never. Lateness only once a company sets `shift_start`.
  Absent only for people who dialed on >= `regular_days` of the last 30.
  Hourly job in `utils/scheduler.js`; rules in `hr_settings.rules.attendance`.
- **317 sales into the books**: `utils/revenueSync.js`, desired-state, OFF per
  company until switched on (Accounts -> Sales); rate cards in `revenue_rates`.
  A sale it cannot price is left alone, never reversed.
- **318**: commission plans SUGGEST pay (HR applies per run); receipts live in
  the PRIVATE `expense-receipts` bucket, shown by 2-minute signed links.
- Every HR/Accounts CSV goes through `utils/moduleExport.js` (egress log).

### Connected dialers — CallTools and anything else (mig 320, APPLIED 2026-09-21)
Live CallTools tenant: `https://east-3.calltools.io`, DRF API at `/api/`, auth `Authorization: Token <key>`
(auth.type `token`). Real endpoints: `contactcalls` (needs `?uuid=` or `?contact_id=`), `calldispositions`
(**3428 = "XFER Transfered"** — the transfer dispo), `users`, `campaigns`, `queues`, `automations`,
`actions`, `httprequests`, `connectorbuttons`. Automations fire an **HTTP Request** action (url,
Get/Post, headers, JSON body) with merge fields `{{%locals[contact][first_name]}}` /
`{{%locals[call][...]}}`; connector buttons use `{first_name}`-style tokens and already push leads
into VICIdial (`add_lead`). Account row + webhook token live in `dialer_accounts` — never in the repo.
"The dialer" is a ROW now (`dialer_accounts`), not a hardcoded product. One public URL per
account: `POST /api/dialer/hook/<webhook_token>`. VICIdial is untouched — it keeps `/api/vicidial/*`
and `VICIDIAL_INGEST_TOKEN`. Operator guide: `docs/DIALER_INTEGRATION.md`.
- **The engine is never duplicated.** `utils/dialers/bridge.js` runs the EXISTING
  `fronterXferHandler` / `closerDispoHandler` (exported from `routes/vicidial.js`) in-process with a
  synthetic req/res, plus the QA2 ingest hook. The 2-min dedup window, xfer_seq (291), stripBlank,
  the closer-side guard and the queued-dispo reconcile are therefore the same code for every dialer.
  Never write a second ingest path for a new dialer.
- **The payload SHAPE is configuration**, not code: `dialer_accounts.field_map` interpreted by
  `utils/dialers/mapping.js` (paths, fallback lists, templates, transforms). Add a dialer by adding a
  preset in `providers.js` — or by mapping it in the UI from a real payload. Admin → Dialers →
  Mapping reads `dialer_webhook_events` and lets you click the keys the dialer actually sent.
- **The XFER gate moved per account**: `settings.xfer_dispos`. The bridge decides and states the
  verdict via `req.__dialerXfer`; `vicidial_config.field_map.xfer_dispos` still rules the VICIdial path.
- Agents: VICIdial keeps `user_profiles.vicidial_agent_ids`; every other dialer maps in
  `dialer_agent_links` (`resolveAgent(agentId, {accountId})` falls back to it). A link naming a company
  outranks the role order.
- **A webhook answers 200 even when it cannot use the event** — a 4xx/5xx makes the dialer retry
  forever. Only an unknown token (404) and a failed signature (401) are refused. `?dry=1` maps + logs
  and writes nothing.
- A bare lead id gets the account's `prefix` (88421 → CT88421) — without it two dialers numbering
  leads from 1 collide on one transfer, the same failure 291/boxForCode exist to prevent.
- Recordings: a URL in the payload is attached at ingest; otherwise `qa2RecordingPoller` asks the
  provider API by `dialer_call_id`. Provider clips sit under `box_id='<provider>:<id8>'` so
  `uq_qa2_call_recording` still means one clip per call. `qaMedia` adds the account's token
  server-side — never the browser.
- Every new column is deploy-order safe (insert/select retries without the `dialer_*` columns), so the
  backend can ship before 320 is applied.
- **A TRANSFER IS NAMED BY ITS LEAD CODE, OR FAILING THAT BY THE CALL.** `xferCode()`
  in `routes/vicidial.js`. Both CallTools automations send the CONTACT id as the
  code, so a call with no contact record (manual dial, inbound) arrives with
  `code: null` — and the handler used to 400, silently, because the webhook
  answers 200 either way. Measured 2026-09-22: 5 of the last 20 live XFERs
  vanished that way; the fronter pressed transfer and got no card, no bell, no
  push. Now the dialer's own per-call id stands in (`CALL-<16>`; no box claims
  that prefix, so nothing tries to resolve it as a lead).
- **Code-less idempotency keys on PHONE + fronter**, not on the code it does not
  have. CallTools reports one transfer twice (button press AND disposition); with
  a contact they share the contact id and collapse, without one they would each
  name the call differently and credit the fronter twice.
- **A BUTTON PRESS IS A TRANSFER SIGNAL, and it gets the same per-account allow
  list as a disposition**: `settings.xfer_buttons`, applied in
  `resolveEventType`. CallTools has six connector buttons and only two are
  transfers — "Zillow" and "Google Maps" open a web page. An unlisted button is
  demoted to `'call'` (logged for QA, never a transfer), which is the guard the
  3,077 stale VICIdial cards exist to justify. This gate is what makes the
  dialer-side binding non-safety-critical.
- The connector-button automation (514) was ACTIVE but had never fired: 18 real
  presses of button 942, zero webhooks. Its condition compared
  `{{%locals[connectorbuttonevent][connector_button]}}` to the integer 942, and
  CallTools renders related fields as reprs (`"AppUser object (uuid)"` — the same
  thing `unwrap` exists for), so it could never be true. 501 (the disposition
  automation) was carrying the whole integration alone.
- `press_id` (the connector-button event's own id) names a contact-less press.
  It is deliberately NOT sent as `call_id`: the call a press belongs to is the
  PREVIOUS call in CallTools, which had QA scoring the wrong recording. About
  21% of presses have no contact record, so without it one press in five is
  lost.

### Where a record came from (migs 325-327, applied 2026-09-22)
With two dialers, "which one sent this?" is the first question asked of any odd
record, so EVERY transfer and EVERY sale carries the answer on the row.
- **The origin is stamped ON the row, never joined.** `transfers.dialer_box` and
  `sales.{dialer_provider,dialer_account_id,dialer_box}`, trigger-fed by
  `fn_sale_stamp_dialer` (from the sale's transfer) and `fn_transfer_stamp_box`.
  The question people ask is "how many of this month's sales came from each
  dialer", and grouping through an embedded resource filters one page in the
  browser instead of the table in the database.
- **No dialer fingerprint means NO dialer.** A sale with no vendor code, no
  agent and no account was typed into the CRM — it is `NULL` (shown as
  "Manual"), not VICIdial. The first backfill credited VICIdial with 5,868
  hand-typed sales before this rule went in.
- `dialer_box` is one level finer than the provider: the vendor-code prefix for
  VICIdial (WTI / TMC / ETC / INB / OAT) and the connected account's own name
  otherwise. It is the useful label — "VICIdial" says nothing when every row is.
- **A view does not inherit ALTER TABLE.** `v_compliance_transfer_records` names
  its columns, so 326 had to recreate it (same trap as 321). Adding a dialer
  column anywhere means checking that view, or the compliance tab filters on a
  column that is not there: 42703 -> 500 -> blank tab.
- The filter tick-list comes from `app_dialer_boxes` (mig 327 — the boxes
  actually ON rows, with counts), NOT from the dialerBoxes.js config and not
  from `fn_dialer_box`'s prefix list. Both of those omit OAT and INB, which have
  no live box but do have transfers. Served by `GET /api/dialers/labels`
  (5-min cache) and rendered by `components/Shared/DialerBadge.jsx`.
- One component renders the tag everywhere. It distinguishes **null from
  undefined**: an explicit null is "Manual", an ABSENT field means the row was
  not fetched with it and the badge renders nothing. Named selects are the
  recurring trap here — `/vicidial/pending` and the four QA2 lists each had to
  be widened by hand.

### Company Reports -- per-agent performance (migs 332-334, applied 2026-09-30)
One screen, `components/Reports/CompanyReports.jsx`, mounted by ReportsPanel
(manager + staff "Reports"), ComplianceShell ("Agent Reports") and AdminPanel
("Company Reports", company picker + All companies). API `/api/company-reports`
(`routes/companyReports.js`); ALL counting is ONE SQL call,
`app_company_agent_report(company, from, to, hide_resells)` (+
`app_company_report_overview` for All companies), service-role only. It replaced
`GET /stats/leaderboards` (40k rows paged into Node) -- do not bring that back.
- **Scope flips with company_type.** Every sale and transfer is filed under the
  FRONTER company (verified 2026-09-29: 7,966 of 7,966 sales). A closer company is
  therefore scoped by its ROSTER (`closer_id` / `assigned_closer_id` among ALL its
  members, active or not); a fronter company by `company_id`.
- **Access**, decided in ONE place, `resolveScope()`: a report permission on the
  role (`view_company_reports` / `view_fronter_stats` / `view_closer_stats` /
  `view_reports`) for companies the user is a member of; superadmin +
  compliance_manager: any company; readonly_admin: governance companies. THEN the
  person's switches (mig 333, `user_report_access`, set in User Control Center ->
  Reports): `can_view` ON/OFF beats the role both ways (OFF also closes it for
  compliance/readonly; superadmin is never overridden), `company_ids` hands one
  person exactly those companies, `show_amounts` shows/hides money IN THE REPORTS
  ONLY (view_financial_data elsewhere is untouched). NULL = role decides. Asking
  for another company is a 403 -- never a silent fallback. The shells ask
  `GET /company-reports/scope` via `hooks/useReportAccess.js` (the token cannot
  know a per-person switch). 332's `tool_company_reports` flag was DELETED by 333.
- **Who can see = `GET /company-reports/access`** (superadmin; "Who can see" button
  on the report). Its answer and UCC -> Reports both come from the pure
  `effectiveAccess()` in `utils/companyReport.js` -- keep it in step with
  resolveScope/canSeeMoney.
- **All companies** (anyone with 2+ companies): company comparison bars + table,
  and ONE agent ladder across companies (`buildOverview().agents`), fronters and
  closers ranked separately (same sale seen from both ends).
- **RANKING IS BY SALES COUNT, never money by default** (mig 334). The number of
  sales is what an agent and a company are judged on; money is a later option.
  `EARNER_METRICS` (backend `utils/companyReport.js`, mirrored in
  `config/companyReportMetrics.js`) lists `sold`, `active` first and the money
  metrics after; default `sold`. A superadmin may still pick a money metric in
  Settings; `rankMetric()` drops it back to `sold` for any viewer without amounts
  (a money ORDER leaks money). Every surface leads with sales: leader card, company
  cards, comparison bars, ladder columns -- keep money to the right / last.
- **Opens on THIS MONTH** (1st of the month -> today, US Eastern), in the UI
  (`getPresetRange('month')`) and in `parseRange()`'s fallback -- not a rolling
  30 days. A month is how the floor is run and paid.
- **All companies = one KPI card per company** (`OverviewView.jsx` `CompanyCard`):
  sales first, still active, stick rate, conversion, transfers, agents, callbacks,
  QA, then post-dates and (last) money, then a TOP PERFORMER and a RUNNER-UP block
  (`Performer`) with each one's sales count, still-active, transfers, conversion
  and how far the runner-up is behind (`buildOverview().companies[].top_agents`).
- **Definitions.** SOLD = non-post-date sale in the range, whatever happened
  later; ACTIVE = still closed_won; STICK RATE = active / sold (most sales cancel
  ~day 60). CONVERSION is transfer-cohort (transfers in range that have a sale,
  any date). Money = `down_payment` (USD even though `companies.currency` says
  PKR); "Est. collected" = DP + monthly x whole months live (an ESTIMATE, no
  ledger). Days are US Eastern; `sale_date` as stored. QA = QA2 (`qa2_evaluation`,
  submitted, not superseded/voided, `subject_role` = the report's side).
- **Placeholders + unattributed.** `business_config reports.company.placeholder_users`
  (seeded with the Onyx placeholder, 289 sales) stay in totals, are labelled, and
  are NEVER ranked / top earner / best partner. A sale with no fronter is one
  "Unattributed" row, never zero for someone. Sales re-credited to a fronter on a
  transfer someone else created count as `recredited`, not conversion.
- **Per-viewer rules live in `utils/companyReport.js` (pure, tested):** no
  `view_financial_data` -> every amount AND every money ranking removed (rank by
  sales); agent-level viewer -> QA only if `qa.agent_scores` allows.
- **Dynamic by design.** Columns = `frontend/src/config/companyReportMetrics.js`
  (ONE catalog feeds table, column chooser, Compare, CSV, Settings). A new metric =
  one catalog entry (+ the field in the SQL if it is new data). Superadmin
  Settings (gear) edit `reports.company` globally or per company: placeholders,
  top-earner metric, best-partner minimum sample, hidden metrics, inactive rows.
- CSV goes through `auditedCSV('company_reports', ...)` (egress log + daily cap).
- Known data issue it surfaces: 1-Vertex (closer co) holds 2,285 July-Aug VICIdial
  "transfers" created under the closer company -- mis-attributed dialer rows, not
  fixed here.

### Knowledge base + training are per COMPANY (mig 331, applied 2026-09-26)
Scripts / rebuttals / FAQs had **no `company_id`** -- every row was estate-wide --
and **no role held `manage_faqs`**, so only a superadmin and compliance (both
hardcoded) could write the book every floor reads.
- `company_id` NULL still means **shared with every company**, which is what every
  pre-331 row is. Only estate-wide authority (superadmin / compliance) may edit a
  shared row; a company's manager adds their own instead. One place decides all of
  this: `backend/utils/knowledgeBase.js` (`scopeRead` / `writeCompany` / `guardRow`
  / `readCompanyFilter`), used by BOTH `routes/scripts.js` and `routes/faqs.js` --
  they each had their own copy of `canManage` before, so a rule fixed in one stayed
  broken in the other. Tests: `utils/knowledgeBase.test.js`.
- **A TEAM LEAD may write, and no permission says so.** A lead is
  `teams.lead_user_id`, not a role, so the token can never carry it: the shells ask
  `GET /scripts/my-access` (and `/faqs/my-access`), which is the same answer the
  write endpoints enforce. That is why StaffShell can show the editor at all.
- `manage_faqs` is now seeded for fronter_manager / closer_manager /
  operations_manager / company_admin; `training.manage` gained closer_manager
  (mig 311 had seeded everyone else).
- **Training reads take `?company_id=all`** (superadmin only -> `listCompany` in
  `routes/training.js`; `admin:true` + no company = every row). The portal opens on
  All companies for an admin and tags each row with its owner (`CompanyTag`).
  MANAGING still needs one company: a document has to belong somewhere, so the
  Manage tab refuses "all" rather than filing an upload under the first company.

### QA2 recordings — the right clip, or none (mig 328, applied 2026-09-23)
**A DIALER'S CLOCK IS NOT UTC AND NEVER SAYS SO.** `recording_lookup` returns a
naive wall clock in the BOX's zone (`2026-09-18 17:39:50`), and so does every
recording file name. `qa2_call.call_at` is a real UTC instant. Subtracting one
from the other carried the box's whole UTC offset as error — four hours — and
with no cap on how far a match could be, the least-badly-wrong clip won. The
clips on a lead came out ROTATED among its calls. Measured 2026-09-23 before the
fix: **11,091 of 54,423 attached recordings (1 in 5) were more than 30 minutes
from their own call.**
- Convert with `utils/dialerTime.js` (`naiveToUtcMs`, `clipDistanceMs`) using
  `vicidial_boxes.tz` (IANA, default `America/New_York`). NOT a fixed offset:
  Eastern is -4 in September and -5 in December, so a constant is correct until
  the first Sunday in November and then wrong for six weeks.
- A clip is scored against **both its start and its end**, because `call_at` is
  not one thing: an `ingest` row is stamped at the DISPOSITION (call end), a
  `crm_day` row carries the transfer's own time (nearer the start).
- **Distance limits, and they are the point.** 30 min for the row's own agent,
  90 s for any other agent — past that the nearest clip is the customer's NEXT
  call, and one lead holds both transfer legs plus every redial. No audio beats
  another conversation. `rankClips` in `utils/qa2RecordingPoller.js`.
- **Never overwrite `talk_sec` with the clip's duration.** That destroyed the
  only signal a mis-pick left behind — the row agreed with its own wrong audio.
- The reviewer can override: `GET /qa2/calls/:id/recordings` lists every clip on
  the lead (ranked by the same rule, flagged `is_current` / `same_agent` /
  `held_by` / `rank:null` for outside-window), `POST /qa2/calls/:id/recording`
  sets one. A manual pick parks `recording_attempts` at 99 so the poller never
  re-picks it, and releases the clip from whichever row held it. UI is
  `ClipPicker` in `components/QA2/ReviewScreen.jsx`, shown on the missing state
  too — that is exactly when it is needed.
- Audit a box for mis-picks in SQL from the file name, no dialer needed:
  `to_timestamp(substring(recording_location from '(\d{8}-\d{6})_') …)::timestamp
  AT TIME ZONE 'America/New_York'` vs `call_at`. Cast to `timestamp` FIRST —
  `to_timestamp()` already returns timestamptz in the session zone, and
  `AT TIME ZONE` on that converts the wrong way (it reported 100% wrong).
- `wti_flexo` is retired: one day, 10 calls, host gone. It shared the WTI prefix
  with `wavetechpk`, so every WTI lookup disambiguated between two boxes.

### A CONNECTED DIALER DISPOSES A TRANSFER MID-CALL (fixed 2026-10-07, 61953b2)
Same symptom as 328, different cause, so the 328 fix did not cover it. Reported
as one number ("6467345770 transfer call miss"); it was **51 of the 53 CallTools
TRA rows filled by the contact-route fallback**, 42 already evaluated.
- The XFER webhook for contact 38381440 fired at **21:42:29 on a call running
  21:29:25 → 21:44:04**. The first poll therefore asks for a clip that cannot
  exist yet, `recordingForCall` returns no URL, and the fallback scored by
  distance from each call's **start** — putting the 21:40:30 leg forwarded TO
  THE CLOSER (119 s) ahead of the real call (184 s). `recording_state='found'`
  then took the row out of the retry queue permanently.
- **"No clip yet" is a WAIT, not a miss.** `recordingForCall` already tells a
  call it cannot find from one it found with no clip on it; only the first
  justifies a fallback. `CLIP_GRACE_MS` (15 min past hangup) holds the fallback
  back, then releases it so a never-recorded call still ends as `missing`.
- `pickContactCall` (`utils/dialers/calltools.js`): own call id wins outright;
  else the call whose span **contains** `call_at`, **longest first** (the
  agent's conversation encloses the forwarded leg, not the reverse); else
  start-AND-end distance capped at 30 min. **A zero-length clip is never a
  candidate** — CallTools writes a 0 s `internal` leg sharing the real leg's
  file id.
- **A zero is a missing duration, not a measured one.** That 0 s leg stamped
  `talk_sec = 0`, after which `== null` was false forever and the true 879 s
  never landed. Treat 0 as missing ONLY where the number comes off the CALL
  record; the VICIdial paths keep the null-only guard, per 328.
- **The audit**: on a provider row `recording_id` should equal
  `dialer_call_id`; anything else came from the fallback and is suspect. 296 of
  298 now match — the 2 that do not are a call with no recording and a
  code-less button press.

### The client portal picker (mig 341, applied 2026-10-09)
"Clients this login can see" (Chat Control → Client Portal) is fed by
`GET /portal/admin/sale-clients`, and it did NOT read the catalogue clients are
added to. Clients & Plans writes `sale_configs` (type='client'); the endpoint
read only `form_fields.options` for `sale_client` (**NULL** in this estate, so
it contributed nothing) and distinct `sales.client_name`. A new client was
therefore unofferable **until its first sale existed** — which is exactly when
its portal login gets set up.
- **A list built from `sales` cannot contain a client that has none.** The
  catalogue is now source 1. Hidden `sale_configs` rows are skipped (that is
  how a retired client leaves the pickers) but still arrive via sales, so an
  existing login keeps working.
- **`.limit(8000)` to find 9 distinct names**, on a table that reached 8,122
  rows. It had started truncating with no ORDER BY, so a client could silently
  vanish as the table grew. Mig 341 = `app_sale_client_names`
  (`SELECT DISTINCT`, service_role only): 9 rows instead of 8,122, correct and
  cheaper. The old scan remains as a deploy-order fallback, newest-first.
- **THE SPELLING ON SALES WINS.** The scope filter is exact and case-sensitive
  (`clients.includes(sale.client_name)` in `portal.js`), and the catalogue has
  drifted: `James MTM` (catalogue, 0 sales) vs `James Mtm` (1,006 sales). A
  catalogue name is offered only when no sales spelling matches it
  case-insensitively, or the picker invites you to scope a login to nothing.
  Two spellings that BOTH appear on sales are both kept — `Moxy Mtm` (351) and
  `Moxy MTM` (126) are two real values, and hiding one hides those sales.
- Known data drift to clean up by hand (not touched — re-spelling a row moves
  which client owns a sale): Moxy Mtm/Moxy MTM, Steve Mtm/Steve MTM,
  James Mtm, James Vsc.

### A manager hears the call a review was scored on (2026-10-09, ed046de)
Scorecards printed every answer but no audio, so "Fail, 62%" could not be told
apart from bad marking. Clicking a number in `ReportsTab.jsx` opens
`ReviewDrawer`: player, call context, every question + answer + points +
comment, then the notes.
- **LISTENING FOLLOWS THE REPORTING SCOPE; SCORING FOLLOWS THE OPERATIONAL
  ONE.** The ticket route is `POST /qa2/reports/scorecards/:evaluationId/
  recording-ticket` in `qa2Reports.js`, behind the same `requireViewer` door
  and re-fetching the evaluation under the same `scopedCompanyIds` /
  `scopedMethodIds` filters the report applied. `/calls/:id/recording-ticket`
  CANNOT serve this: it authorises via `canSeeCall` (the operational scope),
  which is EMPTY for a compliance_manager who has not been toggled — they would
  get a full sheet and a 403 on every play button. Widening `canSeeCall` would
  have handed them claim + score as well.
- Keyed on the EVALUATION, not the call: it proves the caller is listening to a
  review their own report contains.
- **Reuse the reviewer's player, never write a second one.** `AudioPlayer` is a
  named export of `ReviewScreen.jsx`; `ticketUrl` (a PLAIN STRING — an object
  prop is a new ref each render and the load effect depends on it) and
  `readOnly` both default to existing behaviour. `readOnly` hides the clip
  picker: re-pointing audio from a report would change what an already
  SUBMITTED review refers to.
- **Speed is the caches, not new code**: IndexedDB per browser (`audioCache.js`)
  + `qaMedia`'s 30-min LRU byte cache with shared in-flight fetches and real 206
  ranges. Opening the drawer runs NO query — every field is already on the
  report row.
- **`box_id` + `recording_id` must be on the row.** `clipKey(box, rec)`
  collapses to `'?|?'` without them, so sending only `call_id` makes every clip
  share one cache entry and play the previous call's audio.
- **No `qa2_listen_log` write.** That table answers "did the REVIEWER listen
  before scoring"; logging a manager's audit listening there corrupts the only
  metric it exists for. (Nothing writes it yet at all — the reviewer column
  reads zero.)

### A manager reviews calls too (2026-10-10, 0c25ccc)
**Everything already accepted a manager as a reviewer except the way in.**
`qa2Evaluations`'s `requireScope` admits `managerAccess` and every ownership
check carries `|| scope.managerAccess`; `/pool` is scoped by
`operationalCompanyIds` with methods `'all'`; `/assignments/:id/claim` adds no
gate; and `qa_manager` already holds `qa2.view_queue` + `qa2.score`, so My
Queue and Pool were already on their nav. The block was `loadTeam()` in
`qa2Assign.js`: it reads `qa2_team_member WHERE manager_id = me`, a manager is
not in their own team, so they never appeared in the allocation matrix and
`/bulk` answered `not_on_your_team`. The one qa_manager had 0 assignments and
0 evaluations ever.
- The caller is appended to the workbench roster as `"<name> (me)"`.
  **`/bulk` needed no change**: `method_ids` = every active method (what
  `operationalMethodIds: 'all'` already means) and `company_ids: []`, which
  `/bulk` already treats as "unrestricted within this manager's companies".
- `roleRank` is deliberately NOT consulted — this is picking work UP, not
  assigning it down, so "strictly lower rank" has nothing to say.
- Skipped when the caller is already on the roster (a superadmin's fallback
  list is every agent). A manager with no team now sees themselves instead of
  the "No agents on your team yet" dead end.

### The writing sits under the marking (2026-10-10, 0c25ccc → cfacc47)
`Comments`, `Additional Comments` and `Reason of rejection` carry **no
section**, so they landed in the "Other" bucket among the scorecard panels,
and the overall-notes box was a separate panel in the left column. They are
now ONE "Comments" panel at the END of the scoring column: overall notes, then
those free-text questions, directly below the questions they refer to.
- Tried the left column first (`0c25ccc`) and it was wrong: the scoring column
  ends higher than the left one, so the whole right side went blank on a wide
  screen while the boxes read as a second narrow stack under the player.
  `cfacc47` moved them into that empty space.
- **Only SECTION-LESS text questions move.** A text box a form puts INSIDE a
  scored section explains that section; pulling it out would strand it.
- `isTextParam` is defined ONCE and used by both `ParameterInput` and the
  mover, so the two cannot disagree when an input type is added.
- Position only: same `ParameterInput`, same `setAnswer`, same payload, so
  scoring, autosave and the Scorecards report are untouched.
- On the current versions this is TRA v6 (`Comments`, `Reason of rejection`)
  and Unclosed v6 (`Additional Comments`) — all three section-less.

### QA2 Unclosed outcomes + comments (migs 335-336, applied 2026-10-02)
The Unclosed scorecard (`qa2_method.code='unclosed_closer'`) is on **version 4**:
`call_outcome` (choice, role `outcome`) holds the QA team's 41 outcomes (336 added
Callback Date + Wrong Dispo the same clone-and-publish way), and a new
`additional_comments` (text, role `info`, never scored, never required) is last.
- v2 had scored reviews, so it was LOCKED; 335 cloned v2 -> v3 the way the
  builder's "Edit as new version" does (lineage_id carried forward, so reports
  keep ONE column per question) and published it. Never edit a version with
  submitted reviews in place.
- **An option's VALUE is what an answer stores.** v2's lone outcome had value ''
  ("Cx was NI"), so picking it recorded a blank. `optionValue()` in
  `routes/qa2Forms.js` now derives a slug from the label when the builder leaves
  the value empty (tested in `qa2Forms.loss.test.js`).
- **A reopened DRAFT follows the current scorecard** (`upgradeStaleDraft` in
  `routes/qa2Evaluations.js`): answers move to the same question by lineage_id,
  answers to dropped questions stay on the row unshown. Without it, old v1
  Unclosed drafts reopened showing v1's yes/no "Wrong Dispo" and no Call Outcome
  (2026-10-02). Submitted reviews never move. The Review screen now also READS
  BACK a resumed draft's saved answers -- it used to open every draft blank.
- **Review save/submit speed** (2026-10-03): submit is ONE request carrying the
  final answers + notes (was save-then-submit, ~20 sequential round trips). All
  answers go in one upsert (`saveAnswers`); the scorecard definition is cached
  60s (`loadDefinition`, ns `qa2_def`, invalidated by qa2Forms PUT/publish); the
  QA2 scope is cached 30s per user+role (`qa2ScopeResolver`, ns `qa2_scope`).
  Player has Jump -10/-5/-2/+2/+5/+10s.
- Scorecards report: `role` `outcome` (like `info`) is never flagged red, and
  `totals.outcomes` counts each outcome across the rows shown -- rendered as the
  "Call Outcome" breakdown above the sheet in `ReportsTab.jsx`. Text questions
  render as a full-width box in `ReviewScreen.jsx`.

### Unclosed: one row per transfer, Wrong Dispo, manual verdict (migs 339-340, applied 2026-10-07)
**ONE CLOSER REVIEW ROW PER TRANSFER, PER METHOD** -- the closer-leg twin of 298.
A closer who MANUALLY DIALS a customer made its own ingest row instead of landing
on the transfer already there, so Unclosed listed far more records than there
were transfers. Measured over 14 days: `crm_day` 1,168 rows / 1,162 transfers
(~1:1, correct) vs `ingest` 2,477 / 1,450 -- 476 extra on a transfer that already
had a row, plus 551 carrying none.
- 339 adds the fronter pair's two clauses to `app_qa2_duplicate_starved()` for
  `leg='closer'`, **scoped by `method_id`, which the fronter clauses do not need
  to be**: the fronter leg only holds TRA, but the closer leg holds Closed AND
  Unclosed and **17 transfers legitimately hold one of each**. Deduping on
  (transfer, leg) alone would park one of those two at random and quietly damage
  the Closed scorecard. Same method, or leave it.
- Parking is `qa_relevant=false`, never a delete -- row, audio and disposition all
  survive, and anything started/scored/evaluated is excluded by the function's
  tail (42 of 488 matches were protected that way on the first run). The parked
  call's clip is still reachable from the surviving row through the Review
  screen's clip picker (mig 328).
- **Do not set `qa_relevant=false` by hand without first clearing the pending
  assignments.** `windowed` requires `qa_relevant IS TRUE`, so parking a row
  first makes the function stop returning it and the scheduler can never clean
  up its assignment. `parkDuplicateStarvedCalls` deletes then updates, in that
  order, hourly -- let it do both.
- 340 publishes Unclosed **v6**: `wrong_dispo` (Yes/No) and `final_status`
  (Pass/Fail). v4 had 117 submitted reviews and a scored version is immutable.
- **Wrong Dispo is `choice`, NOT `yes_no`.** v1 already had a `yes_no` Wrong Dispo
  and it never appeared in any report, because the Scorecards outcome breakdown
  aggregates `role='outcome' AND input_type='choice'` (qa2Reports.js) and the
  frontend maps one Panel per outcome question. As a choice it counts itself. It
  keeps v1's lineage_id and v1's `Y`/`N` values so the seven historical answers
  thread onto the new column instead of reading as a second question.
- **Manual pass/fail needed no code**: a `verdict` parameter's mere presence hands
  `result` to the reviewer (mig 242). It was badly needed -- every one of the 128
  submitted Unclosed reviews had scored FAIL, because threshold 90 against scale
  scoring can never pass. Caveat: an unanswered verdict leaves `result` NULL
  (TRA runs ~1.6% that way), so the reviewer must actually pick.
- `call_outcome` still carries its own "Wrong Dispo" OPTION from 336 -- now
  redundant beside the dedicated question, and left in place deliberately: removing
  an option from a published version needs another clone-and-publish.

### A SPIFF counted nothing because the DEFAULT said Manual (mig 343, applied 2026-10-13)
`spiff_campaigns.metric_source` decides where a score comes from: `manual`
reads hand-typed `spiff_entries`, and only an auto source (`sales` /
`transfers` / `revenue`) goes through `spiffMetrics.getProgress`, which
computes LIVE from the real tables. SpiffManager's new-campaign form opened on
**`manual`**, so a spiff created without touching the Source dropdown ran its
whole window on an empty leaderboard while the targeted agents really were
closing sales.
- Measured 2026-10-13: of **9** campaigns ever created, **6 were manual and
  every one finished with ZERO entries**. The only three that ever scored are
  the three where someone happened to change that field. 343 repaired the six
  — **82 sales** had gone uncredited (Weekly Deal for July alone was 52).
- **The default is now `sales`**, and picking Manual shows a red callout. The
  old grey 11px hint already warned and six campaigns still ran empty.
- **An auto campaign writes NO `spiff_entries`** — 0 rows there is correct for
  it, not a symptom. Progress is recomputed per request (60 s in-process
  cache), so flipping `metric_source` fills a past window retroactively.
- Credit goes to the **closer AND the fronter** (`fronter_id`, else the linked
  transfer's `created_by`), windowed on `sale_date` converted to ET — not
  `created_at`, which is the bulk-upload day. Post-dates excluded.
- Repairs like this go **BY ID, never by rule**: "convert every manual campaign
  with no entries" would, on a later re-run, convert one somebody deliberately
  created as manual and had not scored yet.

### A REFUSED SALE HAS TO SAY WHY (2026-11-04, 340eabb)
A closer's console: `POST /api/sales` -> **409, three times, one submit**. The
server was right and specific; the closer saw nothing and pressed Submit again.
- `SaleModal` is `fixed inset-0 z-50`. StaffShell set `saleError` correctly and
  rendered it in the My Sales tab body — UNDER the overlay, and inside
  `{activeTab === 'sales' && isCloser && …}`, so for a closer who opened the form
  from a lead card or the dialer queue the component holding the message was not
  even mounted. **Setting error state is not showing it: check what is on top of
  it and whether its container is mounted.**
- The thrown-away part is the useful part. `POST /sales` has three 409s, each
  actionable: `REF_COLLISION` (names the sale already using that Reference No,
  with customer + date), `DUP_FINGERPRINT` (same vehicle + client + sale_date on
  this transfer -> use the Resell flow), `CANCEL_COOLDOWN` (cancelled within N
  days -> Resell flow).
- Shown twice now, each where it is strongest: a **banner at the top of the modal
  body** carrying the whole sentence (prop `error`, defaults to `''`, so other
  callers are untouched; `openSaleModal` already cleared the state so a reopened
  modal cannot show a stale reason), and **`toast.error` at the click**, because a
  closer at the bottom of a long form must be told NOW.
- No guard was weakened — a duplicate ref and a double-keyed deal must still be
  refused. Forensics while diagnosing: `disposition_actions` logs a
  `'Blocked: cancel-cooldown'` row per cooldown refusal, so that 409 is checkable
  after the fact (zero in 7 days, so it was one of the other two).

### THE BELL WAS LIVE, THE LIST WAS NOT (2026-11-01, c3866c7)
"A closer completes a sale, the notification reaches the destination but it does
not update there — we have to refresh the tab." The bell was already instant:
`useNotifications` holds a Realtime channel on `notifications` filtered to the
user and that table IS in the `supabase_realtime` publication (checked in SQL --
check this first, a missing publication looks identical). Every LIST, though,
loads on mount and never again: the only reload in compliance `QueueTab` is
`onRefresh={load}`, a button.
- The websocket frame was already received and parsed, so telling the lists costs
  NOTHING. `utils/liveEvents.js` (in-process pub/sub + the `SALE_EVENTS` type
  list, named once so a list cannot subscribe to a type the service stopped
  emitting) + `hooks/useLiveRefresh.js`. **No interval, no heartbeat** — a quiet
  floor issues no requests, and one real event costs one list fetch.
- **Every subscriber is handed the list's OWN `load`**, the same function the
  Refresh button calls and already carrying the active filters. That is what
  makes it safe to add to a screen without reasoning about its internals.
- Three rules in the hook, each guarding against becoming the load it avoids:
  **coalesce 1.2s** (a bulk upload lands a dozen notifications in a second);
  **never reload a hidden tab** (the socket keeps delivering in the background —
  the event is remembered and spent once on return, which also fixes the
  backgrounded-and-stale version of the complaint); **only the visible view**
  (`enabled: activeTab === …`, so ManagerShell's Team Sales does not query while
  the Overview is open).
- `publishLive` runs **LAST** in the realtime handler and wraps each subscriber
  in try/catch: the bell matters more than any list, and one throwing list must
  not deafen the next.
- Wired: compliance Queue + Sales, ManagerShell Overview + Team Sales
  (company_admin is notified alongside compliance by
  `onSaleSubmittedForReview`), and the closer's own list for the return leg.
- `TRANSFER_EVENTS` is declared and **deliberately unwired** — the transfer lists
  have the same staleness, as its own change.

### Downloading a batch's numbers (2026-10-29, 3bec794)
`BatchWorkspace` holds every number in a batch, its holder, its disposition, the
fronter's note and every column the uploaded file carried — and nothing could
get it out. A download button sits in the toolbar beside the row-count controls.
- **The file is the view**: the same `params` the table loaded with (status tab +
  search), so the two cannot disagree. **Page size is deliberately excluded** —
  a file is the whole filtered set, not the 250 rows on screen.
- Rows ticked ⇒ the file is exactly those. The tick **survives a page change
  while `items` does not**, so the selection is matched against the DRAINED set;
  filtering the current page drops anything ticked on a page scrolled past.
- **The drain advances by the rows RECEIVED, not the page size requested.**
  `GET /:id/items` clamps `limit` to 1000; if that ceiling ever drops, a loop
  stepping by its own page size strides over rows it never got and the file
  looks complete. (Same footgun as `GET /callbacks`, which clamps to 200 — see
  `fetchAllForExport`.)
- Time limit exports the **deadline**, not the "2d left" countdown the row
  prints: a relative string in a file is wrong by tomorrow.
- **`/api/distribution-batches` now runs `egressAudit`** — these are customer
  phone numbers, so the download is row-capped and audited like every other
  export. No `__egress` marker ⇒ the middleware returns immediately, so the
  ordinary list is untouched; only offset 0 is judged.
- `batch_numbers: 'items'` had to go in `DATASET_ROWS_KEY`, or a configured
  column list for the dataset silently fails to apply to a payload whose rows
  arrive under a different key.
- Gated on `canExport('numbers')`, the existing export area.

### A TAB IS NOT A SCREEN (2026-10-29, 63a2cf8)
"Customer Lookup is enabled for EasyTech's company admins but not showing."
The grant was correct — both carry people+vehicles+VIN in
`business_config customer_lookup.users` and `/customer-lookup/my-access`
answered `any:true`, so the tab WAS in their nav. It drew nothing.
- **StaffShell reaches these tools through `crossNavItems`, which
  `CrossRoleContent` renders. ManagerShell lists them in `CODE_TABS`** (dashboard
  tabs) and its tab area had no branch for them, so the content region fell
  through to `<DevCredit/>`. `customer_lookup` appeared exactly ONCE in the whole
  shell: the nav entry. Grep a new tab key — one hit means no renderer.
- The same hole was open for `dnc` and `card_validator`. A fronter company's
  admin never saw it because `sideAllowsTab` hides those two for them
  (`CLOSER_SIDE_TABS`); a closer-side admin had two blank tools. Fixed together.
- The three renderers use the **same lazy components CrossRoleContent uses**, so
  two shells cannot show different tools under one name.
- **Each renderer re-checks its tab entry's own gate.** `activeTab` is restored
  from localStorage and settable by `?tab=`, so gating only the nav entry leaves
  a revoked tool rendering for whoever was parked on it.
- A key in no `TAB_GROUPS` entry is swept into the orphan **"More"** group, which
  is where Customer Lookup had been sitting, away from the other tools.
- `customer_lookup.default_access` is **all-off** now (not the everyone-on state
  the mig 337 note below records): access is per user, 24 granted.

### The export IS the screen (2026-10-29, e57f0e2)
Compliance -> Records -> Sales / Transfers / Callbacks asked for the filters a
SECOND time: Export CSV opened `ExportModal` with its own date range, company
and user picker, and those REPLACED what was already applied — three rows on
screen exported as every record. The dialog is gone from those three tabs; the
click exports straight away.
- **ONE params function per tab answers for both the table and the file**
  (`payoutExportParams()` in SalesTab, `exportParams()` in the other two), equal
  to `load()`'s params minus `page`/`limit` — the whole filtered set, not the
  page. Every param added was one `load()` already sent, so no endpoint changed.
  What the files had been ignoring: Sales — search, status pills, company,
  closer, column filters, sort, all four payout filters, the Post Date
  charge-date window; Transfers — status, search, column filters, sort;
  Callbacks — status, column filters, sort.
- **The per-area export permission lived in the dialog.** `TabHeader` checks
  `canExport(exportArea)` and Sales/Transfers passed NO area, so
  `export_perms.areas.<dataset> === false` was enforced only by the modal's own
  Download button (`canExport(tab)`). Both pass `exportArea` now, which also
  hides the button instead of opening a dialog that cannot download. Any new
  `TabHeader` export must pass it.
- **A 429 `EGRESS_LIMIT` needs somewhere to go.** It was rendered inside the
  modal; it is a `toast.error(err.egressBlocked ? ... )` now. Governance itself
  is untouched — `fetchAllForExport` still carries `__egress`/`__dataset`, so
  the server caps rows and writes the audit row.
- A busy flag guards the click: a second click is not a second file, and not a
  second audited export.
- `ExportModal` stays — Review Queue and Call Reviews still use it, and still
  ask for filters they do not have on screen.

### A date field opens on the day it is DUE (2026-10-22, 9d0ae56)
`CalendarDateInput` seeded TODAY for every date field and nothing could say
otherwise, so "Monthly Date" — the first monthly payment, due next month — had
to be re-picked on every sale and was wrong whenever it was not.
- The rule is the field's own `form_fields.default_value`, read by
  `dateSeedISO()` in `frontend/src/utils/formFieldNorm.js`:
  `null`/`''`/`today` (every pre-existing field) / `next_month` / `blank` /
  a literal `YYYY-MM-DD`. Set in Form Builder -> Edit field -> **Opens on**
  (`DATE_SEED_RULES` is the ONE catalog the builder and both forms share).
  `Monthly_Date` = `next_month`; `SaleDate` left on today.
- **Keyed on the FIELD, never on its name or label.** A rule matching
  "Monthly Date" stops working the day an admin renames it or a second company
  adds its own.
- **`seedDate` is tested against `undefined`, not truthiness.** `''` is a real
  answer ("leave blank") and `|| todayISO()` would overrule exactly the
  behaviour being made configurable. Omitting the prop keeps the historical
  today, which is why DataCleanup's two callers needed no change.
- A `sale_date` seed is **clamped to the picker's `max`** — seeding a date the
  calendar refuses to show leaves a required field holding a value nobody can
  re-pick.
- `addMonthsISO` is string arithmetic: Jan 31 -> Feb 28 (29 in a leap year).
  `setMonth` spills to Mar 3 and would move a payment into the wrong month.
- **The trap that would have silently undone it:** FormBuilder's loader maps DB
  rows through a WHITELIST and `POST /forms/fields/bulk-save` writes
  `default_value: f.default_value || null`. A key missing from that mapper is
  not merely unshown — the next **Save erases it for every field on the
  canvas**. Any new `form_fields` column must be added in BOTH places.
- `ManualEntryModal` renders date fields as a bare `<input type="date">` with no
  default and is deliberately untouched; it never seeded today either.

### Chat + email attachments: one cap, one lifetime (2026-10-16, 68daabe)
The size limit was `MAX_FILE_BYTES = 10 * 1024 * 1024` written out in BOTH
`routes/chat.js` and `routes/emails.js`, so "the file will not upload" had no
setting behind it. `utils/attachments.js` is now the only place that answers how
big a file may be and how long it lives, for both surfaces. No migration —
`business_config` `attachments.max_mb` (25) + `attachments.retention_hours` (24,
0 = keep forever). Admin -> Chat Control -> **Attachments**, superadmin only.
- **The ceiling on the ceiling is real.** A file travels base64 inside a JSON
  body (+33%), so `express.json` on `/api/chat/upload` + `/api/emails/upload` is
  36mb and `MAX_SETTABLE_MB` is what the parser was configured for. Raising the
  setting past it would give a bare 413, not bigger uploads. Beyond ~25 MB the
  answer is a signed direct-to-storage upload, not a bigger body.
- **Expiry blanks the FILE, never the message.** `purgeExpired` deletes the
  storage object and rewrites the metadata to `{name,type,size,kind,expired:true}`,
  so "here is the recording" still reads. Hourly, bounded, from `scheduler.js`.
- **An oldest-first bounded scan MUST exclude the rows it already did, in SQL.**
  Skipping them in JS meant every run re-read the same oldest 300 rows and never
  reached row 301 — the backlog could not drain. The filter is
  `.not('attachments','cs','[{"expired":true}]')` (+ `.neq('attachments','[]')`).
- **Unset is not zero.** `Number(null)` is 0 and 0 means "keep forever", so an
  estate that had never saved the setting read as retention OFF and nothing would
  ever have expired. `clampHours`/`clampMb` test for absence BEFORE converting.
  `utils/attachments.test.js` is what caught it.
- **Retention is retroactive**, so `pendingPurge()` (its own function — `settings()`
  is on the upload hot path via `maxBytes()`) rides along with the GET and the
  screen states the count before the save.
- `objectPath(url, bucket)` splits on `/public/<bucket>/` and answers null for
  anything else, including a url from the OTHER bucket: it decides which key gets
  deleted, and a guess deletes a stranger's object.

### Card data pulled out of chat + email (mig 350, applied 2026-11-08)
Agents had pasted customers' card numbers / expiry / CVV into chat and internal
email: **306 messages + 7 emails**. The operator wanted them gone but restorable
on their say-so, so they are in a vault, not deleted.
- **`card_vault.items`** (own schema -- PostgREST does not expose it; every
  grant revoked from anon/authenticated/public; RLS on). One row per source
  row: `pgp_pub_encrypt(to_jsonb(original)::text, <public key>)`.
- **The database holds only the PUBLIC key** (`card_vault.keys`). It can lock,
  never unlock. The private key is OFF the database with the operator
  (fingerprint `B7A6886D…7D7145`, folder `Documents\BizTrix-card-vault` on
  their PC, README inside). A restore = decrypt locally with gpg, write the
  original columns back, stamp `restored_at`. Never put the private key in SQL.
- Sources are hidden, not deleted: messages get `deleted_at` + NULL
  body/body_html/attachments/mentions (the chat already renders a deleted
  message); emails get a removal-notice body.
- Detection (reuse it for a re-sweep): a stand-alone 13-19 digit run, card IIN
  prefix, Luhn-valid; OR `cvv|cvc|cv2|cid` followed by 3-4 digits; OR an
  `exp…` keyword followed by a date. Sliding Luhn windows over long glued digit
  runs were tried and rejected -- ~10% of random digit strings pass Luhn.
- Second sweep (same day, operator's call): EVERY message mentioning CVV, even
  conversational ("need the CVV from the last recording") -- 29 more, vault
  `reason='cvv mention'`, 342 items total. Match on body text with `data:`
  URIs stripped: base64 images contain "cVV" by chance (2 emails did).
- **Mig 351 (2026-11-09): the 335 vaulted MESSAGES are now DELETED outright**
  (operator: "as if they never existed" -- no "deleted" placeholder). Before
  the delete, the rows pointing at them were saved encrypted in `extra`
  (7 reactions that cascade away, 9 replies whose `reply_to` goes NULL);
  `removed_at` marks them. A restore re-INSERTs the row, then its reactions,
  then re-points the replies. The 7 vaulted EMAILS followed the same day:
  each was alone in its own thread, so the THREAD was deleted (cascading the
  email + its recipient rows); `extra` holds {recipients, thread, replied_by}.
  Restore order: thread, email, recipients. All 342 items now `removed_at`.
- Same day, a deep check of Waqar Zafar (`waqar@vertex.com` + `wz@vertex.com`,
  alias Steve Morris; 241 msgs sent, 327 DM msgs received, 53 emails) found NO
  card data: his 20/30/80-digit runs split exactly into US phone numbers, and
  every attachment (13 images/PDFs) had already expired out of storage.
- Re-sweep 2026-11-10: 3 NEW card messages (all sent 2026-11-09, after the
  first sweep) vaulted + deleted, `reason='card data (sweep 2026-11-10)'` --
  345 items now. One had been deleted in chat by its sender, which only sets
  `deleted_at`: **a user-deleted message still holds its full body**, so a
  sweep must never filter `deleted_at IS NULL`. Known false positive left in
  place: `6c5ea0db…` (2026-10-29 "CALLBACKS"), ~2,800 glued phone digits where
  a 13-digit slice passes Luhn by chance. Cards keep arriving -- re-sweep
  until a send-time block exists.
- **Not covered**: card PHOTOS in chat image attachments (225 image messages
  are not text-searchable), and Supabase's own backups/PITR, which keep the old
  rows until they age out. Nothing stops an agent pasting a card again --
  there is no send-time block yet.

### A transfer that carries a sale is never deleted (mig 352, applied 2026-11-12)
A closed_won sale (Doretha Prince, `000002GS`, closer Zarar Ahmed) vanished
2026-11-11 20:21 UTC. Nobody deleted the SALE: the fronter pressed **Confirm**
on his still-pending dialer card, `POST /vicidial/pending/:id/confirm` judged
the card a duplicate of ANOTHER fronter's manual transfer for the same phone,
deleted the card, and `sales.transfer_id ON DELETE CASCADE` took the sale.
`DELETE /transfers/:id` had a "linked to a sale" 409 -- the confirm path did
not, and one guard in one route is a guard every other path has to remember.
- **The rule lives in the database now**: `sales.transfer_id` is
  `ON DELETE NO ACTION`. Deleting a transfer whose sale still exists fails with
  23503 from ANY path. NO ACTION, not RESTRICT: it is checked at end of
  statement, so an upload-batch or company delete that removes the transfer AND
  its sale together (both cascade from those parents) still works.
- Confirm-merge folds a card away only if: no closer has claimed it, it has no
  sale, and the manual transfer is the SAME fronter's (`created_by`). It
  deletes first and copies the lead code only on success; a refused delete
  falls through to a normal confirm.
- **End users cannot delete.** The "you created it" bypass is gone from
  `DELETE /sales/:id` and `DELETE /transfers/:id`: `delete_sale` /
  `delete_transfer` (role or per-user override) or compliance/superadmin only.
  StaffShell's fronter "Delete this lead" button had NO gate -- it is now
  `hasPermission('delete_transfer')`. RLS already let only service_role delete.
- `.single()` on "does this transfer have a sale" returns data:null when there
  are TWO (a resell) and waved the delete through -- use `.limit(1)`.
- **A deleted sale/transfer is recoverable**: `audit_field_changes` writes a full
  `to_jsonb(OLD)` snapshot to `field_audit_log` on DELETE (with
  `changed_by=NULL` -- it cannot know who). Restore = insert the non-generated
  columns from `jsonb_populate_record` (sales has generated `policy_number`,
  `normalized_phone`), transfer first; triggers re-link QA rows and re-stamp
  VIN supersession. NOT snapshotted (gone with a cascade): policy_events,
  transfer_assignments, call_dispositions, disposition_actions, qa_assignments,
  payment_followups, sale_recording_confirmations, post_date_attempts.
- Restored 2026-11-12 with the transfer as `vicidial_pending=false`; its audit
  INSERT rows carry `source='restore 2026-11-12: lost to vicidial
  confirm-merge bug'`. Ahmed Ali's manual transfer `a5ed82f7` for the same
  phone was left in place (no closer, no sale, now carries `TMC17957562`).

### A lead is searched by the WHOLE number (2026-11-17)
The agent dashboard's "Search Lead" box (`components/Closer/PhoneSearch.jsx` ->
`GET /transfers/search-by-phone`) substring-matched (`ilike %q%`) from 3
characters across EVERY fronter company and returned up to 50 full transfer rows
(`select('*')`, the whole form_data). "555" alone reached 571 leads -- a phone
book of the shared pool.
- **Everyone but compliance / superadmin / readonly_admin must send all 10
  digits** (11 with a leading 1 is accepted), matched EXACTLY:
  `normalized_phone.eq` OR `form_data->>customer_phone/Phone.eq`. Anything
  shorter answers `400 {code:'FULL_NUMBER_REQUIRED'}`. The investigating roles
  keep the 3+ substring search.
- `normalized_phone` is filled on 106,009 of 106,014 transfers (the 5 without
  one have no phone) and indexed; for 20 sampled numbers exact matching found
  all 64 leads and missed 0 the old search found.
- The server is the gate; the screen only says it first (`FULL_DIGITS`).
- Left alone, deliberately: `/vicidial/closer-assignable` (the attach-a-
  disposition picker) still partial-searches -- but it lists the last 36 h of
  linked leads (max 40) even with an EMPTY box, by design, so the search adds
  nothing. Other `ilike %q%` phone filters (sales list, callbacks, own
  transfers, `/sales/search`, Lead Intelligence) only narrow records the caller
  can already see in full.

### Support desk -- customer retention (migs 355-357, applied 2026-11-24)
A **Support Agent** (role level `support_agent`, closer companies only, seeded
for 1-Vertex) calls a CLIENT's customers to keep them on the policy. Shell
`/support` (`shells/SupportShell.jsx`), API `/api/support` (`routes/support.js`),
screens in `components/Support/`.
- **Scope is CLIENT NAMES, not a company.** `support_agent_clients(user_id,
  client_name)`, set in Support Reports -> Agents & Clients (superadmin or
  compliance). No row = the agent sees NOTHING (an impossible filter, never an
  unfiltered query). Sales are filed under fronter companies, so company scope
  would have meant nothing here.
- **The work list** = cancelled + still-active (`closed_won`) sales of those
  clients, post-dates excluded. A case (`retention_cases`) opens on the FIRST
  logged call and that claims the customer: one live case per sale (partial
  unique index `uq_retention_live_case`), a second agent gets 409 `OTHER_AGENT`.
- Flow (since mig 357, see below): `open` (shown as "In Progress") -> `saved`
  or `lost`, and back to `open` by Reopen. Every call is a `retention_calls`
  row: outcome key (catalog `OUTCOMES` in the route, served by `/support/me`),
  the agent's typed story, optional follow-up time (`datetime-local` -> UTC).
- **THE SUPPORT DESK NEVER CHANGES A SALE** (mig 357) -- with ONE exception since
  2026-12-03: an agent may cancel an ACTIVE policy (see "Support desk: follow-up
  count, cancel, notes" below). 355-356 had compliance
  approve a save and reinstate the policy; the operator removed that step.
  `pending_approval` / `approved` / `returned`, the `reinstated_*` columns and
  the `reinstated` timeline event are still in the database, unused.
- **THE FENCE (`middleware/authMiddleware.js`, `SUPPORT_AGENT_APIS`).** Most list
  routes name the roles they know (`closer` -> own rows) and let every OTHER
  role fall through to the manager branch: the whole company. A new agent-level
  role inherits that on every route nobody taught about it. So `support_agent`
  is allowed onto a named list of API groups and 403'd everywhere else
  (`SUPPORT_FENCE`). Add a group to that set to open it; do NOT add the role to
  individual route branches. (A closer-floor `trainee` still has the old
  fall-through on GET /sales -- pre-existing, not changed here.) Frontend twin:
  `hasRoleAccess` pins `supportagent` to `/support` and lets nobody else in by rank.
- `sale_id` on a case is `ON DELETE SET NULL` with `customer_name` /
  `reference_no` snapshotted -- deleting a sale must not erase logged work (352).
- Reports: `GET /support/reports` (an agent only ever gets their own; reviewers
  everyone). One component, `SupportReports.jsx`, mounted in AdminPanel
  (`support-reports`) and ComplianceShell (`support`): Agent Report, Call Log,
  Agents & Clients. Save rate = saved / (saved + lost). CSVs log to egress as
  dataset `support_retention`.
- **The classic look is deliberate** (`components/Support/support.css`): the
  operator asked for the old policy-admin program's grey boxed form. Everything
  is scoped under `.sx` with fixed colours -- it does NOT follow the theme or
  dark mode, on purpose. Do not "fix" it onto the design tokens.
- A sale's `form_data` never leaves the server whole: `FORM_KEYS` in the route
  is the allow-list. Columns are named, never `*`.
- Tested 2026-11-24 with throwaway user ids against the live DB (44 checks,
  cleaned up) + the reinstatement UPDATE in a rolled-back transaction. NOT
  clicked through in a browser.

### Support desk: no compliance, closer tags, reminders (mig 357, applied 2026-11-24)
Additive only (a version that dropped the 356 approval columns was declined).
- **Tag a closer** (`retention_tags`): the agent names a closer on the policy
  with a note. `POST /support/policies/:saleId/tags` -- the closer must come
  from `taggableClosers()` (`GET /support/closers`); one OPEN tag per (sale,
  closer) (`uq_retention_open_tag`, 409 `ALREADY_TAGGED`). The closer is
  notified (`support_tag`) and works it from a **Support Requests** tab in
  StaffShell (`components/Support/SupportRequests.jsx`): the CRM's normal
  look, NOT the classic `.sx` one. Mark done -> the agent is notified
  (`support_tag_done`).
- **`GET /support/tags/mine` and `POST /support/tags/:id/done` sit OUTSIDE the
  desk's `gate`** and return only the caller's own tags: that is the one door a
  closer has into `/api/support`. Everything else still 403s for them.
- **Follow-up reminders**: `utils/supportReminders.js`, every 60s from
  `utils/scheduler.js`. Claim-then-send on `follow_up_notified_at` (one ring
  per follow-up, safe across instances); logging the next call clears the stamp
  and re-arms it. Older than 24h is never sent. **In a test pass
  `{ onlyAgentIds }`** -- an unscoped run with notifications stubbed claims and
  swallows real agents' reminders (it did, once, on 2026-11-24; reset by hand).
- **Monthly Date** is `form_data->>Monthly_Date`, selected as `monthly_date` in
  `SALE_LIST_COLS` and shown on every list.
- **Every column sorts.** Paged lists sort on the SERVER (`POLICY_SORT` /
  `CASE_SORT` whitelists, unknown key = default); columns that come from a join
  sort the loaded page (`PAGE_SORT` in `SupportWorkspace.jsx`); whole tables use
  `useClientSort`. One header component: `SortTh` in `sxSort.jsx`.
- Tested 2026-11-24 in-process against the live DB with throwaway user ids and
  notifications stubbed (50 checks, cleaned up). NOT clicked through in a
  browser.

### Support desk: colours are data, one History, the closer is nagged (2026-11-24)
No migration. The desk went live the same day and was changed on feedback.
- **COLOURS ARE A SETTING, NOT CSS.** A superadmin sets them in Support Reports
  -> Colours (`SupportColorsEditor.jsx`, `PUT /support/colors`); they live in
  `business_config` `support.colors` (global) and ride along with
  `GET /support/me`. `supportColors.jsx` turns them into ONE `<style>` element
  (`sx-oc-<outcome key>`, `cs-<case status>`, `sx-tone-saved`,
  `sx-tone-progress`); `support.css` holds no row/pill colour any more. Text
  flips to white on a dark colour (`inkFor`). `cleanColors()` in the route
  falls back per key, so a malformed value can never blank a list.
- **A reset WRITES the defaults.** `businessConfig.resetConfig` refuses to delete
  a global key (it throws), so "Back to defaults" is a `setConfig`.
- **Row colour**: Saved = the Saved colour whatever the last call was. In
  Progress carries both classes; the outcome rule is written AFTER the status
  rule in the generated sheet, so the last call's colour wins when that outcome
  has one and the In Progress colour shows when it has none. Order in
  `buildColorCss` is therefore load-bearing.
- **The policy screen**: Details is a fixed block (no longer a tab); under it
  two tabs, History and Payments. Calls / Tags / Policies / Retention tabs are
  gone. **History is one timeline** built in the browser from what
  `GET /support/policies/:id` already returns (calls, tags, cases,
  policy_events): time, type, who, what, notes, follow-up, with a Show filter.
  "Not Saved" has no timestamp of its own; it is shown at the case's
  `updated_at`. "How it was saved" reads "Notes".
- **A closer cannot close a request without saying what happened**:
  `POST /support/tags/:id/done` needs `result` (catalog `TAG_RESULTS`, served
  by `/tags/mine`). There is no result column (357 has open|done), so the label
  leads `closer_note`.
- **The nag** (`SupportTagNag.jsx`, mounted by StaffShell for closers): popup
  when a tag arrives and every 5 minutes while one is open, plus the red count
  badge on the Support Requests tab. It polls ONLY while the last answer was
  "some are open"; a new tag arrives through the notification channel. Held
  back while the closer is on the Requests tab.

### Support manager is a PERSON, not a role (mig 358, applied 2026-11-25)
A superadmin switches it on in User Control Center -> Modules -> **Support
manager** (`module_designations`, `module='support'`; 358 only widens the two
CHECK constraints). The person keeps their role, shell and permissions and
gains the admin view of the desk: Support Reports (Agent Report, Call Log,
Agents & Clients, Colours). Off = gone.
- ONE place decides: `resolveAccess()` in `routes/support.js` reads
  `isDesignated(userId, 'support')` -> `isManager`, which makes them a
  reviewer, lifts the client scope (they see every client) and grants
  colours. It does NOT grant `canWork`: a manager who is not a support agent
  cannot log a call or tag a closer.
- **Not company-scoped.** The desk works on client names, so the Modules card
  has `noCompanies: true` and nothing writes `module_designation_companies`
  rows for it. `can()`/`deny()` are not used here -- only `isDesignated`.
- The shells ask `GET /support/my-access` (outside `gate`, answers
  `{manager}` for anyone) through `hooks/useSupportManager.js` (60s cache,
  false while unknown). Tab key `support_reports` in ManagerShell (Tools
  group) and StaffShell, each with its own renderer re-checking the same
  flag; SupportShell shows a My Desk / Support Reports switch for an agent
  who is also the manager. Compliance and Admin already had the screen.
- The designation cache is 30s per process: switching it off can take that
  long to bite on another instance, and the shell hook another 60s to hide
  the tab (the API refuses at once on the instance that saved it).

### Support desk: First Monthly + Support & Retention sheets (mig 359, applied 2026-11-26)
The support team kept two spreadsheets; both are in the desk now.
- **First Monthly** (tab on the agent desk and in Support Reports). The list IS
  the sales whose `form_data->>Monthly_Date` falls in the window -- nothing
  about the policy is copied. Only the work is stored: `first_monthly_steps`,
  ONE ROW PER (sale, step), step = `fu1` (7 days before) / `fu2` (3) / `fu3`
  (1) / `final` (what happened to the payment). Logging a step again corrects
  it (upsert on `sale_id,step`). It never changes the sale.
- **What is due is decided in ONE pure function**, `stepStates()` in
  `backend/utils/firstMonthly.js` (done / na / upcoming / due / missed), used
  by the list, the daily reminder and nothing else may re-derive it. A
  follow-up's window runs to the day before the next one's; the final status
  is due from the monthly date on and is never "missed".
- **N/A is computed, never stored**: an earlier step with result `agreed`, or a
  cancelled policy, makes the remaining follow-ups N/A.
- Catalogs (`FU_RESULTS`, `FINAL_STATUSES`) live in that util and ride along
  with `GET /support/me` as `first_monthly`. Days are ET `YYYY-MM-DD` strings
  compared as strings; `addDays` is UTC maths on a bare date.
- Routes: `GET /support/first-monthly` (`view=due|all`, range bounds the
  MONTHLY date, default today -7..+7; returns every row, the browser sorts)
  and `POST /support/first-monthly/:saleId/steps`. Scoped by the agent's
  clients like the rest of the desk. UI: `components/Support/FirstMonthly.jsx`.
- **Daily digest** `runFirstMonthlyDigest` (`utils/supportReminders.js`, every
  10 min, from 9am ET): "N calls due today", once per agent per day. The
  `support_fm_digest` row is the claim (insert first, send if it won). Pass
  `{ onlyAgentIds }` in a test, same reason as the follow-up reminders.
- **Support & Retention** = the call log. Three answers were added ON the
  call (`retention_calls.cancel_request`, `refund_processed`, `action`
  saved|escalated|guided -- all optional), set in the Log Call dialog.
  "Escalated to the closer" is derived: action `escalated` OR a closer tag on
  that policy. "Refund processed" is a record only. The Call Log tab is now
  titled Support & Retention and its CSV has the sheet's columns.
- **Agent Report** gained: cancel requests, refunds, guided, 1st-monthly
  calls, agreed to pay, monthly status set. The table renders from
  `AGENT_COLS`, so a new metric is one entry there + the field in `/reports`.
- File check (2026-11-26): of 16 policy numbers sampled from the sheet, 12
  matched a sale with the same dates; `191`, `136`, `172`, `127` match nothing.
- 88 in-process API checks against the live DB, cleaned up. NOT clicked
  through in a browser.

### IP access control (mig 319, applied 2026-09-15)
Which networks each user may use the CRM from. Ships OFF, and everyone is `anywhere`. README → "IP access control" has the operator steps.
- **Mode lives in `user_ip_access` (sidecar), NEVER on `user_profiles`.** That table has RLS `users_can_update_own_profile`
  + an `authenticated` UPDATE grant, so a restricted user could PATCH themselves to `anywhere` with the anon key.
  No row = `anywhere`. All three tables are RLS-on, no policies, revoked from anon/authenticated.
- **Switch** = `business_config` `security.ip_restriction.enabled`. `GET /business-config` strips `security.*` (every user
  reads it), and `PUT/DELETE` there refuses `security.*` even for superadmin. Only `/api/ip-access` writes it, because
  that route enforces the `409 {needs_confirm}` lockout checks.
- **Hot path**: `ipAccess.isEnabled()` is an in-memory boolean, and OFF means zero queries. Scheduler re-reads it every 60s (so
  the CLI works without restart); `server.js` reads it before `app.listen`. Enforcement = `ipAccessGate` chained INSIDE
  `authMiddleware` + `guardLogin()` in `/auth/login`, `/refresh`, `/exchange`. `checkAccess()` is the one pure decision.
- **Any write to `user_ip_rules` or `user_ip_access.ip_access_mode` must call `ipAccess.invalidatePolicies()`**, or the
  change waits out the 30s policy snapshot.
- Client IP = `resolveClientIp()` (`utils/clientIp.js`): forwarded header only from `IP_TRUSTED_PROXIES`. `geoGate`,
  `presence.js`, `portal.js` still read X-Forwarded-For raw; switch them once the proxies are configured.
- Break-glass: `npm run ip-access -- disable | anywhere <email>` (backend/), or `IP_RESTRICTION_FORCE_OFF=true` + restart.
- Audit = `module_audit_log` module `access` (rules, mode changes only, `security.*` config). Last-seen stamps are NOT logged.
- Tests run on `backend/testing/supabaseFake.js` (in-memory supabase-js; `fake.calls` proves "no queries when off").

### Customer Lookup history + "everyone" access (mig 337, applied 2026-10-03)
The tool shipped storing NOTHING -- a result was proxied, drawn and forgotten.
That lost an agent their previous result the moment they searched again (the
only way back was to spend another search out of their allowance), and left a
superadmin handing out a PII tool with no record of what it was used for beyond
one server-log line per call.
- Every search now writes `customer_lookup_searches` via
  `backend/utils/customerLookupHistory.js`: who, what was typed, a SMALL summary
  (names + place / vehicle titles / VINs) and the payload the browser received.
  Service-role only (RLS on, no policies, revoked from anon + authenticated) --
  it is the one table in the CRM holding lookup-service output.
- **Recording never breaks a search.** Every write is fire-and-forget and every
  error is swallowed to a log line; a missing table (backend ahead of 337) mutes
  writes for 5 minutes instead of hammering the database once per search.
- **An async search is written twice**: a scrape or a VIN run answers with a
  ticket, so the row is inserted `pending` and completed from `/job/:ticket` --
  the only place that run's real answer appears. Keyed on (user, ticket) and
  only while `completed_at IS NULL`, so repeated polling cannot rewrite it.
- **Re-opening a saved search spends nothing**: `GET /customer-lookup/history/:id`
  hands back the payload and `openSaved()` drops it into the same state a live
  search fills, so every renderer works unchanged. A banner says it is saved,
  because a result from last Tuesday must not read as today's.
- Retention is TWO clocks (`fn_prune_customer_lookup_searches`, every 12h from
  `utils/scheduler.js`): the `result` payload is dropped after 30 days, the row
  after 180. `canReopen()` in `frontend/src/utils/lookupHistory.js` mirrors the
  30 days so an expired row says so instead of offering a dead button.
  **The two windows must not overlap** -- both statements are data-modifying CTEs
  in ONE statement and share a snapshot, so the UPDATE is bounded at both ends
  and the DELETE owns everything past `p_history_days`. A row touched twice by
  one statement is explicitly unpredictable in Postgres.
- Applying it: `apply_migration` AND a multi-statement `execute_sql` were both
  refused; one statement per call went through. Verified 2026-10-03: 16 columns,
  6 indexes, RLS on, anon + authenticated cannot read, prune function present,
  and a probe proved insert -> pending -> complete-by-ticket -> list -> getOne ->
  stats -> prune, then cleaned up (0 rows).
- Surfaces: a **History** tab for everyone and an **Agent activity** tab for a
  superadmin (`/history/all` + `/history/users`), both inside Customer Lookup.
- **Searching the history searches the WHOLE row (mig 338, applied 2026-10-03).**
  `query` alone answers "which number did I look up" and nothing else -- the
  name that came back, the city, the car and the VIN are inside `summary`, which
  is jsonb, and PostgREST cannot ILIKE a jsonb document. So each row carries a
  lowercased `search_text` haystack built by `buildSearchText()` in
  `utils/customerLookupHistory.js`, BESIDE the summary it flattens so the two
  cannot drift. GIN + `gin_trgm_ops`, because every search here is `%needle%`
  and a b-tree cannot serve that. Both boxes (agent + admin) hit the same column.
  Verified: name / city / `f-150` / VIN / number / kind all match, and a typed
  `100%` matches nothing because `needle()` escapes the wildcards -- they are
  ours, never the searcher's.
- A row with NO haystack is invisible to the box, so filling it is a FUNCTION
  (`fn_fill_customer_lookup_search_text`) the 12h job runs before every prune,
  not a one-off backfill -- that repairs both a row written while the backend ran
  ahead of 338 and any future write path that forgets. It stays its own
  statement: fusing it into the prune would let two CTEs modify one row in a
  single statement.
- **Access has two layers now.** `customer_lookup.default_access` is what
  EVERYONE gets; a `customer_lookup.users` row overrides it in both directions,
  and an explicit `false` is how one person is shut out of a tool everyone else
  has. Code fallback stays all-off, so a fresh install grants nothing.
  Set 2026-10-03 to people+vehicles+VIN for everyone; the limits were NOT
  touched (people 50/day, vehicles 50/day, VIN 300/30 days).
  `setUserQuota` must test `row[k] !== undefined`, never truthiness -- dropping
  a row because every switch is `false` would silently re-grant a blocked user.

### Connections -- other apps in and out (mig 348, PENDING)
Plug-and-play layer so any app (HRMS, QA platform, scripts) connects without a
CRM login. Guide: `docs/CONNECTIONS.md`. Admin -> System -> Connections.
- **Machine API** `/api/ext/v1` (`routes/ext.js`), mounted BEFORE the authed
  groups and NOT behind authMiddleware/ipAccessGate: the credential is an
  integration key (`middleware/integrationKey.js`, `Bearer crm_<43>`, sha256
  stored, 30s lookup cache, per-key rate limit, 503 before the migration).
  Exempt from the general `/api/` per-user limiter (`isExtApi`). Read-only
  except `POST /metrics` -> `external_metrics`.
- **One shape** for a sale / transfer (`utils/extData.js`): the API rows and
  webhook payloads share it. No customer contact details without the `*_pii`
  scope. People = `{user_id, vicidial_agent_ids}` (uppercase).
- **Webhooks** `utils/webhookDispatcher.js`, every 30s from the scheduler:
  `policy_events` -> `sale.<type>`, new `transfers` -> `transfer.created`.
  Cursors in `integration_cursors` on (created_at, id), 15s lag, start from
  NOW on first run (no backfill). Outbox `integration_deliveries`, at-least-
  once, retries 1m..12h then gives up (next_attempt_at NULL), pruned at 14d.
  Pure rules in `utils/integrations.js` (tested).
- **Switches** `external_hr` / `external_qa` (feature flags, default OFF, read
  with `isEnabledStrict` via `hooks/useExternalModules.js`): HR / QA nav
  entries become one link out (`HR_APP_URL` / `QA_APP_URL`, served by
  `GET /api/external-modules`). Hidden entries: My HR (Staff/Manager/
  Compliance), QA Scores (Staff), QA Department (Compliance + admin sidebar);
  the header ModuleNavLinks carries the link. Pages and routes are NOT removed.
- Audit: key/webhook changes -> `module_audit_log` module `access`, written by
  the route (secrets and hashes left out), not by trigger.

### Outgoing links -- CRM -> HR set up on screen (mig 349, PENDING)
The hourly approved-sales push to the HRMS (`utils/hrmsSync.js`) no longer
needs env edits. Guide: `docs/CONNECTIONS.md` section 4. Admin -> System ->
Connections -> Outgoing links.
- **Table** `outgoing_links` (kind `hrms_sales`, name, url, api_key, enabled,
  last_run_at, last_result). Service-role only like app_secrets /
  vicidial_boxes; api_key is plaintext (no encryption helper exists) and the
  API never returns it: `hasKey` + `key_last4` (only when the key is >= 12
  chars). Audit rows say `(changed)`, never the key.
- **Targets** = enabled web links + `HRMS_URL`/`HRMS_API_KEYS`, merged by
  `mergeTargets` (same url+key = sent once, result written to every web id).
  Read on EVERY run, so no restart. Table missing -> env only, warn once.
- **Scheduler** now always schedules the job (unless `HRMS_SYNC_MINUTES=0`);
  with no target a run is one select on `outgoing_links` and returns
  `{skipped}`. `pushSalesToHrms()` keeps its shape (`companies` keyed by env
  slug / link name) and adds `links[]`.
- **Test** = POST `{url}/api/v1/connect/crm/sales` with `items: []` and NO
  `window` (HRMS voids only when a window is given). 200 connected / 401
  wrong key / 403 lacks sales.write.
- Routes: `/api/connections/links*` in `routes/connections.js` (superadmin).
  URL: https only, http only for localhost. Tests: `utils/hrmsSync.test.js`,
  `routes/connections.links.test.js`.

## HR and Accounting removed from the CRM (2026-11-07)

The owner asked for HR and Accounts to be taken out of the CRM. QA and QA2 stay exactly as they were.

- People, attendance, leave, payroll and incentives now live in the HR system at https://hr.vertexpakistan.com. The CRM sends its approved sales there every hour (`utils/hrmsSync.js`).
- The following were removed:
  - frontend: `/hr` and `/accounting` and their shells and pages, "My HR" in every shell, the admin HR/Accounts entries, and the HR/Accounting designation switches (Training stays)
  - backend: `routes/hr`, `routes/accounting` and `routes/moduleHistory`
  - the attendance and revenue sync jobs, with their utils
- The database is untouched. The `hr_*` and accounting tables, their data and their triggers are still in Supabase; nothing reads them now.
  - The mig 314 trigger still writes an `hr_employees` row for each new login. That is harmless.
  - Dropping these tables would be a separate, deliberate step. Back them up first.
- To reach HR from the CRM, a company can turn on `external_hr` (Admin -> Connections -> External modules, mig 348). Its people then get a link to hr.vertexpakistan.com.

### A closer's corrections reach the fronter's card (mig 360, applied 2026-11-29)
The fronter's dashboard reads the TRANSFER (`form_data`); a closer corrects the
name / vehicle / address on the SALE. Nothing copied it back, so the fronter kept
seeing the details they got wrong on an approved sale (reported 2026-11-29).
- Fix is a trigger on `sales` (`fn_sale_sync_transfer_details`, AFTER INSERT OR
  UPDATE OF customer_name, form_data, transfer_id), because sales are written
  from many doors. It never blocks a sale write.
- Only keys the transfer ALREADY has; a blank is "no news"; phone keys never
  (lead identity); vehicle keys only while it is the transfer's ONLY sale.
- The fronter's original values are kept in `form_data.fronter_original`
  (first value wins).
- **The sale's own `form_data.customer_name` is a stale copy of the transfer's**;
  the corrected name is the `customer_name` COLUMN.
- Verified 2026-11-29 on the reported sale: name, make, model, year and miles
  moved to the transfer, the fronter's values landed in `fronter_original`,
  phone untouched. Existing sales are NOT backfilled; re-saving a sale (or a
  no-op `UPDATE sales SET customer_name = customer_name WHERE id = ...`) syncs it.
- `apply_migration` was declined; `CREATE OR REPLACE TRIGGER` through
  `execute_sql` went through (no DROP).

### Support desk: the client's payment reports, uploaded (mig 361, applied 2026-12-01)
The client's payment processor sends two spreadsheets -- **Payment Transactions**
(one row per charge: APPROVED / DECLINED + decline code and reason) and
**Delinquent** (one row per policy that is behind). Both are joined to a sale by
the CLIENT's **Policy Number** = `sales.policy_number`, a GENERATED column over
`form_data->>'PolicyNumber'` (form field added 2026-11; 327 of 391 Alyson Aw
sales carried one on 2026-12-01). The CRM's own `reference_no` is a different
number and never matches a report.
- Upload = Support Reports -> **Report Files** (`ReportFiles.jsx`,
  `POST /support/report-uploads`), reviewers only (superadmin / compliance /
  support manager). The browser reads the file and posts rows; **the server
  names the report from its COLUMNS** (`detectKind`), never from the file name.
  History in `support_report_uploads` (who, matched, policy numbers not in CRM).
- **1st Monthly Status options ARE the processor's words** (`FINAL_STATUSES` in
  `utils/firstMonthly.js`): Approved + one per decline reason, each with a
  `match` prefix that `finalKeyFromFile()` uses. The pre-361 keys
  (`authorized`, `file_closed`, ...) are in `LEGACY_FINAL`: labelled, no longer
  offered, no longer valid for a new entry. A new decline reason in a report
  lands as `other` with the processor's text in the note -- add it to the list.
- **A payment upload fills the status**, `first_monthly_steps.source='file'`,
  `agent_id` NULL (so it is nobody's work in the Agent Report -- `/reports`
  skips a NULL agent). Rules in `firstMonthlyVerdict()` / `applyPayment()`:
  only first-payment rows (Payments Made <= 1); any APPROVED wins, else the
  latest decline; the verdict is read from EVERY stored charge of the policy,
  not just this file's. **A status an agent set by hand is kept -- unless the
  report says Approved.** An agent editing a file status makes it `agent`.
- `PAID_KEYS` final => the follow-ups still to come are N/A (`stepStates`).
- Charges live in `support_payment_txns`; the same file twice adds nothing
  (unique on policy, date, amount, status, decline code).
- **A delinquent upload REPLACES its seller's list** (`support_delinquency`,
  one row per policy, `is_current`): a policy missing from the new report is no
  longer delinquent. Scoped per `seller` ("Selling Agent" column), so one
  client's report cannot clear another's.
- Screens: **Delinquent** tab on the agent desk and in Support Reports
  (`Delinquent.jsx`, `GET /support/delinquent`, client-scoped like the rest; a
  row whose policy number is not in the CRM shows only to someone who sees
  every client); First Monthly gained a "Days late" column and the `(file)`
  mark; the policy screen's Payments tab lists the charges and the delinquency.
- **Only the card's LAST FOUR digits are stored** (mig 362, `card_last4`, CHECK
  0-4 digits; `last4()` refuses anything longer). The operator asked for them:
  a declined charge is useless to an agent who cannot say WHICH card. A CVV /
  expiry / card-number column is still dropped in the browser (see mig 350).
- **The policy's History shows each charge** (`PolicyScreen` timeline, kind
  `pay`, filter "Payments (report)"): amount, card ending, Approved / Declined
  pill, and the decline REASON + code in Notes; plus one Delinquent row. A
  charge has a DAY, not a time -- `dayOnly` prints it with `day()`, because
  `dateTime()` on a bare date shows the evening before in US Eastern.
- The support desk still never changes a sale (mig 357).
- Tested 2026-12-01: 21 checks (both real files parsed read-only; the write
  path on one policy, cleaned up) + `utils/supportReports.test.js`. NOT clicked
  through in a browser. The two real reports were NOT uploaded by the build.
- Reported the same day, NOT reproduced: "a James Mtm policy shows to an Alyson
  Aw support agent". Every `/support` list filters `client_name IN (clients)`;
  the desk's own queries run for `['Alyson Aw']` return only Alyson Aw rows and
  0 rows for that reference. A support MANAGER, compliance and superadmin see
  every client by design (mig 358).

### Report uploads: one box per report, and an undo (mig 363, applied 2026-12-01)
- **Report Files has TWO boxes** (`BOXES` in `ReportFiles.jsx`): Payment
  Transactions and Delinquent. Each takes only its own report. The browser
  refuses the wrong file naming the box it belongs in, and the server refuses
  it again (`kind` in the body vs `detectKind`, 400 `WRONG_BOX`). The first
  build had one "Choose a report file" button and the operator could not tell
  where each file went.
- **Undo** = `POST /support/report-uploads/:id/undo` -> `undoUpload()` in
  `utils/supportReports.js`, reviewers only. The upload row is never deleted:
  it is stamped `undone_at` / `undone_by` and stays in the history, struck out.
- What an upload overwrote is saved ON the upload row at upload time
  (`undo_data`), because nothing else remembers it:
  `replaced_steps` = the agent-set statuses an Approved overrode;
  `replaced_rows` = the seller's delinquent list as it stood before.
  `undo_data` is stripped from every API answer (it holds whole rows).
- **Payment undo**: the charges this upload ADDED are deleted; then each status
  it wrote (`upload_id` = it AND still `source='file'`) becomes, in order: the
  agent's own status it overrode, else the verdict of the charges that REMAIN
  (an earlier report's), else nothing (row deleted). A status an agent has
  edited since is `source='agent'` and is not touched.
- **Delinquent undo: only the seller's NEWEST list** (409 otherwise, and
  `can_undo` on the list says so). An older list has already been replaced;
  bringing it back would bury the newer report.
- Tested 2026-12-01: 30 checks on one policy and a test seller, cleaned up.
  NOT clicked through in a browser.

### Recording Review: a number finds its old calls (2026-12-02)
Compliance -> Records -> Recording Review. Reported as "no phone match" on a
lead-id search; three faults, no migration.
- **No number to compare is not a mismatch.** `listCandidatesByLeadId` answered
  `phone_matches:false` when no phone was passed, so a bare lead-id search
  printed a red "no phone match" on a clip whose FILE NAME carried the
  customer's number. It is `null` now ("nothing compared") and the badge shows
  `file_phone` (`filePhone()` in `utils/dialerBoxes.js`) instead. Red is only
  for a real mismatch.
- **The phone search read only the call log** (`phone_number_log`, kept a few
  days), so any older call answered "no recordings". `candidatesByPhone()` in
  `routes/compliance.js` unions it with `listCandidatesByPhoneLeads` (the
  number's leads, never archived -- the route QA already used). Lead-route rows
  carry `via_lead` and get a day of slack on the date range (dialer days are ET).
- **A hand-typed sale has no lead code**, so the sale's own lookup had nothing
  to go on. It now falls back to the number's leads, with NO date filter: the
  reported call was 18 days before the sale was keyed.
- Checked read-only against the live dialers for the reported number: call log
  0 rows, lead route 1 clip (box `inb`, 2274 s), lead-id search the same clip.

### Report statuses: colours, a change log, removing test uploads (mig 364, applied 2026-12-01)
- **Approved = green, declined / delinquent = red**, FIXED colours (`fmTone.js`,
  `.fm-paid` / `.fm-declined` / `.fm-row-*` in `support.css`), keyed on the
  status KEY. Deliberately NOT part of the configurable Colours screen. The four
  legacy statuses that say nothing about the charge stay uncoloured.
- **`first_monthly_step_log` keeps every write to a step** (old -> new, report
  or agent, upload_id). `first_monthly_steps` is one row per (sale, step), so
  without it a decline vanished the moment a later report said Approved.
  Written by `fm.logSteps()` from `applyPayment` and the agent's step POST;
  it swallows every error (backend ahead of 364 = no log, nothing breaks).
- The policy History draws a step from its LOG lines when it has any
  ("Insufficient funds changed to Approved"), else from the step row itself
  (anything written before 364). Do not render both for one step.
- **A report that says the same thing again writes nothing** (same result AND
  note on a file status): the step keeps pointing at the upload that really set
  it, which is what undo keys on. An old decline file re-uploaded after an
  approval changes nothing -- any APPROVED charge still wins.
- Undoing a payment upload deletes its log lines with it.
- **An UNDONE upload can be removed from the list** (`DELETE
  /support/report-uploads/:id`, `removeUpload()`; a live one answers 409 --
  undo first). This narrows 363's "never deleted": an undone upload has nothing
  left in the desk, and test files were cluttering the history.
- Tested 2026-12-01: 36 checks, cleaned up. NOT clicked through in a browser.

### Support Reports: Client Policies (2026-12-02)
Support Reports -> **Client Policies** (`components/Support/ClientPolicies.jsx`).
No migration.
- **A client is "active for support" when an ACTIVE support agent has it ticked**
  in Agents & Clients (`clientAgents(await agentRoster())` in
  `routes/support.js`). `GET /support/active-clients` (viewers only) lists each
  one with its agents, cancelled / active policy counts and its cases
  (in progress / saved / not saved). Counts are head queries.
- The policy list under it is the agents' own endpoint and grid:
  `GET /support/policies?clients_active=true` + `PolicyGrid` / `Legend`
  (exported from `SupportWorkspace.jsx`). The switch is ANDed with the caller's
  scope, so it narrows and never widens; no active client = impossible filter.
- `agentRoster()` is the one roster: `/agents` and the active-client list both
  read it.
- Checked read-only against the live DB (one active client, 4 agents, 392
  policies = cancelled + active). NOT clicked through in a browser.

### Support desk: follow-up count, cancel, notes (mig 365, applied 2026-12-03)
- **The number of first-monthly follow-ups is a setting**, not a constant:
  `business_config` `support.first_monthly` = `{ days: [7, 3, 1] }`, set in
  Support Reports -> **Follow-up Setup** (superadmin / support manager,
  `PUT /support/first-monthly/setup`). `fm.loadFollowUps()` is the list in
  force; `fm.FOLLOW_UPS` / `fm.STEPS` are only the DEFAULT. A step is named by
  POSITION (`fu1`..`fuN`), so lowering N hides columns and deletes nothing;
  raising it shows them again. `cleanDays()` refuses anything but 1-10 whole
  days, strictly descending, and a bad saved value falls back to the default.
  365 widened the `step` CHECK to `^(fu[1-9][0-9]?|final)$`.
- The screens draw their columns from the SERVER's `follow_ups` (`/me` and each
  `/first-monthly` answer). Never hardcode `fu1..fu3` again. `fm.stepLabel()`
  names a step that is no longer shown, for the policy History.
- **First Monthly tabs**: Due today / Approved / Declined / Other / All, by
  `finalGroup()` (approved = `PAID_KEYS`, other = `NEUTRAL_KEYS`, declined = the
  rest). A policy with no status yet is in Due / All only.
- **The date boxes filter the POLICY date** (`by: 'policy'`). With no dates the
  list is still the monthly window (today -7..+7), which is what
  `runFirstMonthlyDigest` counts -- keep those two the same or "Due today" and
  the reminder disagree.
- **Filters survive opening a policy**: FirstMonthly is unmounted while a policy
  is open, so its tab / dates / search live in the parent's `fmKeep` ref
  (`keep` prop), written during render.
- **A declined 1st Monthly Status puts the policy on the Delinquent tab**
  (`from: 'status'`, beside the report's `from: 'report'` rows): active policies
  only, not repeated when the report already has them. Changing the status to
  anything not declined takes it off. The status is editable from the
  Delinquent tab too -- one dialog, `StepDialog.jsx`, for both lists.
- **THE ONE PLACE THE DESK CHANGES A SALE**: `POST /support/policies/:id/cancel`
  (date + reason from the `cancellation_reasons` catalog). It does not write
  the sale: it calls `complianceUpdateSale()` -- the body of
  `POST /sales/:id/compliance`, extracted in `routes/sales.js` and exported as
  `router.complianceUpdateSale` -- so status, cancellation date / reason,
  edit_history, policy timeline and the managers' notification are compliance's
  own. Narrower on purpose: `closed_won` -> `cancelled` only, the agent's own
  clients, no payout fields, and back-to-active stays with compliance. UI: a
  dropdown in the Status column of the Active list (`PolicyGrid` `onCancel`) and
  Cancel Policy on the policy screen; both open `CancelPolicyDialog.jsx`.
- **`support_notes`** (365): a comment or a "policy update call" written
  WITHOUT a retention call -- no case, no claim, so a customer who rang to
  change their miles does not land in In Progress.
  `POST /support/policies/:id/notes`; shown in the policy History (kind
  `note`), in First Monthly's Comments column, and counted in the Agent Report
  (`policy_updates`, `comments`). Buttons: Policy Update / Comment on the
  policy toolbar and on each First Monthly row.
- Tested 2026-12-03: 46 in-process checks on the live DB (one note written and
  removed; the setting moved 3 -> 4 -> 2 -> 3 and its row removed). The cancel
  route was tested for every REFUSAL only -- no policy was cancelled by the
  build. NOT clicked through in a browser.

### The support admin sees only the clients the desk works (2026-12-03)
`resolveAccess()` in `routes/support.js`: a viewer (superadmin, compliance,
readonly_admin, support manager) used to get `clients = null` = every client.
It is now `activeClientNames()` -- the clients ticked for some ACTIVE support
agent in Agents & Clients (30 s cache, cleared when an agent's clients are
saved). So every list an admin opens (policies, First Monthly, Delinquent,
Client Policies, a policy by id) holds those clients only: 8,841 policies
became 394 the day it shipped. No client ticked = empty lists.
- `/support/reports` for a viewer is scoped the same way (`byClient`; a call is
  scoped through its case, so the cases a call needs are read BEFORE counting).
  An agent's own report is never client-filtered.
- `access.clients === null` no longer means "admin". Ask `access.isViewer`, or
  `access.seesUnmatched` for the delinquent-report rows that match no CRM sale.
- `GET /support/clients` still answers EVERY client name for a viewer: it feeds
  the tick list in Agents & Clients, which is how a client becomes active.
- **A test that changes a live setting must put back what was THERE**, not the
  default. The first-monthly check reset `support.first_monthly` to 7/3/1 over
  the operator's own 7/3, set minutes earlier; restored by hand.

### First Monthly: status filter, one calendar, moving the date (2026-12-04)
No migration.
- **Clicking the "1st Monthly Status" header filters** (`PickTh` in
  `sxSort.jsx`): the list is the statuses on the rows of the OPEN tab, with
  counts, plus "No status yet". It filters what is already loaded -- the server
  sends the whole tab -- so the tab counts do not move, and Export writes the
  filtered rows. A new tab resets it to all; it is kept in `fmKeep` (`status`)
  across opening a policy. Sorting that column lives in the same list.
- **One date filter**: `SxDateRange.jsx` (All dates / Today / Last 7 days /
  This month / Last month / Custom = two clicks on ONE calendar). Still the
  POLICY date, still `{ from, to }`, so `GET /support/first-monthly` did not
  change. Future days are not pickable. Days are ET (`todayET`).
- **A drop-down on the desk goes through `sxPopover.jsx`**: it is portalled
  into the `.sx` root and `position: fixed`. Left inside a grid header it is
  clipped by `.sx-gridwrap` (overflow) and painted under the next sticky `th`.
- **THE SECOND PLACE THE DESK CHANGES A SALE**:
  `POST /support/policies/:saleId/monthly-date { monthly_date, note }`. Like the
  cancel, it does not write the sale: it calls `setSaleMonthlyDate()` in
  `routes/sales.js` (exported as `router.setSaleMonthlyDate`), which writes
  ONLY `form_data.Monthly_Date` -- the field the sale form edits, and the one
  place the date lives (no DB function or view reads it; verified in SQL) --
  plus an `edit_history` entry (`action: 'monthly_date'`, `changes` in the
  `{ from, to }` shape) and the actor stamp. Every other form_data key is left
  as it was (checked: 32 keys before and after).
- What follows the date: `first_monthly_steps.monthly_date` (the copy each
  logged step carries) is updated for that sale, and a `support_notes`
  `policy_update` line records "changed from X to Y". Nothing else needs
  moving -- `stepStates()` recomputes what is due from the sale on every read.
  A transfer gets it through the mig 360 trigger only if it holds that field
  (254 do).
- Refused: not a support agent, another client's policy, a cancelled policy,
  a date before the policy date or more than a year after it, a date that is
  not a real day, the date it already has.
- UI: the date in the "1st Monthly date" column is a button for an agent, and
  **1st Monthly Date** on the policy toolbar; one dialog,
  `MonthlyDateDialog.jsx`. `work.can_monthly_date` on `GET /support/policies/:id`.
- 369 sales hold a Monthly_Date that is not a date ("15th"). They never appear
  on the First Monthly list (ISO only), so they are reachable only from the
  policy screen, where the dialog shows the old text and asks for a real date.
- Tested 2026-12-04: 17 in-process refusal checks on the live DB (no sale
  changed) + the write itself in a ROLLED-BACK transaction (date set, steps
  updated, field audit row written). NOT clicked through in a browser.

### Support desk: Tagged Closers tab (2026-12-04)
No migration. A closer's reply to a tag showed ONLY in the History of that
policy, so an agent opened every policy they had tagged to see who had answered.
- Tab **Tagged Closers** on the agent desk, beside My Stats
  (`components/Support/TaggedClosers.jsx`): All / Waiting for closer / Closer
  replied, with counts; what was asked, the closer's reply and when; a waiting
  row says how long. Search and sort are in the browser (the list is the newest
  500). Row click opens the policy. Its tab + search live in the parent's
  `tagKeep` ref, like `fmKeep`.
- `GET /support/tags/sent` (behind `gate`): an agent gets the tags THEY wrote
  (`tagged_by`); a viewer gets every agent's, scoped by `access.clients` on the
  tag's own `client_name`, and `all_agents:true` adds a "Tagged by" column.
- Refreshes itself on the `support_tag_done` notification (`useLiveRefresh`).
- Tested 2026-12-04: 10 read-only in-process checks on the live DB (17 tags,
  5 open). NOT clicked through in a browser.

### Support desk: follow-up calls, a filter on every header, the agents' lists for the admin (mig 366, applied 2026-12-08)
- **A FOLLOW-UP CALL is a third `support_notes` kind** (`follow_up_call`; 366
  only widens the kind CHECK). "Log Call" is a RETENTION call -- it opens a case
  and claims the customer -- so a call the agent MADE to follow up had nowhere
  to go. Same route (`POST /support/policies/:id/notes`), same dialog
  (`NoteDialog.jsx`): no case, no claim, never touches the sale. Buttons:
  **Follow-up Call** on the policy toolbar and **Log** in the First Monthly
  "Follow-up calls" column.
- **First Monthly "Follow-up calls" column** = how many of those a policy has
  (`follow_up_calls` + `last_follow_up` on each `/first-monthly` row, counted in
  the same pass that already read the policy's notes). They are NOT the
  fu1..fuN boxes, which are the scheduled calls before the monthly date. Each
  one is a line in the policy History (type "Follow-up Call") and counts in the
  Agent Report / My Stats (`follow_up_calls`).
- **Every First Monthly header filters** (`useColumnFilters` + `PickTh` in
  `sxSort.jsx`). A getter may answer `[key, label]` (ISO day shown as a date;
  a blank key with its own label, "No status yet"). The list offered in a column
  is counted from the rows the OTHER filters leave. `PickTh` takes `options` as
  a FUNCTION and calls it only while open, and shows a find box from 9 values.
  Filters live in `fmKeep.filters` and clear on a tab change. Only First Monthly
  has them: the policy / case lists are paged, so a header filter there would
  filter one page.
- **Support Reports shows the agents' lists**: In Progress, Follow-ups, Saved,
  Not Saved, Tagged Closers (`DESK_TABS`). They ARE the desk's component --
  `SupportWorkspace` with `fixedView` + `me` (no tab strip, no `.sx` root,
  PolicyScreen in `view` mode, an Agent column). Client Policies already is
  Cancelled + Active.
- `GET /support/cases` and `/support/tags/sent`: `everyone = isViewer &&
  (!isAgent || all=1)`. An agent who is also the support manager gets their own
  rows on their desk and everyone's from Support Reports. A viewer's cases are
  now client-scoped (`scopeSales`) like every other admin list.
- Tested 2026-12-08: 17 in-process checks on the live DB (one follow-up note
  written and removed). NOT clicked through in a browser.

### Support desk: header filters on every list (2026-12-08)
No migration. Every column name on the desk now filters as well as sorts.
- **A list loaded WHOLE filters in the browser** (`useColumnFilters`): First
  Monthly, Delinquent, Tagged Closers, the My Stats call log, Support &
  Retention, and the four CASE lists. In Progress / Follow-ups / Saved / Not
  Saved are no longer paged: `SupportWorkspace` drains `GET /support/cases`
  (200 a request, advancing by the rows RECEIVED) and sorts in the browser, so
  the columns that come from the joined sale (phone, monthly date, policy
  status) filter too -- the server could never have filtered on them.
- **A PAGED list is filtered by the SERVER**: Cancelled / Active / Client
  Policies. The screen sends `f={"<column key>":"<value>"}` and asks
  `GET /support/policies/facets?column=<key>` for a column's values.
  `policyQuery()` builds the query for BOTH, so the values offered and the rows
  returned cannot disagree; a facet is counted from the rows the OTHER filters
  leave. `POLICY_FILTER` maps a column KEY to what it reads (never a column
  name from the client; an unknown key is ignored). `'__none'` = blank.
  Vehicle filters by MAKE, case-folded. Policy Number = `policy_number`, else
  `reference_no`, as the grid prints it. A column lists at most 400 values
  (`FACET_MAX`) and says so -- names and phones are what the Search box is for.
- **Retention** is not a sale column: `retentionMap()` reads the callers'
  cases and the filter becomes `id IN (...)`. More than 300 ids answers 400
  pointing at the In Progress / Saved / Not Saved tabs.
- **`applyPolicyFilter` is NOT async and must not become so.** A supabase query
  is a thenable: returning one from an async function, or awaiting it, RUNS it
  and hands back rows instead of the query (`x.order is not a function`). The
  retention map is read by the caller first. `policyQuery` returns `{ q }` for
  the same reason.
- Frontend: `PickTh` takes `loadOptions` (async, asked each time the list
  opens) + `valueLabel`; `usePolicyFilters(baseParams, labelOf)` holds the
  picks. The server sends keys; `policyFacetLabel` words them.
- Not filtered: the Agent Report table, "How calls ended" and the client table
  in Client Policies (summaries, sort only).
- Tested 2026-12-08, read-only on the live DB: for every column of all three
  views the values' counts add up to the list total and picking a value returns
  exactly its count (43 checks). NOT clicked through in a browser.

### Card confirmation before a sale is sent (mig 367, applied 2026-12-08)
A NEW sale does not go on Submit: `SaleForm` holds the checked payload and
opens `components/Closer/CardConfirmDialog.jsx`. The closer answers, with the
customer: name on card same as the customer (Yes / No), mailing address same
as the billing address (Yes / No), card number + expiry. **No CVV, ever** --
there is no box, no column, and `clean()` refuses a payload that carries one.
- **Both questions are Yes / No with nothing pre-picked.** A tick box cannot
  tell "not the same" from "nobody answered". "No" asks for the other value.
- **The popup is in `SaleForm`, so every door that creates a sale gets it**
  (StaffShell, ManagerShell, the two closer dashboards). An edit
  (`existingSale`) skips it. A refused sale (409) reopens it with what was
  typed (`cardDraft`, memory only).
- **The server does NOT require it** (`POST /sales` validates one when sent,
  400 `CARD_CONFIRM_INVALID`): a hard requirement would refuse every sale from
  a browser tab on the previous build, and bulk upload has no popup.
- **The number never touches `sales`** (read by every role, exported,
  snapshotted by the audit trigger, copied to transfers). It goes to
  `sale_card_confirmations` (service-role only), AES-256-GCM in
  `backend/utils/cardConfirm.js`, the sale id bound in as additional data.
  Last 4 + brand are in the clear. A multi-car submit writes one row per sale.
- **Key**: env `CARD_CONFIRM_KEY` (64 hex) when set; otherwise one generated
  once into `app_secrets` `card_confirm.key`. Each row records `key_id`
  (`env` | `db`), so setting the env key later does not orphan older rows.
  Today it is `db` -- the key sits in the same database as the data.
- **Readers**: superadmin, compliance_manager, support agent (own clients),
  support manager. Decided by `canView()`. NOT the closer, managers or
  readonly_admin. Two doors: `GET /sales/:id/card-confirmation` (+ `/reveal`)
  for compliance / superadmin, shown in `SaleDetailDrawer`;
  `GET /support/policies/:saleId/card` (+ `/reveal`) for the desk, shown on
  `PolicyScreen` (`work.can_card`). One hook: `hooks/useCardConfirmation.js`.
- **The full number is a second call and every one is logged**
  (`sale_card_views`; the log line is written FIRST -- no record, no number).
  The screen drops it again after 30 seconds.
- `save()` never throws: the sale is already made. The response carries
  `card_confirmation_saved`. `errorHandler` redacts `card_confirmation`.
- This is the proper place for what mig 350 pulled out of chat. Nothing else
  may store a card number; free text here is refused if it holds one.
- Tested 2026-12-08: 15 unit tests + 26 in-process checks on the live DB with
  the 4242 test card on one sale (cleaned up). NOT clicked through in a browser.

### Payment confirmation: a switch, and more than a card (mig 368, applied 2026-12-08)
The mig 367 popup is now **Business Rules -> Payment Confirmation**
(`PaymentConfirmRules.jsx`, superadmin). `business_config`
`sales.payment_confirm` = `{ enabled, methods: [{ key, label, kind, enabled }] }`.
- **Never saved = ON with Card + Bank account**, and so is an unreadable value
  or a failed fetch: the requirement must not vanish by accident. ON with every
  mode off = OFF (nothing to ask). `settings()` in `utils/cardConfirm.js` and
  `resolvePaymentConfirm()` in `hooks/usePaymentConfirm.js` are TWINS.
- **OFF**: `SaleForm` sends straight away, and `POST /sales` ignores a
  `card_confirmation` a stale tab still sends (`isEnabled(req.user.company_id)`)
  -- nothing checked, nothing stored. Per-company override works like every
  other rule (scope picker).
- **A mode's KIND decides the boxes** and is fixed once the mode exists:
  `card` (billing question + number + expiry), `bank` (routing + account
  number), `other` (typed details: Cheque, Zelle ...). A superadmin adds modes
  of any kind; the billing-address question is asked for a card only.
- Storage is the same table. `card_enc` / `card_last4` hold WHICHEVER number
  is the secret one (card or bank account) -- the names stay because deployed
  browsers and the 367 backend write them, and the payload key is still
  `card_confirmation` (no `kind` sent = card). `routing_number` is in the
  clear: it names a bank, not a person. `kind='other'` locks nothing
  (`card_enc` NULL) and its reveal answers 404.
- `method_label` is snapshotted on the row: renaming or removing a mode never
  changes what an old sale says.
- **`NULL ~ 'regex'` is NULL, and a CHECK passes on NULL.** The first 368 let a
  bank row through with no routing number; the constraint now says
  `IS NOT NULL AND ~`. Found by the live check, not by reading.
- `save()` always writes `kind`: an upsert over a row of another kind must not
  keep that kind. (Card-only retry without the 368 columns on 42703/PGRST204.)
- Readers see "Payment confirmation" via `paymentView()` in
  `hooks/useCardConfirmation.js` (one shape for the drawer and the support
  policy screen).
- Tested 2026-12-08: 26 unit tests + 10 in-process checks on the live DB (bank,
  other, card on one sale, cleaned up). The live setting was read, never
  written. NOT clicked through in a browser.

### Payment confirmation: "do you have the details?" Yes / No (mig 369, applied 2026-12-09)
The popup's first question after the payment mode is now **"Do you have the
card / bank account / payment details to enter for this payment?"** Yes = the
usual boxes. No = nothing more is asked and the sale goes with the mode alone.
- **Every mode asks it by default.** A superadmin unticks **Closer may answer
  No** on a mode (Business Rules -> Payment Confirmation) to make its details
  required again. `methods[].optional`, true unless saved as a literal `false`
  -- in BOTH twins (`settings()` / `resolvePaymentConfirm()`).
- A "No" is stored as a row with `number_given = false`: mode + label + who +
  when, and NOTHING else (no name answer, no number, no last four). `name_same`
  lost NOT NULL for that; the CHECK still demands it on every full row.
  Readers see "Card details: Not entered. The closer answered No." and no Show
  button (`paymentView`); `reveal` answers 404.
- `POST /sales` refuses a "No" for a mode marked must-be-entered
  (`cardConfirm.maySkip(cfg, value)`, 400 `CARD_CONFIRM_INVALID`). `load()` is
  the one settings read; `isEnabled()` is built on it.
- **This makes the card number skippable by any closer**, by the operator's
  choice. To require it again: untick the switch per mode.
- `save()` always writes `number_given` (an upsert over a full row must not
  keep its number -- it does not: checked). Retries without the column only
  for a full confirmation.
- Tested 2026-12-09: 32 unit tests + 15 in-process checks on the live DB on one
  sale (cleaned up, 5 rows before and after). The live setting was read, never
  written. NOT clicked through in a browser.

### Delinquent = policy ACTIVE and payment NOT received (2026-12-09)
No migration. The operator stopped uploading the Delinquent report, so the tab
now stands on the 1st Monthly Status alone, and the rule is stated once:

| policy | first monthly | where |
|---|---|---|
| active | received | nowhere to call (First Monthly -> Approved) |
| active | NOT received | **Delinquent** + First Monthly -> Declined: call |
| cancelled | received | Cancelled list only |
| cancelled | NOT received | Cancelled list only: **nobody calls** |

- `GET /support/delinquent` drops a REPORT row whose CRM sale is not
  `closed_won` (10 of the 50 current report rows on the day). Status rows were
  already active-only. A report row that matches no CRM sale has no status to
  judge and still shows to those who see unmatched rows.
- `listFirstMonthly`: a cancelled policy with a declined status has
  `group: null` -- it is on "All" only, not on the Declined tab. Approved /
  Other are records, not call lists, and keep their cancelled rows. Due today
  never held a cancelled policy (`stepStates` makes every open step N/A).
- **The status prints the day it was last changed** (`first_monthly_steps.
  done_at`, rewritten by every agent edit and every report write that changes
  it): under the status on First Monthly, beside it on Delinquent, and a
  "Status changed on" CSV column in both. `dayOfStamp()` in `supportFormat.js`
  prints a TIMESTAMP's day in US Eastern; `day()` is for a bare date only.
  The full old -> new trail is still the policy History (mig 364 log).
- Report upload still works if it is ever used again; nothing was removed.
- Checked read-only on the live DB (3,406 first-monthly rows, 45 declined, 0
  cancelled among them today). NOT clicked through in a browser.

### Support desk: Work Log (2026-12-09)
No migration. Tab **Work Log** on the agent desk (beside My Stats) and in
Support Reports (after Support & Retention): one line per action -- when, who,
where on the desk, what, before, after, and why (the note typed).
- **Nothing is stored for it.** `backend/utils/supportWorkLog.js` reads the
  records each part of the desk already keeps and puts them on one timeline:
  retention calls, cases (opened / saved / not saved), closer tags and replies,
  `first_monthly_step_log` (+ steps written before mig 364, which have no log
  line), `support_notes`, a policy cancelled by an agent (`policy_events`),
  card views (`sale_card_views`), and for an admin the report uploads and
  client assignments. A new kind of work = one reader there + a `KINDS` entry.
- `GET /support/worklog` (behind `gate`): EVERYONE on the desk gets every
  agent's work (operator's call, same day -- the first build showed an agent
  only their own), scoped by `access.clients` (an agent's own ticked clients;
  none = empty); upload / assignment lines only for a reviewer. Dates are ET
  days; none = the last 7 days, `all_dates=1` = everything. A source that
  fails is named in `skipped` and the rest still answers.
- UI `components/Support/WorkLog.jsx`: `SxDateRange` asks the server; search
  and every column header (`useColumnFilters` + `PickTh`) filter the loaded
  rows. Export only from Support Reports (audited, like the other tabs).
- "Not Saved" has no timestamp of its own (the case's `updated_at`), and a
  status written by an uploaded report shows "Uploaded report" as who.
- Tested 2026-12-09: 9 unit tests + 19 read-only in-process checks on the live
  DB (666 lines all-time for the admin). NOT clicked through in a browser.

### A timeline event names the person who DID it (mig 370, applied 2026-12-09)
`fn_log_policy_event` credited every status change to
`COALESCE(compliance_reviewed_by, last_modified_by, ...)`. `compliance_reviewed_by`
is whoever APPROVED the sale and it stays on the row, so a policy cancelled
later by a support agent (or by a second compliance user) read as cancelled by
the approver: all 18 support-desk cancellations said "MIS Compliance".
- Now the reviewer is the actor only when THIS update stamped the review
  (`compliance_reviewed_at` / `_by` changed: approve, return). Otherwise it is
  `last_modified_by`, which `stampActor` sets to the caller on every route.
- 370 patches that ONE expression in place (a `DO` block doing `replace()` on
  `pg_get_functiondef`, raising if the text is missing), so the rest of the
  live function cannot drift from a retyped copy.
- The 18 past events were re-credited from the sale's own `edit_history` entry
  (`role='support_agent'`, same request, within 10 s). Originals in
  `policy_events_backfill_370`.
- The sale's `edit_history` and `last_modified_by` were always right; only the
  timeline was wrong. Every other past cancellation was then checked against
  `field_audit_log.changed_by` (same second): all 45 compliance ones were
  already right, and ONE more was wrong (a resell-flow move to
  `compliance_cancelled`), fixed by id into the same backup table -- 19 rows.
  `approved` events are NOT comparable that way: the approve routes do not
  stamp `last_modified_by`, so the audit log names a stale editor there and
  the reviewer stamp is the truth.
- Verified in a rolled-back transaction: cancel by an agent -> the agent;
  approve by a reviewer -> the reviewer. The Work Log's "Policy cancelled"
  lines appear because of this (they key on the event's actor).

### Sale copy buttons: sheet-style columns (2026-12-10)
No migration. The drawer's copy row (`components/Shared/SaleCopyBar.jsx`,
catalog `utils/saleCopyFields.js`, presets in `business_config`
`copy_presets.sale`).
- **A preset key this build does not know is a BLANK column, never a dropped
  one** (`readPresets` and the editor's save): dropping it shifts every later
  cell one column left in the sheet.
- **A sheet's format is its own field beside the plain one**, so one button
  changing never changes another: `sale_date_dmy` (9-Dec-2026), `project_code`
  (last word of the client, upper-cased), `call_type` (client's first word +
  plan family before the dash), `pay_years` (Payment_Duration months / 12),
  `monthly_usd` / `yearly_usd` (x 12) / `total_usd` (x months paid),
  `sheet_status` (closed_won = "Closed"), `dp_comment` ("DP$100"),
  `cancel_status`, `payment_duration`, `team_lead`. Money ones are `fin`.
- `team_lead` reads `team_lead_name` from `GET /sales/:id` (`teamLeadName()`:
  the fronter's team lead, else the fronter company's oldest active
  company_admin). The copy bar fetches it when the sale opens -- BEFORE the
  click, because the clipboard write must stay inside the click.
- The "TMC Sheet" preset (id `preset_mxf9iph6`, 23 columns) was set from the
  operator's own sample row; its Team Lead cell is blank on purpose (the sheet
  fills it).
- The editor is PORTALLED to `document.body`: the drawer panel is animated with
  a transform, so `position: fixed` inside it means fixed to the drawer.

### Work Log row colours (2026-12-10)
No migration. A third group in `support.colors`: `worklog: { <kind>: hex | '' }`,
one key per `KINDS` entry in `utils/supportWorkLog.js` (so a new kind is
settable the day it is added). `cleanColors` falls back per key; a value saved
before this has no `worklog` and reads as the defaults. Class `sx-wl-<kind>` on
the row, generated by `buildColorCss`. Set in Support Reports -> Colours
(third box); `/support/me` sends `work_log_kinds` for it.

### Delinquent = policy CANCELLED and payment NOT received (2026-12-10)
No migration. **This REVERSES the 2026-12-09 section above** ("Delinquent =
policy ACTIVE and payment NOT received"); the operator chose it explicitly
(their "0 0": policy 0 = cancelled, first monthly 0 = not received).

| policy | first monthly | where |
|---|---|---|
| active | NOT received | First Monthly -> Declined: **call** |
| cancelled | NOT received | **Delinquent** (a record, off the call list) |
| any | received | First Monthly -> Approved |

- `GET /support/delinquent` = `first_monthly_steps` final in `DECLINED_KEYS`
  joined to sales in `CANCELLED`, client-scoped. One source; every row is
  `from: 'status'`. An agent cancelling a declined policy moves it there by
  itself; a status changed to a non-decline, or the policy made active again,
  takes it off.
- **The Delinquent REPORT is retired**: its box is gone from Report Files, the
  browser refuses the file by name and `POST /support/report-uploads` answers
  400 `DELINQUENT_RETIRED`. `support_delinquency`, `applyDelinquent` and the
  old uploads in the history are left in place, unread by the lists. The
  policy screen still shows a stored report row for a policy that has one.
- First Monthly lost its report-fed "Days late" column; its Declined tab is
  unchanged (active only -- `listFirstMonthly` already nulls the group of a
  cancelled declined row).
- On the day it shipped: 45 declined statuses, all on active policies, so the
  Delinquent tab opened EMPTY. That is the rule, not a fault.

### Support agents get Customer Lookup (2026-12-10)
No migration. `/api/customer-lookup` is in `SUPPORT_AGENT_APIS` (the fence), and
`SupportShell` shows a **Customer Lookup** button beside My Desk when
`GET /customer-lookup/my-access` answers `any:true` -- the same per-user gate
and the same lazy `CustomerLookupPanel` as StaffShell / ManagerShell. The view
re-checks the gate. The panel keeps the CRM's theme look on its own surface; it
is NOT restyled into the classic `.sx` desk.
- `customer_lookup.default_access` was people+vehicles+VIN ON for everyone on
  this day (the "all-off" note above is stale), so all 3 active support agents
  got the tool with no per-user row. One agent is shut out with an explicit
  `false` row in User Control Center -> Customer Lookup.

### Support desk: tick many values, and a date column asks for a range (2026-12-10)
No migration. One header (`PickTh` in `sxSort.jsx`) on every desk list.
- **A column's filter is `{ in: [keys], labels }` or `{ from, to }`** (days,
  either end open), never a bare string any more (`asFilter` still reads an old
  string kept in a `keep` ref). Ticking keeps the panel open; rows holding ANY
  ticked value pass; columns combine with AND.
- **A date column does not list its days**: From / To + shortcuts (ET days) +
  a "No date" tick. Date mode = the server said so (`date: true` on a facet
  answer), the value is a range, or every value in the column is `YYYY-MM-DD`.
  So a getter for a new date column must key on the ISO day (`dayCell`).
- Server (`readFilters` / `applyPolicyFilter`): `f[column]` may be a value, a
  list (max 100) or `{from, to}` on a `date: true` column. Several values =
  one `.or()` string; `fold` columns OR one `ilike` per value. Retention with
  "Not worked yet" ticked beside statuses = NOT IN the cases of the unticked
  statuses. Still NOT async.

### First Monthly: "All dates" is every policy (2026-12-11)
No migration. This REPLACES the mig 365 note "with no dates the list is still
the monthly window". With no policy dates, `GET /support/first-monthly` now
lists EVERY first-monthly policy (Approved / Declined / Other / All).
**Only "Due today" keeps the window** (monthly date today -7..+7, filtered in
the route after the read), so it still equals `runFirstMonthlyDigest`: a final
status is due from the monthly date on and never "missed", so without the
window every old policy with no status would sit on Due today.

### Support desk: a superadmin can reset a policy's support work (2026-12-11)
No migration. `POST /support/policies/:saleId/reset-work { reason }`,
**superadmin only** (not the support manager, not compliance). It DELETES the
policy's `retention_cases` (calls cascade) and `retention_tags`, so the policy
is "not worked yet" and any agent can claim it. Built for test entries. Sale,
first-monthly steps and notes are untouched; one `support_notes` comment
records who and why. Button **Reset Support Work** on the policy toolbar
(`work.can_reset`), reason asked in a prompt. This is the one place logged
retention work is deleted.

### A sale's status change is told to everyone concerned (2026-12-11)
No migration. `onComplianceUpdate` (fired by `complianceUpdateSale`, so both
compliance's single-sale update and the support desk's cancel) now takes
`actorId` / `actorDept` / `fromStatus`. When the STATUS changed, the
`compliance_updated` notification also goes to every compliance_manager, every
superadmin, the support agents holding the sale's client, the support managers,
and the sale's closer + fronter (`statusChangeAudience`). One row per person,
never to the actor. An edit that does not change the status still goes to the
company's managers only. NOT wired: `POST /compliance/sales/bulk-status` (a
bulk run would ring everyone once per sale).

### NO DEDUPED NOTIFICATION HAD EVER BEEN SAVED (2026-12-11)
Reported as "the confetti does not show for the fronter". The confetti fires on
the realtime INSERT of a `sale_approved` bell row, and that row was never
written -- for anyone. `notifications_dedup_key_idx` is a PARTIAL unique index
(`WHERE dedup_key IS NOT NULL`); `upsert(..., { onConflict: 'dedup_key' })`
cannot target a partial index, so every such write answered 42P10 and the
caller only logged a warning. 0 rows with a dedup_key, ever: 109 approvals in
the last 7 days, zero `sale_approved` rows. Push still went out, which hid it.
- Fix is code only: `insertDeduped()` in `utils/notificationService.js` does a
  plain insert and treats 23505 as "already there" (batch -> row by row). Never
  bring the upsert back while the index is partial.
- Events that START arriving in the bell with this: sale approved, sale
  awaiting review, duplicate-lead alerts, quota milestones, the manager copy of
  each.
- **`notifyUsers` dedups per HOUR** (`<dedupBase>_<uid>_<hour>`) and reads
  `dedupBase`, never `dedupKey`. A job that re-finds the same fact every run
  (quota milestones, every 10 min) must pass `dedupPermanent: true` (key without
  the hour) or it rings once an hour -- which only became visible once deduped
  rows were saved at all. Payment reminders passed `dedupKey`, which was
  ignored: 9,164 undeduped rows Jul-Sep.
- **Compliance is reached with `complianceIds()`, never
  `getUserIdsByLevel(<sale's company>, ['compliance_manager'])`**: each
  compliance login belongs to ONE company (its own), so the company-scoped
  lookup finds nobody. "Sale awaiting review", "new resell in review" and
  "payment at risk" reached no reviewer until this.
- Prove it read-only: `EXPLAIN INSERT ... ON CONFLICT (dedup_key) DO NOTHING`
  raises 42P10 at plan time.
- `linkedManagerIds(sale, ctx)`: fronter company's floor managers, the closer's
  OWN company's managers (a sale is filed under the fronter company), and the
  team leads of both. Used by the status-change audience and by the approval's
  manager message.

### SPIFF notifications (2026-12-11)
No migration. A SPIFF had NO notification of any kind. `utils/spiffNotifier.js`:
- `onSpiffStarted(campaign)`: one `spiff_started` bell entry per participant
  (`resolveParticipants`, the creator left out) when a campaign is created
  active or a draft is switched on (`routes/spiff.js`).
- `sweepSpiffTargets()`, every 10 min from `utils/scheduler.js`: for campaigns
  open RIGHT NOW with an auto source, whoever has `value >= target_value` gets
  `spiff_target_hit` once, and the creator hears of each winner once. Manual
  campaigns are skipped (`getProgress` answers null).
- Every key is `dedupPermanent` (progress is live, the sweep re-finds winners).
- `spiff_target_hit` fires confetti by default (`DEFAULT_CELEBRATIONS`), is in
  Business Rules -> Celebrations, and both types are in the PWA event matrix.
- `POST /spiff` with no `metric_source` now means `sales`, not `manual` (343).
- State on the day: 9 campaigns, all `sales`, none open (newest ended
  2026-10-01; `status` stays 'active' after the window, by design).

### A notification jump happens ONCE (2026-12-11)
Reported as "after a sale is approved the tab switching does not work".
ComplianceShell's deep-link effect depended on `[focus, TABS]`; `TABS` is
rebuilt on every render (its memo depends on `isEnabledStrict` /
`hasPermission`, new functions each render) and a focus target lives 5 minutes
(`NAV_TTL_MS`). So for five minutes after clicking a sale notification, every
tab click was pulled back to Sales. It surfaced the day sale notifications
started reaching the bell. Fix: a `jumpedFor` ref keyed on `focus.ts`.
ManagerShell / StaffShell / AdminPanel depend on `[focus]` alone and were
never affected. Any new deep-link effect must be once-per-`focus.ts`.

### Add Another Car, audited (2026-12-11)
No migration. `SaleForm` `extraCars` -> `POST /sales` `additional_cars`: one sale
row per car, one `sale_group_id` per submit, per-car fields =
`form_fields.repeats_per_car` (15 today: VIN, year/make/model, miles, client,
plan, payments, Monthly_Date, reference no, duration, disposition, sale date).
Live state: 194 bundles / 407 sales, every one on one transfer with its own
reference no; client and sale date land per car (the denormalising trigger
reads each row's own `form_data`); the payment confirmation is stored once per
sale of the bundle. `PolicyNumber` is NOT per car: car #2+ gets none until
someone edits that sale.
- **The cars of one submit are checked against each other** (form + server):
  the same Reference No twice was a raw 500 from the unique index; the same
  VIN for the same client twice is one car keyed twice, and the VIN rule (091)
  silently retired one of the two -- 6 of 194 bundles. Same VIN under a
  DIFFERENT client is still allowed.
- **Post-date on ANY car asks for the charging date** (`anyPostDate`); before,
  only car #1's disposition was read. The server puts `charge_at` only on the
  post-dated cars of the bundle.
- Not changed: the DUP_FINGERPRINT check against the transfer's EARLIER sales
  still reads car #1 only, and the transfer is marked completed before the
  guards run (a refused sale leaves it completed until the retry; 1 such
  transfer in 30 days).

### Compliance Sales: the support desk's result is a filter and a badge (2026-12-10)
No migration. `GET /compliance/sales` takes `support_status` (comma list of
`in_progress` / `saved` / `lost`, mapped to `retention_cases.status`
open / saved / lost) and puts `support_case { status, agent_name, updated_at }`
on each row of the page (latest case wins; best-effort). SalesTab: an
**All support** multi-select after All closers (every role on the tab, also in
the export params and Clear all) and a "Support: Saved" pill beside the status.
- The filter is `id IN (case sale ids)`, newest 1,000 cases. Read-only: the
  desk still never writes a sale.
- **Under the support filter the date range is the day the CASE last changed
  (ET), not `sale_date`.** By sale date "This month" showed 4 of 18 saved
  policies -- a policy saved this month was sold months ago. The sale-date
  filter is skipped while `support_status` is set.

### A readonly admin reads what a superadmin reads (2026-12-12)
No migration. Reported as "Teams and Team Performance for the readonly admin".
- **`isSuperAdmin(userId)` is FALSE for a readonly admin**, and they have no
  company assignment, so any read gated on "superadmin OR company member"
  refuses them. Teams answered 403 and Team Performance (`/quotas/report`)
  opened empty with no company picker. Reads now also accept
  `roReadsCompany(req, companyId)` (`utils/readonlyGovernance.js`): a readonly
  admin, inside their governance companies. **Reads only** -- never put it on a
  write path; `readonlyGuard` refuses writes before the route runs.
  A new admin read that tests `isSuperAdmin` needs the same line.
- `TeamManager` treated every non-manager as a team LEAD (tree rooted at the
  teams they lead = nothing). A readonly admin now gets the whole tree and the
  company picker; the edit buttons stay on `canManageTeams`.
- **A tab missing from `config/adminTabs.js` cannot be granted**: an RO with a
  chosen tab list only gets ids from that catalog. `quota_report` (sidebar
  label "Team Performance") and `cc-qa` were in `navItems` but not there. Any
  new `isSAorRO` nav item must be added to the catalog too.
- Export areas gained `reports`, `support`, `qa`. The server gate keys on the
  export's DATASET, so `AREA_OF_DATASET` maps a dataset to its switch
  (`company_reports` -> `reports`, `support_retention` -> `support`, ...);
  `exportAreaOff()` is the one test, used by `egressGuard` and `canExportArea`.
- **The account itself** (Readonly Admins -> a person -> Account):
  `PUT /readonly-admins/:userId/account` (name + sign-in email), `/password`,
  `/suspend` (Supabase `ban_duration`; an open session lasts until its token
  expires, up to an hour -- Revoke removes the access). All three go through
  `roTarget()`, which refuses a superadmin and anyone who is not a readonly
  admin. The ordinary user routes key on an assignment id and could not reach
  these logins at all.
- Role defaults can now set the hidden buttons too (the server already stored
  `controls` in the template; the screen never sent it).
- Still superadmin only, on purpose: Readonly Admins, User Control Center, Data
  Egress, IP Access, Connections, VICIdial, Dialers (they hold keys or decide
  who has access), and the tools whose servers refuse a readonly admin.
- NOT clicked through in a browser; no readonly admin's settings were changed.

### The other admin tabs open for a readonly admin too (2026-12-12)
No migration. An audit of every tab a readonly admin can be given found ~15
screens the server refused them (same cause as Teams: `isSuperAdmin()` is false
for them and they have no company). Two helpers in `utils/readonlyGovernance.js`:
- **`roReadsAll(req)`** -- a readonly admin, on a GET, whose companies are NOT
  restricted. Used where a list is not filed under one company and cannot be
  cut to theirs: uploads + sale-uploads (router gate), announcements, marquee,
  spiff (`superadminOnly` / `manageAccess`), feature-flag matrix, portal admin
  lists, `sale-configs/usage`, `forms/templates`, `disposition-configs/all`,
  chat attachment settings, `GET /users` without a company, training
  (`listCompany`, `viewerMode`, `/my-scope`, `/companies`) and `can()` in
  `utils/moduleAccess.js`. It is false for any write, so a guard shared by a
  GET and a POST stays closed for the POST. **A readonly admin restricted to
  named companies does not pass** -- those tabs stay closed for them rather
  than show other companies.
- **`roUnmasked(req)`** -- every company AND customer details AND amounts on.
  Lead Search and the Data Analyzer print customer data and cannot mask, so
  they open only for such a readonly admin.
- **The Data Analyzer reads with POST.** `readonlyGuard` refused all four
  (`/query`, `/breakdown`, `/field-values`, `/export`), so the tab opened and
  every result failed. They are in `READ_POSTS` (exact paths, `roUnmasked`
  only). `send-batch` and the presets are real writes and stay refused.
- `requireFeature()` lets a readonly admin through: with no company a
  per-company switch could only fall to the catalog default.
- Company detail: `GET /users?company_id=` uses `roReadsCompany`; the overview's
  amounts follow the readonly admin's own "See financial data" switch.
- Training `/my-scope` answers `superadmin: true` (picker + All companies) but
  `can_manage: false` for a readonly admin.
- Left closed: the per-user permission / feature override modals and the
  access-template routes in `users.js` (they only feed write forms).
- Read from code + module load + tests. NOT clicked through as a readonly admin.

### Readonly admin: Viewer preset + what they may change (2026-12-12)
No migration. Readonly Admins -> a person.
- **Viewer preset** (`viewerPreset()` in `ReadonlyAdminManager.jsx`): every
  eligible tab except `business-rules` and `features` (dialer tabs are
  superadmin-only and were never eligible), export OFF, every hidden-button
  control whose key says delete, and NO write grants. It only fills the form;
  nothing is saved until Save.
- **"What they may change"** = `readonly_admin.writes.<uid>` (else
  `defaults.writes`), a list of `<area>.<change|delete>` keys. ONE catalog:
  `backend/utils/readonlyWrites.js` (`AREAS` = API prefixes per area,
  `matchWrite(method, path)`). A DELETE, or a path saying delete / remove /
  purge / destroy, is `delete`; every other write is `change`. A new write
  route under a listed prefix is covered by itself; a new area = one entry.
- **Enforced in `readonlyGuard`, not in the routes.** A ticked write runs that
  ONE request as a superadmin: `req.user.role = 'superadmin'` plus
  `superFor` in the request context, which `isSuperAdmin(userId)` honours for
  that user id only. `req.user.acting_readonly` marks it, and every granted
  write is logged to `readonly_activity_log` (`granted_write`).
- **Never grantable** (not in `AREAS`, or in `NEVER`): readonly-admin settings,
  IP access, data egress, connections, dialers, branding, data cleanup,
  payouts, module designations, impersonation, card data, per-user permission
  / feature overrides.
- **No escalation** (`escalates()`): refuses `business_config` keys
  `readonly_admin.*` / `security.*`, and any role or role assignment that
  resolves to superadmin / readonly_admin.
- **Grants do nothing for a readonly admin restricted to named companies**: a
  write as superadmin is estate-wide and cannot be cut to their companies.
- Frontend: `roCanWrite(area, kind)` from `AuthContext`. Wired on compliance
  SalesTab (edit vs delete separately) only; elsewhere a button already shown
  to a readonly admin starts working when ticked, and a button gated on
  `role === 'superadmin'` stays hidden. `companies.member_delete` is a new
  hidden-button control. The role-defaults panel does not send `writes` yet.
- Tested: 9 unit tests + a 15-case in-process run of the guard (stubbed
  governance, no DB). NOT clicked through in a browser; no readonly admin's
  settings were changed.

### The Records row opens for a readonly admin (2026-12-12)
No migration. `hasRoleAccess` pins a readonly admin to `/admin`, but the admin
sidebar's Records and QA Department rows navigate to `/compliance`, so the
click bounced straight back and read as a dead button. `ProtectedRoute`
(`App.jsx`) now lets a readonly admin onto the compliance route when they hold
at least one of `cc-sales` / `cc-transfers` / `cc-callbacks` / `cc-qa`.
- Inside `ComplianceShell`, `RO_TAB_NAV` maps those four tabs to their tick; an
  unticked one is not shown. Every other compliance tab has no tick of its own
  and shows. The brand click takes a readonly admin back to `/admin`.
- The server already admitted a readonly admin to `/api/compliance/*` and
  still refuses every write (`readonlyGuard`).
- NOT clicked through as a readonly admin.

### Support desk: the 1st Monthly Status is set from the policy screen (2026-12-12)
No migration. Toolbar button **1st Monthly Status** on `PolicyScreen` (and a
"1st Monthly Status" field in Details), for ANY policy -- active or cancelled,
inside the First Monthly window or not. It is the lists' own dialog
(`StepDialog`, step `final`) and the lists' own route
(`POST /support/first-monthly/:saleId/steps`, which never refused a cancelled
policy), so nothing is stored differently: First Monthly Approved / Declined /
Other, the Delinquent tab (cancelled + declined), the History and the Work Log
re-derive from the same `first_monthly_steps` row. `work.can_fm_status` =
`access.canWork`; `fmCfg` = `me.first_monthly`, passed by `SupportWorkspace`.
NOT clicked through in a browser.

### First Monthly: a Status date filter (2026-12-12)
No migration. A second `SxDateRange`, **Status date**, beside Policy date on
First Monthly: the day the 1st Monthly Status was last changed
(`steps.final.done_at`, as a US Eastern day). It filters the LOADED tab in the
browser, before the column filters, so Export writes what is shown. A policy
with no status yet has no such day and drops out. The tab counts come from the
server and still count every policy (the note under the bar says so). Kept in
`fmKeep.statusRange`. NOT clicked through in a browser.

### HRMS second step: agent figures out, roster + leave in (mig 371, applied 2026-12-15)
The hourly approved-sales push (`utils/hrmsSync.js`) is NOT changed and is the
only thing HR pays from. Three extra per-link switches on `outgoing_links`, all
OFF by default: `send_metrics`, `read_people`, `act_on_deactivation`. Guide:
`docs/CONNECTIONS.md` section 5. UI: `components/Admin/Connections/HrSecondStep.jsx`.
- **Figures** (`utils/hrmsMetrics.js`, hourly): per person, per day (35 days)
  and per month (this + last), POST `/api/v1/connect/crm/metrics`. Metric names
  are FIXED with the HRMS (`METRICS`); a new one must be agreed there first.
  Days are **Asia/Karachi**, the sales push's rule, NOT the reports' US Eastern.
- **The HRMS removes what a call's `window` covers and its items do not name.**
  So every call holds ALL items of its own window + metric names: split by
  metric name, and a metric over 1,000 items by runs of DAYS (`buildCalls`).
  Never by people, and never send after a partial read.
- `sales_cancelled` / `chargebacks` are one number per person (closer + fronter
  sides summed, `asCloser` / `asFronter` in details): the HRMS key has no role.
- One item per person: every profile dialer id, then dialer users seen on
  their own transfers. No id at all = not sent, listed in `metrics_result`.
- **People** (`utils/hrmsPeople.js`, every 30 min): roster + `/people` into
  `hrms_people`, matched to a CRM user by dialer id. `GET /api/hrms/people`
  feeds `hooks/useHrPeople.js` + `components/Shared/HrBadge.jsx` (User Control
  Center, distribution `UserPicker`). Leave TYPE is never sent to the browser.
- **The HRMS answer shapes** (confirmed by the HRMS side 2026-12-15): roster =
  `{ data: [...] }` with `status` active / pending / inactive and NO leave or
  left fields; people = `{ data: [{ externalId, found, employee: {...} }] }`, the
  person NESTED under `employee`. `pending` is hired-not-started: never "left".
  `upcomingLeave` holds pending requests too; only `status: approved` is kept.
  Each account has a `context` ("" for most): the people read asks per context
  as the roster states it; figures are sent with "" only and a non-empty one is
  reported in `people_result.contexts`, never guessed.
  `X-HRMS-Timestamp` is unix seconds; anything else is refused.
- **A webhook is a nudge, never a fact**: `POST /api/hrms/hook/<token>`
  (`routes/hrms.js`, public, raw-body HMAC, 5-minute tolerance, event id =
  primary key of `hrms_events`) only triggers the same pull a few seconds later.
- **Left in HR but active in the CRM is FLAGGED, not disabled** (operator's
  decision). `act_on_deactivation` is built and off; its three guards
  (`disableCandidates`): never superadmin / readonly_admin, never someone any
  HR record still lists active, never more than 5 in one pull. It never
  re-enables anyone.
- Env-only links (`HRMS_URL` / `HRMS_API_KEYS`) have no switches: figures and
  people need a link added on screen. Same url + key as env = sales still sent once.
- QA scores are NOT relayed: the QA platform sends them to the HRMS itself.
- Dry run 2026-12-15 (read-only): 4,790 figures, 131 people, 6 calls; 21 CRM
  people with figures have no dialer id. Nothing has been sent: no link is
  switched on. NOT clicked through in a browser; the HRMS answers (roster
  shape, webhook delivery) are handled tolerantly but untested against the real thing.

### Support desk: Charts on every list, "Refund Request" reads "Cancelled" (2026-12-16)
No migration.
- **The 1st Monthly Status option "Refund Request" is now labelled "Cancelled"**
  (`FINAL_STATUSES` in `utils/firstMonthly.js`). Label only: the KEY is still
  `refund_request` (0 rows used it on the day), still in `NEUTRAL_KEYS` (the
  "Other" tab), and a report's "refund request" reason still maps to it. It is
  a payment status, NOT the policy's status: it does not cancel the sale. The
  legacy key `cancelled` ("Customer cancelled") is a different, retired status.
- **Charts button** = `components/Support/SxCharts.jsx`, one component on every
  list: First Monthly, Delinquent, Tagged Closers, Work Log, My Stats, the four
  case lists, Cancelled / Active, Client Policies, Support & Retention, Agent
  Report. **The chart is the list**: it counts the rows on screen after tab,
  search, dates and column filters.
- Three feeds: `rows` + `cell` + `dims` for a list loaded whole (`cell` is
  `useColumnFilters().cell`, so a bar is worded as the column filter words it);
  `load` + `dims` for a PAGED list (the server counts through
  `/support/policies/facets`, the header filters' own endpoint); `charts` for
  numbers already counted (Agent Report). A new list = one `<ChartsButton>`.
- One measure, one fixed blue (`support.css`, not on the Colours screen). Day
  columns draw in date order, by month past 31 days; anything else longest
  first, top 12 + "Other".
- NOT clicked through in a browser.

### The notification panel fits a phone (2026-12-16)
`NotificationBell.jsx` hung a 384px panel from the bell's right edge
(`absolute right-0 w-96`), so on a phone it ran off the LEFT of the screen
whenever the bell was not the last item in the header. It is measured when it
opens: width `min(384, viewport - 16)`, shifted right by what would be cut
off, height capped to the room under the bell; re-measured on resize / rotate.
Measured, not `position: fixed`: a header with a backdrop blur becomes the box
that "fixed" is fixed to. NOT checked on a real phone.

### Support charts: Bars / Pie / Graph; an N/A box can be set (2026-12-16)
No migration.
- `SxCharts.jsx` has one switch for the whole dialog. **Pie**: at most 6 slices
  + grey "Other", fixed colour order `PIE` (validated for colour-blind
  separation with the dataviz validator; every slice is also named in the list
  beside it with count + share). **Graph**: a column of days is a LINE over
  time, anything else upright columns -- a line is drawn only where the order
  means something. Bars stays the default.
- **First Monthly: an N/A box is clickable for an agent.** `editable` was
  `canWork && state !== 'na'`, so a follow-up after "agreed", and every box
  (the 1st Monthly Status included) of a CANCELLED policy, could not be set
  from the list. N/A means "nothing is due", not "nothing may be recorded";
  `POST /support/first-monthly/:saleId/steps` never refused it. `stepStates`
  is unchanged: an N/A box with no result still shows N/A.
- NOT clicked through in a browser.

### Delinquent lives inside First Monthly; "Other" is only the status Other (2026-12-16)
No migration.
- **Delinquent is no longer a tab of its own** (agent desk and Support
  Reports). It is a button in the First Monthly strip, after All. The default
  export of `FirstMonthly.jsx` is now a small wrapper holding the tab: it
  renders `FirstMonthlyList` (the old component, `view` / `setView` as props)
  or `Delinquent.jsx`, unchanged, under the same strip. `fmKeep.view` may be
  `'delinquent'`, so the desk returns to it after a policy is opened.
  `GET /support/delinquent` and the rule (cancelled + declined) are untouched.
- **The Other tab lists the status "Other" and nothing else.** `finalGroup()`
  in `utils/firstMonthly.js` answered `'other'` for every `NEUTRAL_KEYS` entry,
  so "Cancelled" (key `refund_request`) and the four retired statuses sat on a
  tab named Other. They now have NO tab of their own (`null`): they are on All
  (and on Due today while a step is due). `DECLINED_KEYS` is unaffected.
- NOT clicked through in a browser.

### The status "Cancelled" is on Delinquent (2026-12-16)
No migration. `GET /support/delinquent` also lists every policy whose 1st
Monthly Status is "Cancelled" (key `refund_request`, `DELINQUENT_ALWAYS` in
`routes/support.js`), WHATEVER the policy's own status. Declined statuses
still need a cancelled policy. An active policy there has a blank "Cancelled
on". On First Monthly such a row is on All only (no tab of its own). Changing
the status to anything else takes it off. NOT clicked through in a browser.

### Closer tags: "Saved by closer" / "Not saved by closer" (mig 372, applied 2026-12-17)
- `retention_tags.closer_outcome` (`saved` | `not_saved` | NULL) + `outcome_by`
  / `outcome_at`. Set by the SUPPORT AGENT, not the closer:
  `POST /support/tags/:id/outcome { outcome }` ('' clears), behind `gate`,
  `canWork` only; own tags, or any tag in scope for an agent who is a viewer.
- **It is the closer's result and lives on the tag.** No `retention_cases` row
  is opened or changed, so it never counts in the agent's own Saved / Not
  Saved, the Agent Report or the case lists.
- UI: a "Closer tags on this policy" box on `PolicyScreen` (one select per tag,
  `work.can_tag_outcome`), and on Tagged Closers a "Closer result" column
  (select to change) + two tabs, Saved by closer / Not saved by closer
  (`GET /support/tags/sent?status=saved|not_saved`, counts in `counts`).
  One History line per marked tag.
- Allowed before the closer has replied (nothing forces the order).

### First Monthly: a Days column (2026-12-17)
No migration, browser only (`daysInfo()` in `FirstMonthly.jsx`).
- Declined status: today (ET) minus the 1st monthly date = "N days late".
- Approved: the day the status became Approved (`done_at`, ET) minus the 1st
  monthly date = "Charged N days after". For a status written by an uploaded
  report that day is the UPLOAD day, not the processor's charge date.
- "Cancelled" (`refund_request`) and "Other" count nothing. Sorts, filters,
  and is a CSV column.
- NOT clicked through in a browser.

### Support asks, compliance cancels; "payment charged by support" (mig 373, applied 2026-12-20)
**This REVERSES "THE ONE PLACE THE DESK CHANGES A SALE" (mig 365).** A support
agent no longer cancels a policy.
- `POST /support/policies/:saleId/cancel` (same path, same body) now files a row
  in `support_cancel_requests` (one PENDING per sale, `uq_support_cancel_pending`,
  409 `ALREADY_REQUESTED`) and notifies compliance (`support_cancel_request`).
  The sale is untouched.
- `GET /support/cancel-requests?status=` (+ `counts`) and
  `POST /support/cancel-requests/:id/decide { decision, note }`: compliance_manager
  / superadmin only. Approve claims the request first, then runs
  `complianceUpdateSale` **as the reviewer** (so edit_history and the timeline
  name the compliance person); a failed update puts the request back to pending.
  Reject needs a note. The agent is notified (`support_cancel_decided`). Both
  steps write a `support_notes` comment, so they show in the policy History.
- Compliance UI: `components/Compliance/SupportCancelRequests.jsx` at the top of
  the Review Queue: three KPI tiles (waiting / approved / rejected) that are
  also the filter, and Approve / Reject. Hidden while no request has ever been made.
- Desk UI: the button reads **Request Cancel**; the policy screen says a request
  is waiting / was rejected (`cancel_request` on `GET /support/policies/:id`).
- **Payment charged by support** = `support_payment_charged` (one row per sale,
  `charged` bool; unticking keeps the row). `POST /support/first-monthly/:saleId/charged
  { charged }`. A checkbox column on First Monthly and a field on the policy
  screen; tab **Charged by support** (`view=charged`, `counts.charged`); a
  "Payment charged" column on the case lists (Saved included). `chargedMap()` is
  the one reader.
- **Compliance Sales "Payment (Support)" column**: `support_payment` on each row
  of `GET /compliance/sales` = `Y` when the charged mark is on, else `N`. It
  does NOT need a saved retention case (changed 2026-12-20: 202 of the 227
  ticked policies were first-monthly charges with no case, so the first rule
  showed 19). Filter `support_payment=Y|N` (sale-date range skipped under Y)
  and an export column (`COLUMN_DEPS.sales.support_payment`).
- NOT clicked through in a browser; no request or mark was written by the build.

### Client Invoices -- superadmin report (mig 374, applied 2026-12-20)
Admin -> **Client Invoices** (`components/Admin/ClientInvoices.jsx`, API
`/api/client-invoices`, `routes/clientInvoices.js`). SUPERADMIN ONLY: the router
tests `isSuperAdmin`, the nav row and the renderer test `role === 'superadmin'`.
It is separate from the partner payout export (compliance Sales).
- **The list is not stored.** A policy is on it when its 1st Monthly Status is
  Approved (`first_monthly_steps` final in `PAID_KEYS`) AND support marked the
  payment charged (`support_payment_charged`, mig 373). 227 rows on the day.
- **Charged Date** = the day the status became Approved (`done_at`, US Eastern).
  For a status written by an uploaded report that is the upload day.
- Columns: Sale Date (was "Policy Date" until 2026-12-22; key still `policy_date`), Charged Date, CLI, CX Name, Client Name, DP Amount,
  Discount, Fronter, Closer, Company, Policy Number, Reference #, Invoice Sent,
  Invoice Date. One catalog (`COLS`) feeds the table, the sort and the CSV.
- **Discount** = `form_data->>clientdiscount` (form field "Offered Discount",
  added 2026-12-17; 21 sales carried it, none of the 227, so the column opened
  blank). A renamed field needs the key changed in the route.
- The server sends every row; search, the four pickers, invoice sent / not sent
  and the three date ranges (charged, policy, invoice) filter in the browser, so
  the export is exactly what is shown. CSV goes through
  `auditedCSV('client_invoices', ...)` (egress log).
- **The only write is the invoice mark**: `client_invoice_marks` (one row per
  sale: `invoice_sent`, `invoice_date`). `POST /client-invoices/mark
  { sale_ids, invoice_sent, invoice_date }` serves one policy and a bulk tick
  alike; ids not on the report are skipped. Sent with no date = today (ET);
  not sent clears the date. It never changes a sale.
- NOT clicked through in a browser; no mark was written by the build.

### Optimisation pass (mig 375, applied 2026-12-20)
Measured first (`pg_stat_statements`, `pg_stat_user_tables`, the Vite build),
changed only what the numbers named. Nothing else was touched.
- **`qa2_call` was ~75% of all database time** (stats since 2026-04-10): 15M
  sequential scans of a 416k-row, 1.3 GB table. Three lookups still had no
  index; 375 adds them (`CREATE INDEX CONCURRENTLY`, additive):
  `idx_qa2_call_sale` (3,777 ms -> 0.5 ms), `idx_qa2_call_custphone_twin`
  (1,951 ms -> 0.1 ms), `idx_qa2_call_hangup_pending` (70 ms -> 1.5 ms).
  `CONCURRENTLY` works through `execute_sql`, one statement per call.
- Every other table's queries were already in the tens of milliseconds. Left
  alone on purpose: the substring phone search on `transfers.form_data`
  (~280 ms; a trigram index would tax every dialer insert) and four large,
  nearly unused `qa2_call` indexes (`idx_qa2_call_unclassified` 92 MB,
  `_skipped` 67 MB, `_boxless` 14 MB) -- dropping an index is not additive.
- **The admin panel shipped every tab before painting the dashboard**: one
  1,224 KB file. Each tab is now fetched when first opened (`lazyRetry`), so
  the panel is 89 KB. `renderTab` wraps each tab in its OWN Suspense, inside
  the hub, so the sidebar / header / hub strip never blink.
- **`utils/lazyRetry.js` -- use it for every lazy screen, never bare `lazy`.**
  A deploy renames the built files, so a browser tab opened before the deploy
  404s on the first lazy screen it opens. `lazyRetry` reloads once (30 s guard
  against a loop) and the page returns on the same tab. The shells in `App.jsx`
  use it too; they had the same hole.
- Already fine, checked: static files are gzip + `immutable` for a year at the
  proxy, so no compression middleware was added.
- NOT clicked through in a browser.

### The other shells load their tabs on demand too (2026-12-20)
Same change as the admin panel, for QA2, Compliance, Staff, Manager and Support
shells. Shell file sizes: QA2 185 -> 8 KB, Compliance 151 -> 18 KB, Support
-> 5 KB, Staff 237 -> 179 KB, Manager 92 -> 77 KB.
- **`lazyScreen(factory, fallback)` in `utils/lazyRetry.js`** = `lazyRetry` plus
  its OWN Suspense, so it replaces a static import with no change to the JSX:
  same name, same props. Default fallback is loading rows (a tab); pass `null`
  for a dialog. It does not forward a `ref`.
- Only what is rendered CONDITIONALLY was converted (a tab, or a dialog behind
  an `open &&`). Left static on purpose: anything on the first paint, the
  always-mounted drawers, and **`SaleModal`** -- a closer opens it mid-call and
  it must never wait on the network.
- `QAShell.jsx` (QA v1) is 5,039 lines of inline tabs in one file (282 KB);
  there is nothing to import lazily. Splitting it is a rewrite, not done.
- A new shell tab: `const X = lazyScreen(() => import('...'))`, never a static
  import of a whole screen.
- NOT clicked through in a browser.

## QA v1 and QA v2 removed from the CRM (2026-12-20, mig 376)

The owner asked for both QA modules to be taken out: QA runs in its own app
(https://qa.vertexpakistan.com). **Every QA section above this one (QA
department, QA2 recordings, Unclosed outcomes, scorecards, "a manager reviews
calls", ...) describes code that no longer exists.** They are kept as history
of the data still in the database.

- **The QA USERS stay** (9 active `qa_agent` / `qa_manager` logins), so they can
  chat with the floor. They land on `shells/QAHomeShell.jsx`: the shared
  `AppHeader` (chat, mail, bell, profile, logout) and one card linking to the
  QA app (`GET /external-modules` `qa_url`). `/qa/*` and `/qa2/*` both go
  there; `roleRouting.js` is unchanged.
- Removed, frontend: `QAShell`, `QA2Shell`, `components/QA`, `components/QA2`,
  compliance "QA Department" (`QaAdminTab`, admin `cc-qa`), staff "QA Scores",
  Business Rules -> QA Scores, User Control Center -> QA, the QA view of the
  manager Reviews panel, QA columns in the manager report exports.
- Removed, backend: `/api/qa`, `/api/qa2`, `/api/qa-media`, the dialer ingest
  hook (`qa2VicidialIngestHook`, on `/api/vicidial/*` and in
  `utils/dialers/bridge.js`), every `utils/qa*.js`, `GET /reviews/qa`, and six
  scheduler jobs (worklists, recording poller, TRA vendor codes, auto-assign,
  retention, CRM-day).
- **The CRM no longer records dialer calls for QA.** That was ~75% of all
  database time (see the optimisation pass above). Mig 376 DISABLES the last
  writer, trigger `trg_qa2_transfer_to_tra` on `transfers` (not dropped).
- **Company Reports and agent performance show no QA.** `canSeeQa()` in
  `routes/companyReports.js` answers false, so `QA_FIELDS` are stripped for
  everyone; `stats.js` no longer reads `qa_reviews`. The screens already hide
  QA columns when no row carries one.
- **The database is untouched** apart from that trigger: every `qa_*` / `qa2_*`
  table, function and row is still there, unread. Dropping them (1.3 GB in
  `qa2_call` alone) is a separate, deliberate step -- back up first.
- Kept on purpose: the `external_qa` switch and the "QA" link out
  (`ModuleNavLinks`), the QA permissions in the role catalog, and
  `qa.live_notify` in `routes/vicidial.js` (off; no row sets it).
- Bridge route `'qa_only'` still names a dialer event that is not a transfer;
  it is now simply logged and dropped.
- NOT clicked through in a browser.

### Support desk: a policy opens at once (2026-12-22)
No migration. Reported as "20 seconds to open a policy". Measured first: the
policy route answered in ~1.7 s; the rest was the BROWSER.
- **First Monthly drew every row** (3,400 policies, ~150,000 elements). Opening
  a policy unmounts the list (all of it torn down) and Back fetched 680 KB and
  built it again. `components/Support/useRowWindow.js` draws the first 150 rows
  and more as the reader scrolls (a sentinel row keyed on the limit, plus a
  "Show more" button). **Only the DRAWING is limited**: filters, sort, counts,
  Charts and Export still get the whole list (`rows.sorted`), never `win.rows`.
  Its `resetKey` is tab + search + dates + filters + sort -- NOT the data, or
  logging one step would throw the reader back to the top. On First Monthly and
  the Work Log; any new list loaded whole must use it.
- **Back is instant**: First Monthly keeps its last answer, row count and
  scroll position in `fmKeep` (`data` / `dataKey` / `limit` / `scroll`), shows
  them at once and re-reads behind the screen.
- **`policyCache.js`**: pointing at a row asks for the policy 120 ms later
  (`warm(id)` on the row / name button), the click reuses that request, the
  next policy in the list is fetched ahead while one is open, and a policy seen
  in the last minute shows at once and is re-read. Memory only, 40 policies.
  `PolicyScreen.load(true)` (the open) accepts an answer under 5 s old; every
  `load()` after a change always asks the server.
- **`GET /support/policies/:saleId` is 3 trips, not 7** (1,710 ms -> 409 ms
  from the dev PC, same 5,669 bytes): everything keyed on the sale id is read
  TOGETHER WITH the sale; only the customer's other policies, the company and
  the names wait for it. Reading before `mayTouchSale` is safe -- nothing is
  sent unless it passes.
- Two small caches in `routes/support.js`: `agentClients()` (an agent's ticked
  clients, 30 s, cleared when they are saved; a failed read is never held) and
  names in `namesOf()` (5 min, found names only).
- NOT clicked through in a browser.

### Support desk: tabs change at once; Days counts from the policy date (2026-12-22)
No migration. Reported as "switching any support tab takes time".
- **Every tab asked the server again on every visit**, and First Monthly asked
  again for each of its inner tabs (the server built the WHOLE list each time
  and sent one tab of it).
- **`components/Support/listCache.js`** (memory only, this browser tab): a list
  read before shows AT ONCE (`peekList`) and is re-read behind the screen
  (`getList`). Used by the workspace lists (policies page, case lists, My
  Stats), First Monthly, Delinquent, Tagged Closers, Work Log, Client Policies
  and the Agent Report. A new desk list must read through it.
- **Two ordinary reads are never shared.** A reload after a change must not be
  handed a read that began before the change. Only a read started by pointing
  at a tab (`warmList`, `drainCases(p, true)`) is taken over by the click, once.
  `seq` stops an older answer overwriting a newer one.
- `setListOwner(user.id)` empties it when another person signs in (and the
  caller empties `policyCache`).
- **First Monthly reads once (`view=all`) and changes tab in the browser.** Each
  row carries `group`, `payment_charged` and `due` (new: the server's own "Due
  today" verdict, window included). Tab counts are still the server's `counts`.
  An answer with no `due` flag is judged by the same rule in the browser.
- The workspace seeds a kept list in a `useLayoutEffect` keyed on the request,
  so a visited tab never paints empty. Pointing at a tab warms it; First
  Monthly is warmed 1.5 s after the desk opens.
- Server: `listFirstMonthly` reads its sale pages side by side (the first page
  counts the list) and its step chunks together; the route reads names, notes
  and charged marks together. `view=all` for one agent: 3.5-4.2 s -> ~1.3 s,
  same rows and counts (checked read-only: 552 rows, due flag 15 = counts.due).
- **The Days column counts from the POLICY date** (`sale_date`), not the 1st
  monthly date: declined = "Unpaid for N days" (policy date to today), approved
  = "Charged after N days" (policy date to the day the status became Approved).
  Delinquent's own "days late" still counts from the 1st monthly date.
- NOT clicked through in a browser.

### Compliance Sales: Days (Support) column (2026-12-23)
Mig 377 (sort / filter only). Records -> Sales has a **Days (Support)** column after Payment
(Support). `GET /compliance/sales` puts `support_days` (number) and
`support_days_text` (the same number as text) on each row of the page.
- **A NUMBER ONLY, no wording** (operator's call), and only where the support
  desk's First Monthly Days column shows one: Payment (Support) is N AND the
  1st Monthly Status is declined (policy date to today) or Approved (policy
  date to the day it became Approved, `done_at`). `finalGroup()` decides.
- Blank: Payment Y, no status yet, status "Cancelled" / "Other" / retired.
- Days are US Eastern, from `sale_date`.
- Export column `support_days` (`exportSpec.js`, `COLUMN_DEPS.sales`).
- **Sorts and filters in the database (mig 377, applied 2026-12-23)**:
  `support_days(sales)` is a PostgREST COMPUTED FIELD (a function taking the
  row), listed in `COMPLIANCE_SALE_COLUMNS` as a `number`. It can be ordered
  and filtered like a column and is not part of `select=*`. The rule is
  written a second time there (SQL) and must stay in step with the route and
  with `daysInfo()` in `FirstMonthly.jsx`. service_role only.
- **No `SET search_path` on it**: that stops the planner inlining a SQL
  function (2.1 s vs 0.26 s over 9,300 sales). Names are schema-qualified.
- Checked read-only through PostgREST: sort, `gte`, between all answer
  (65 sales carried a count on the day).
- NOT clicked through in a browser.

### Sale Search opens the full sale (2026-12-24)
No migration. ManagerShell -> Sale Search: a result is clickable and opens
`SaleDetailDrawer` (`SaleSearch` prop `onOpen`; it reads `GET /sales/:id` first,
because the search answers a few columns only). StaffShell does not pass
`onOpen`, so nothing changes for agents.
- **`canReadSale()` in `routes/sales.js`, READ ONLY, on `GET /sales/:id`**: a
  manager of a CLOSER company reads a sale whose closer is on their company's
  roster. `canAccessSale` tests the sale's `company_id`, which is always the
  FRONTER company, so it refused them their own team's sale by id while the
  list and the search already showed it. Never put it on a write path.
- NOT clicked through in a browser.

### First Monthly: the status tabs add up to All; Delinquent has date filters (2026-12-28)
No migration, browser only.
- **Approved + Declined + Other + Cancelled / closed + No status yet = All.**
  Two tabs were added for the rows that had no tab (`group` null):
  `none` = no 1st Monthly Status yet; `closed` = a status off the call lists
  (the status "Cancelled", a retired status, or a decline on a cancelled
  policy). `statusTab(r)` in `FirstMonthly.jsx` puts every row on exactly one.
  Their counts are counted in the browser from the whole list (the server's
  `counts` does not carry them).
- **Due today and Charged by support are views ACROSS those tabs** and are not
  part of the sum. Charged by support is the LAST button, after Delinquent
  (`LAST_VIEWS`).
- **Delinquent** has three `SxDateRange` filters on the loaded list: Policy
  date, Cancelled on, Status date (the day the status was last changed, ET).
  They run before the column filters, so Charts and Export follow them.
- NOT clicked through in a browser.

### Compliance Sales: Payment (Support) sorts (mig 378, applied 2026-12-28)
`support_payment_yn(sales)` is a PostgREST computed field like 377's
`support_days`: 'Y' when `support_payment_charged.charged`, else 'N'. Catalog
key `support_paid` in `COMPLIANCE_SALE_COLUMNS`, `sort: true, filter: false`
(the Y / N filter stays the tab's own `support_payment` picker). service_role
only, no `SET search_path`. Sort over 9,363 sales: 140 ms. NOT clicked through
in a browser.

### Chat: sixteen experience fixes (2026-12-29)
No migration. Frontend, plus ONE additive field: `GET /chat/conversations` answers
`reads` (other member id -> `last_read_at`) beside the old `read_at`.
- **A toast is drawn UNDER the chat panel** (the panel is `z-[2147483647]`).
  Feedback inside chat goes through `say()` in `MessageThread.jsx` -- a line
  above the message box -- never `toast`.
- **Send clears the box at once** (`Composer.submit` does not await). A failed
  message keeps its payload on the temp row (`wire`) with Retry / Remove
  (`retryMessage` / `discardMessage` in `useChat`). If the chat was left before
  the failure, the text goes back as that chat's draft -- there is no bubble.
- **Edit is inline** (`EditBox`), not `window.prompt`. The server still stores
  an edit as plain text (`PATCH /chat/messages/:id` nulls `body_html`), so the
  box says formatting is removed. Up arrow in an empty box edits the last one.
- **"Delete for me" waits 5 s before it is sent** (the server has no unhide):
  `hiddenRef` in `useChat` keeps the id out of every fetch until the server has
  ANSWERED, and pending ones are sent when the chat is left. Closing the tab
  inside the 5 s leaves the message visible.
- **Ticks**: one grey = sent, two grey = seen by part of a group, two blue =
  seen (DM) / seen by everyone (group). `tickFor()` uses `reads` + the live
  `read` broadcast; with no `reads` (older server, a chat built in
  `onCreated`) it falls back to the single `read_at`.
- **Unread is live through the PUSH, not a new channel.** A chat message writes
  no bell row, but the server pushes it and `sw.js` already forwards every push
  to open tabs (`PUSH_RECEIVED`). `hooks/useChatPush.js` refreshes the list /
  badge on it: at most once per gap (10 s badge, 5 s open panel), jittered,
  never for the open chat, never in a hidden tab. Only for people with push
  allowed -- the 45 s / 60 s polls stay. Do NOT subscribe every client to
  `messages` instead: realtime checks RLS per subscriber per row.
- The open chat patches its own list row with no request (`onActivity`), and
  the header badge follows the list while the panel is open (`onUnreadTotal`).
- **Drafts are memory only** (`utils/chatDrafts.js`), on purpose: card numbers
  have been pasted into chat (mig 350) and localStorage would keep them on the
  PC. A restored mention chip is re-marked `contenteditable=false` (the
  purifier drops it).
- "New messages" line = the unread count the chat was OPENED with, fixed once;
  `ChatPanel` zeroes `active.unread` when the panel closes so a reopen does not
  draw it again.
- A quoted message not loaded is loaded back to (`loadUntil`, 12 pages of 50);
  a miss is remembered per chat so a second click does not load again.
- Also: image viewer (`ImageViewer.jsx`), drop files on the thread, emoji list
  (`EmojiGrid.jsx`, no library), blocks of one sender within 5 min (name,
  picture and time once), All / Unread / Groups tabs, loading rows.
- Reviewed by a second pass before shipping (6 findings, all fixed). NOT
  clicked through in a browser.

### HRMS sales push: a customer-cancelled sale stays in the list (2026-12-31)
No migration. `utils/hrmsSync.js`. The HRMS now decides "pay a sale cancelled
within N days" itself from `saleDate` + `cancelledOn`, so a sale the CUSTOMER
cancelled after approval is no longer left out (left out = voided there).
- Every approved item carries `cancelledOn: null` (clears a restored sale).
- A cancelled item carries `cancelledOn` = the Pakistan day it LEFT
  `closed_won`: the last `field_audit_log` row with
  `changes->status->>old = 'closed_won'`. That row is also the proof it was
  once approved; no row = not sent. **Not `sales.cancellation_date`** (a typed
  date: same day on 14 of 76) and not `policy_events` (the mig 354 gap).
- Sent: status `cancelled` with a reason whose catalog category is `customer`
  or `chargeback` (`business_config cancellation_reasons`), or status
  `chargeback`. NOT sent (voided as before): `compliance_cancelled`, `dispute`,
  system / compliance reasons, `other`, no reason, superseded, post-dates.
- `HRMS_LATE_CANCELS=true` (OFF, operator's decision) also sends sale days
  BEFORE the window that had a cancel inside it, each as its own window with
  that day's FULL list (a window voids what it does not name), never before
  `HRMS_LATE_CANCEL_FROM` (2026-10-01, the first day ever sent).
- Tests: `utils/hrmsSync.cancelled.test.js`.

### Polls (mig 379, applied 2026-12-31)
Admin -> Engagement -> **Polls** (`components/Admin/Engagement/PollsManager.jsx`,
API `/api/polls`, `routes/polls.js`, pure rules + tests in `utils/polls.js`).
A question put to the announcement audience (everyone / roles / companies /
named people), answered in a popup, result on the admin side.
- **Two tables**: `polls` (options are jsonb `[{id,label,image_url}]` on the
  row) and `poll_responses`, ONE row per (poll, person): `option_ids`,
  `comment`, `voted_at`, `dismissed_at`. RLS on, no policies.
- **An option's id never changes.** Rewording keeps its votes; removing it
  drops them (`tally` ignores an id the poll no longer has, and a person whose
  every pick is gone is not a voter). `cleanOptions` keeps an id that came in.
- Per poll: one / several picks (+ max), answer may be changed, optional note,
  must-answer (no Later, no close), anonymous, who-picked-what shown to the
  floor, when the floor sees the result (`after_vote` default / `always` /
  `after_close` / `never`), colour, button text, thank-you line, cover picture,
  a picture per option, start, close, ask-again hours.
- **Anonymous still stores the user id** (one vote each needs it) but no answer
  of the API names anyone, the admin included.
- **"Everyone" is resolved to real people** (`audienceIds`), unlike an
  announcement: the result lists who has NOT answered, and every target gets a
  `poll` bell row + push through `notifyUsers`. Readonly admins are never asked
  (they cannot write, so cannot vote).
- User side: `components/Engagement/PollPopup.jsx` (in `EngagementBanners`,
  and mounted by SupportShell + QAHomeShell; `/api/polls` is in the support
  fence). It comes up for a poll that is due (`isDue`), stays on the result
  after the vote, and reopens from the bell: `FocusContext` turns a `poll`
  notification into the window event `crm:open-poll`. Same 3-minute poll as
  announcements, no realtime channel. z-59, under the announcement popup.
- `PollCard.jsx` is the ONE drawing of a poll: popup, editor preview, admin
  result. `pct` is the share of VOTERS, so several picks can add past 100.
- Admin: Remind (bell to everyone who has not answered, and clears their
  Later), Clear answers, Export (`auditedCSV('polls', ...)`), Make a copy.
  Writes are superadmin only; a readonly admin with every company reads.
- Pictures: public bucket `poll-media`, made on first upload (like branding).
- 18 unit tests. NOT clicked through in a browser; no poll was created by the
  build.

### Manager counts ARE the compliance counts (mig 381, applied 2027-01-01)
**This REVERSES the mig 380 section below**, by the operator's decision: one
number on every CRM screen. A count leaves out un-charged post-dates and
NOTHING else; a replaced (superseded) policy is counted again.
- Why: after 380 the manager screens showed fewer sales than Compliance ->
  Sales, which counts every row (approved: 4,196 vs 3,697 all time, 474 vs 470
  in December 2026). And 207 of the 499 replaced approved policies had a
  replacement that was later cancelled (193) or deleted (14): that deal was
  counted nowhere.
- `countableSales(q)` in `utils/countableSales.js` is now `excludePostDate(q)`
  only. Every counter still goes through it (the test still fails a file that
  calls `excludePostDate` directly), so the rule stays in one place.
- Mig 381 removes 380's one line from `app_company_agent_report` and
  `compliance_company_kpis`, in place.
- **The CRM and the HRMS differ again by the replaced policies**
  (`hrmsSync.js` / `hrmsMetrics.js` still test `superseded_at`, not changed):
  Danish Waris is 36 in Company Reports and 35 in the HRMS for December 2026.
- Still different from the unfiltered Compliance Sales total: post-dates
  (31 in December). Tick the post-date filter there to compare.
- A middle rule was built and dropped the same day ("left out only while the
  replacement is still approved", a computed field `replaced_by_live`): the
  operator chose the compliance count instead. The function was dropped.

### A replaced policy is not a second sale (mig 380, applied 2026-12-31)
A new closed_won policy on a VIN stamps `superseded_at` / `superseded_by` on the
one it replaces (mig 091). Both rows stay closed_won, so every count that only
left out post-dates counted the deal twice: Company Reports 36 vs HRMS 35 for
one closer in December 2026.
- **The test is `superseded_at IS NULL`**, the one `hrmsSync.js` /
  `hrmsMetrics.js` use. JS: `countableSales(q)` in `utils/countableSales.js`
  (= `excludePostDate` + not superseded). SQL: mig 380.
- **Any count, sum or leaderboard of sales goes through `countableSales`**:
  `routes/stats.js` (all of it), `quotaMetrics`, `teamMetrics`, `spiffMetrics`,
  `dailyPerformance`, the compliance company report, the admin company
  overview. A test (`countableSales.test.js`) fails if one of those files goes
  back to `excludePostDate` alone.
- Mig 380 patches `app_company_agent_report` (one line on `s_all`, so sold /
  active / cancelled / in review / every amount / the daily series) and
  `compliance_company_kpis`, in place, the mig 370 way. The conversion set
  (`xs`, "does this transfer have a sale") is NOT changed.
- **A LIST of records still shows superseded rows on purpose**: All Sales,
  exports, Sale Search, the customer timeline (it has its own "superseded"
  count), the policy timeline, the support desk lists, payouts (a paid policy
  stays paid), the data analyzer, the client portal, `/api/ext/v1`.
- Spiff and quota figures are computed live, so past windows move too
  (29 superseded sales in October 2026, 5 in November, 3 in December).
- Dry run 2026-12-31 (the patch inside a DO block that ends in RAISE, so it
  rolled back): Danish Waris 36 -> 35, Muhammad Jazim Ali 29 -> 27, every other
  closer unchanged.

### A closer's transfers need their dialer id (mig 382, applied 2027-01-01)
Reported as "two closers show very few transfers in Company Reports". The
report was right about what it had: a transfer is credited to a closer only when
the dialer's disposition arrives with that closer's dialer id AND the id is on a
profile (`resolveAgent`), or when the closer sells the lead in the CRM. Zain Ul
Abideen Ali had no id until 2026-12-30; Awn Muhammad's was mistyped
(`TMC10068`, the dialer says `TMC100068`; fixed by id). December 2026: 40 and 23
transfers against 300-490 for every other closer, and 1,150 transfers with a
dialer disposition and no closer.
- **The dialer id is kept on the row now**: `transfers.closer_dispo_agent`
  (uppercase), written by `applyCloserDispo` (`agent` param, passed by
  `closerDispoHandler` only). An id that resolves to someone who may NOT be the
  closer (a fronter marking their own lead) is never written. The update retries
  without the column, so the backend may run ahead of 382.
- **`creditCloserDispoAgents()`** in `routes/vicidial.js`: every 10 minutes from
  `utils/scheduler.js` (required lazily) and right after `POST /vicidial/agents`
  saves ids. Same two rules as the live path (resolveAgent, closer-side, not the
  transfer's creator); fills an EMPTY closer only. Reads through
  `app_uncredited_closer_agents()` (service_role only).
- `GET /vicidial/agents/unknown` (superadmin) = ids that still resolve to
  nobody, with transfer counts; shown as a red box on VICIdial -> Agent mapping.
- **The right id comes from the dialer's own roster**: `fetchAgentRoster`
  (`agent_stats_export`) lists login + full name per box. Closers work on box
  `inb` (group `tmcsolinb`).
- **Old transfers CAN be recovered from the dialer, not from the CRM**:
  `recording_lookup` names the agent on every recording, and
  `listCandidatesByPhoneLeads` reaches the closer's leg on another box. Read-only
  test on 100 of the 1,150: 64 named a closer (Awn 17, Zain 12), 27 had no
  recording near the disposition (the `tmc` box timed out for part of the run),
  8 only the fronter's, 1 an unknown id. The recovery itself was NOT run.
- NOT clicked through in a browser.
- **Done 2027-01-01**: 44 dialer logins the roster named were added to 40 users
  (exact name match, login on nobody else; the `inb` box gives fronters a second
  numeric login: 10xx Wavetech, 30xx Onyx, 40xx EasyTech). December recovery run:
  of 1,150 transfers with a dialer disposition and no closer, 661 were filled
  (nearest closer recording within 60 minutes of the disposition, on the
  customer's own number); every filled row is in `transfers_closer_recovery_382`
  (service-role only) with the recording it was matched on. Not filled: 201 no
  recording, 151 a closer call more than an hour away, 133 only the fronter's
  call, 4 an id on no user (`WTI1084`, `1008`, `5013`). Earlier months
  (Aug-Nov 2026, 3,223 transfers) were NOT run.
- Recovery for Sep-Nov 2026 run the same way the same day: November 198,
  October 282, September 143 filled. `TMC100257` took ~245 closer calls in
  Sep-Nov and is on no CRM user.

### A dialer box can carry a read-only database login (mig 383, applied 2027-01-01)
`non_agent_api` answers one lead at a time and knows a call only when a
recording exists; the dialer's own database names the agent on every call.
Admin -> VICIdial -> Dialer boxes has a "Database (read-only)" part per box:
host, port, database (default `asterisk`), user, password, and **Test database**.
- Columns `db_host/db_port/db_name/db_user/db_pass` (+ `db_tested_at`,
  `db_test_result`) on `vicidial_boxes`. The API never returns `db_pass`
  (`has_db_pass` only); a blank password keeps the saved one; a blank host
  removes the login. The table had every grant open to `authenticated` behind
  RLS with no policies; the grants are revoked now.
- **`utils/dialerDb.js` only reads.** `query()` refuses anything but a single
  SELECT / SHOW; `testConnection()` reads `SHOW GRANTS` and says so when the
  login can do more than read, and checks the five VICIdial tables the CRM needs
  exist. One short-lived connection per call, no pool: a dialer is a live phone
  system. `mysql2` is required lazily.
- Since mig 384 the closer credit also reads it (see the next section).
- NOT clicked through in a browser; no dialer login was entered by the build.

### Closer credit from the dialer's call log (mig 384, applied 2027-01-01)
The disposition webhook is still the FIRST door and is not changed. Behind it,
`utils/closerCreditDb.js` (`creditFromDialerDb`, every 15 minutes from
`utils/scheduler.js`, last 36 hours) reads `vicidial_closer_log` (+ `_archive`)
on every active box that has a database login and fills the closer on transfers
that have none. Off switch: env `DIALER_DB_CREDIT=off`.
- **It only fills an EMPTY closer.** The update is by id and guarded
  `assigned_closer_id IS NULL`, so the webhook, a sale or a manual assignment
  always wins. Every fill is a row in `transfers_closer_recovery_382`
  (`source='closer_log'`, with the call it matched and the status before), which
  is how one is undone -- by id (the SQL is in the migration file).
- The match (`pickCloserCall`, tested): same 10-digit number, a call by a login
  that `resolveAgent` + `isCloserSideUser` say is a CLOSER, never the transfer's
  creator, within 20 minutes of the transfer (distance 0 when the transfer's
  time is inside the call). Checked against 2,657 transfers the webhook had
  credited: 97.5% the same closer, 9 in 10 inside the call, 99th percentile 15
  minutes. Dialer time is naive box time: `naiveToUtcMs` with the box's `tz`.
- System users (`VDCL`, `VDAD`, blank) and no-agent statuses (DROP, TIMEOT,
  AFTHRS, ...) are never a closer's call.
- **A blank outcome is filled too, on the live run only**: when the transfer has
  no disposition at all and the call ended more than 30 minutes ago, the call's
  status goes through the webhook's OWN code (`bumpDispoMap`,
  `applyCloserDispo`). A disposition that opens the sale form is left for the
  closer. Never on a backfill: `applyCloserDispo` stamps "now". Off switch:
  `DIALER_DB_OUTCOMES=off`. The log's status matched the CRM's stored
  disposition on 2,300 of 2,413 (the rest are later corrections).
- A box that cannot be reached is logged and skipped; the next run tries again.
  Nothing is filled from a read that failed.
- Nearly every closer call is on box `inb` (8,896 of 9,949 in December 2026).
- Backfill run 2027-01-01 (the archive starts 2026-07-16): July 606, August
  1,213, September 666, October 1,617, November 2,531, December 1,174 (7,807
  transfers; 0 of them differ from their record). Still with no closer after
  it: 961 / 282 / 229 / 123 / 318 / 255 (no closer call on that number).
- Logins in the call log that are on no working CRM user: `ONYX100091`
  (Hussain Ali Mirza, 387 calls Jul-Aug; his CRM profile has no company),
  `TMC100392` (two CRM profiles with that name, neither with a company),
  `ETC0017`, `10001` / `10002` (an IT test login), `TMC100648`.
  `TMC100257` (dialer name "Taha") was put on the 1-Vertex closer Muhammad
  Taha by inference.
- NOT clicked through in a browser.
