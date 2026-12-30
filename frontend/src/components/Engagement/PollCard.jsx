import { useState } from 'react';
import { Check, Users, Lock, Clock } from 'lucide-react';
import { sanitizeHtml } from '../../utils/sanitizeHtml';

// The body of a poll: picture, question, write-up, options. ONE component for
// the popup the floor answers in, the admin's live preview and the admin's
// result view, so the three cannot look different.
//
//   selected / onToggle   the picks while answering (no onToggle = read only)
//   results               { voters, options: [{ id, count, pct, names? }] } or null
//   showResults           draw the bars + counts

// Black or white text, whichever reads on this colour.
export const inkFor = (hex) => {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex || '');
  if (!m) return '#ffffff';
  const n = parseInt(m[1], 16);
  const lum = (0.299 * ((n >> 16) & 255) + 0.587 * ((n >> 8) & 255) + 0.114 * (n & 255)) / 255;
  return lum > 0.62 ? '#111827' : '#ffffff';
};

export const closesText = (iso) => {
  if (!iso) return '';
  const ms = new Date(iso).getTime() - Date.now();
  if (ms <= 0) return 'Closed';
  const h = Math.floor(ms / 3600000);
  if (h >= 48) return `Closes in ${Math.floor(h / 24)} days`;
  if (h >= 1) return `Closes in ${h} hour${h === 1 ? '' : 's'}`;
  return `Closes in ${Math.max(1, Math.floor(ms / 60000))} min`;
};

const Names = ({ names }) => {
  const [open, setOpen] = useState(false);
  if (!names?.length) return null;
  const shown = open ? names : names.slice(0, 3);
  const more = names.length - shown.length;
  return (
    <button type="button" onClick={(e) => { e.stopPropagation(); setOpen(o => !o); }}
      className="mt-1 text-left text-[11px] leading-snug" style={{ color: 'var(--color-text-tertiary)' }}>
      {shown.join(', ')}{more > 0 ? ` and ${more} more` : ''}
    </button>
  );
};

const PollCard = ({ poll, selected = [], onToggle, results, showResults = false, comment = '', onComment }) => {
  const accent = poll.accent || '#2563eb';
  const multi = !!poll.allow_multiple;
  const byId = Object.fromEntries((results?.options || []).map(o => [o.id, o]));
  const top = showResults ? Math.max(0, ...(results?.options || []).map(o => o.count)) : 0;
  const sel = new Set(selected);
  const canPick = !!onToggle;

  return (
    <div>
      {poll.image_url && (
        <img src={poll.image_url} alt="" className="w-full max-h-56 object-cover rounded-xl mb-3" />
      )}
      <h3 className="text-lg font-bold leading-snug" style={{ color: 'var(--color-text)' }}>
        {poll.question || 'Your question'}
      </h3>
      {poll.description && (
        <div className="bsx-poll-body text-sm leading-relaxed mt-1.5" style={{ color: 'var(--color-text-secondary)' }}
          dangerouslySetInnerHTML={{ __html: sanitizeHtml(poll.description) }} />
      )}
      <style>{`
        .bsx-poll-body img { max-width: 100%; height: auto; border-radius: 8px; margin: 6px 0; }
        .bsx-poll-body a { color: var(--color-primary-600); text-decoration: underline; }
        .bsx-poll-body ul { list-style: disc; padding-left: 1.25rem; }
        .bsx-poll-body ol { list-style: decimal; padding-left: 1.25rem; }
      `}</style>

      <p className="flex items-center gap-3 flex-wrap text-[11px] font-semibold mt-2.5 mb-2" style={{ color: 'var(--color-text-tertiary)' }}>
        <span>{multi ? (poll.max_choices ? `Pick up to ${poll.max_choices}` : 'Pick one or more') : 'Pick one'}</span>
        {poll.anonymous && <span className="inline-flex items-center gap-1"><Lock size={11} /> Names are not shown</span>}
        {poll.closes_at && <span className="inline-flex items-center gap-1"><Clock size={11} /> {closesText(poll.closes_at)}</span>}
      </p>

      <div className="space-y-2">
        {(poll.options || []).map(o => {
          const on = sel.has(o.id);
          const r = byId[o.id];
          const lead = showResults && r && r.count > 0 && r.count === top;
          return (
            <div key={o.id} role={canPick ? 'button' : undefined} tabIndex={canPick ? 0 : undefined}
              onClick={canPick ? () => onToggle(o.id) : undefined}
              onKeyDown={canPick ? (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onToggle(o.id); } } : undefined}
              className="rounded-xl px-3 py-2.5 transition-colors"
              style={{
                border: `1.5px solid ${on ? accent : 'var(--color-border)'}`,
                backgroundColor: on ? `${accent}14` : 'var(--color-surface)',
                cursor: canPick ? 'pointer' : 'default',
              }}>
              <div className="flex items-center gap-2.5">
                <span className={`w-5 h-5 flex items-center justify-center flex-shrink-0 ${multi ? 'rounded-md' : 'rounded-full'}`}
                  style={{ border: `2px solid ${on ? accent : 'var(--color-border)'}`, backgroundColor: on ? accent : 'transparent' }}>
                  {on && <Check size={12} strokeWidth={3} style={{ color: inkFor(accent) }} />}
                </span>
                {o.image_url && <img src={o.image_url} alt="" className="w-10 h-10 rounded-lg object-cover flex-shrink-0" />}
                <span className="flex-1 min-w-0 text-sm break-words" style={{ color: 'var(--color-text)', fontWeight: lead ? 700 : 500 }}>
                  {o.label || 'Option'}
                </span>
                {showResults && r && (
                  <span className="text-xs font-bold tabular-nums flex-shrink-0" style={{ color: 'var(--color-text-secondary)' }}>
                    {r.count} <span className="font-medium opacity-70">({r.pct}%)</span>
                  </span>
                )}
              </div>
              {showResults && r && (
                <>
                  <div className="mt-2 h-1.5 rounded-full overflow-hidden" style={{ backgroundColor: 'var(--color-bg-secondary)' }}>
                    <div className="h-full rounded-full transition-all duration-500" style={{ width: `${Math.min(100, r.pct)}%`, backgroundColor: accent }} />
                  </div>
                  <Names names={r.names} />
                </>
              )}
            </div>
          );
        })}
      </div>

      {showResults && results && (
        <p className="flex items-center gap-1.5 text-xs mt-3" style={{ color: 'var(--color-text-tertiary)' }}>
          <Users size={13} /> {results.voters} {results.voters === 1 ? 'person has' : 'people have'} answered
        </p>
      )}

      {poll.allow_comment && onComment && (
        <div className="mt-3">
          <label className="block text-[11px] font-bold uppercase tracking-wide mb-1" style={{ color: 'var(--color-text-secondary)' }}>
            {poll.comment_label || 'Add a note (optional)'}
          </label>
          <textarea value={comment} onChange={e => onComment(e.target.value)} rows={2} maxLength={1000} className="input text-sm" />
        </div>
      )}
    </div>
  );
};

export default PollCard;
