// ============================================================================
// utils/countableSales.js -- which sales rows a COUNT may include.
//
// A replaced policy is not a second sale. When a new closed_won policy lands on
// a VIN, the reconcile trigger (mig 091) stamps superseded_at / superseded_by
// on the policy it replaces. Both rows stay closed_won, so every counter that
// only excluded post-dates counted the one deal twice (reported 2026-12-31:
// Company Reports 36, HRMS 35 for the same closer).
//
// The test is the one utils/hrmsSync.js and utils/hrmsMetrics.js use:
// superseded_at IS NULL. Keep the three the same, or the CRM and the HRMS
// disagree again. In SQL (mig 380): `superseded_at IS NULL`.
//
// Use countableSales(q) for any count, sum or leaderboard of sales.
// Do NOT use it for a list of records (All Sales, exports, a customer's
// history, the policy timeline): those show every row on purpose.
// ============================================================================
const { excludePostDate } = require('./postDate');

/** Pure. Has this sale row been replaced by a newer policy? */
const isSuperseded = (sale) => !!(sale && sale.superseded_at);

/** Query filter: leave replaced policies out. */
const excludeSuperseded = (q) => q.is('superseded_at', null);

/** Query filter: a sale that counts = not an un-charged post-date, not replaced. */
const countableSales = (q) => excludeSuperseded(excludePostDate(q));

module.exports = { isSuperseded, excludeSuperseded, countableSales };
