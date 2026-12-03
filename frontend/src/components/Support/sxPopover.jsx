// A small drop-down panel for the support desk: the date picker and the column
// filter both hang one under a button.
//
// It is drawn into the desk's own root (.sx), not next to its button: a grid
// header is `position: sticky` inside a scrolling box, and a panel left inside
// it is cut off by the box and painted under the neighbouring headers. Being
// inside .sx keeps the desk's classic styles; `position: fixed` keeps it out of
// every scrolling box.
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

export default function SxPopover({ anchor, open, onClose, width = 220, label, children }) {
  const ref = useRef(null);
  const [pos, setPos] = useState(null);

  useLayoutEffect(() => {
    if (!open || !anchor.current) { setPos(null); return; }
    const r = anchor.current.getBoundingClientRect();
    const margin = 8;
    const left = Math.max(margin, Math.min(r.left, window.innerWidth - width - margin));
    setPos({ top: r.bottom + 2, left, maxHeight: Math.max(160, window.innerHeight - r.bottom - margin - 2) });
  }, [open, anchor, width]);

  useEffect(() => {
    if (!open) return undefined;
    const outside = (e) => {
      if (ref.current?.contains(e.target) || anchor.current?.contains(e.target)) return;
      onClose();
    };
    const key = (e) => { if (e.key === 'Escape') { onClose(); anchor.current?.focus(); } };
    // The panel is fixed to where its button WAS; once the page or the grid
    // moves under it, it points at nothing.
    const moved = (e) => { if (!ref.current?.contains(e.target)) onClose(); };
    document.addEventListener('mousedown', outside);
    document.addEventListener('keydown', key);
    window.addEventListener('resize', onClose);
    window.addEventListener('scroll', moved, true);
    return () => {
      document.removeEventListener('mousedown', outside);
      document.removeEventListener('keydown', key);
      window.removeEventListener('resize', onClose);
      window.removeEventListener('scroll', moved, true);
    };
  }, [open, anchor, onClose]);

  if (!open || !pos) return null;
  const host = anchor.current?.closest('.sx') || document.body;
  return createPortal(
    <div ref={ref} className="sx-pop" role="dialog" aria-label={label}
      style={{ top: pos.top, left: pos.left, width, maxHeight: pos.maxHeight }}>
      {children}
    </div>,
    host,
  );
}
