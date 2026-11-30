// What a 1st Monthly Status MEANS, as a colour: the payment went through
// (green) or it was declined (red). Fixed colours on purpose -- money in /
// money refused is not a per-desk preference like the call-outcome colours.
//
// Keyed on the status KEY, never on its label. The pre-361 statuses that say
// nothing about the charge itself stay uncoloured.
const PAID = new Set(['approved', 'authorized']);
const NEUTRAL = new Set(['file_closed', 'rescheduled', 'cancelled', 'no_response']);

export const fmTone = (result) => {
  if (!result) return '';
  if (PAID.has(result)) return 'fm-paid';
  if (NEUTRAL.has(result)) return '';
  return 'fm-declined';
};
