// ============================================================================
// utils/countableSales.js -- which sales rows a COUNT may include.
//
// ONE NUMBER ON EVERY CRM SCREEN (operator's decision, 2027-01-01): a manager
// count is the compliance count. A count leaves out an un-charged post-date
// (a reminder, not a sale) and NOTHING else.
//
// A replaced (superseded) policy IS counted. Mig 380 left it out so Company
// Reports matched the HRMS; the manager screens then showed fewer sales than
// Compliance -> Sales (499 approved sales fewer all time), and 207 replaced
// policies whose replacement was later cancelled or deleted were counted
// nowhere. Mig 381 undid it.
//
// The HRMS push (utils/hrmsSync.js, utils/hrmsMetrics.js) is NOT changed: it
// still leaves a replaced policy out, so the CRM and the HRMS differ by those.
//
// Use countableSales(q) for any count, sum or leaderboard of sales, so the
// rule stays in one place.
// ============================================================================
const { excludePostDate } = require('./postDate');

/** Pure. Has this sale row been replaced by a newer policy? (Not a count rule.) */
const isSuperseded = (sale) => !!(sale && sale.superseded_at);

/** Query filter: a sale that counts = not an un-charged post-date. */
const countableSales = (q) => excludePostDate(q);

module.exports = { isSuperseded, countableSales };
