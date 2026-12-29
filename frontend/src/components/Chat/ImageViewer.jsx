import { useEffect, useCallback } from 'react';
import { createPortal } from 'react-dom';
import { X, ChevronLeft, ChevronRight, Download, ExternalLink } from 'lucide-react';
import { downloadUrl } from '../../utils/attachmentUrl';

// Pictures open INSIDE the chat. They used to open a new browser tab, which on
// a phone (and in the installed app) meant leaving the conversation to look at
// one image and finding the way back by hand.
//
// `images` is every picture in the loaded part of the conversation, in order;
// `index` is the one open. Left / Right move, Esc closes.
const ImageViewer = ({ images, index, onIndex, onClose }) => {
  const count = images.length;
  const img = images[index];
  const prev = useCallback(() => onIndex((index - 1 + count) % count), [index, count, onIndex]);
  const next = useCallback(() => onIndex((index + 1) % count), [index, count, onIndex]);

  useEffect(() => {
    const onKey = (e) => {
      if (e.key === 'Escape') { e.stopPropagation(); onClose(); }
      else if (e.key === 'ArrowLeft' && count > 1) prev();
      else if (e.key === 'ArrowRight' && count > 1) next();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [onClose, prev, next, count]);

  if (!img) return null;

  const btn = 'w-10 h-10 rounded-full flex items-center justify-center text-white bg-white/15 hover:bg-white/30 transition-colors';

  // Same z-index as the chat panel; it is later in <body>, so it sits on top.
  return createPortal(
    <div className="fixed inset-0 z-[2147483647] flex flex-col" style={{ backgroundColor: 'rgba(0,0,0,0.9)' }}
      onClick={onClose} role="dialog" aria-modal="true" aria-label="Image viewer">
      <div className="flex items-center gap-2 px-3 py-2.5 flex-shrink-0" onClick={e => e.stopPropagation()}
        style={{ paddingTop: 'max(10px, env(safe-area-inset-top, 0px))' }}>
        <p className="flex-1 min-w-0 text-sm text-white truncate">
          {img.name || 'Image'}
          {count > 1 && <span className="ml-2 opacity-70">{index + 1} of {count}</span>}
        </p>
        <a href={downloadUrl(img.url, img.name || 'image')} download={img.name || 'image'} target="_blank" rel="noopener noreferrer"
          className={btn} title="Download" aria-label="Download"><Download size={18} /></a>
        <a href={img.url} target="_blank" rel="noopener noreferrer"
          className={btn} title="Open in a new tab" aria-label="Open in a new tab"><ExternalLink size={18} /></a>
        <button type="button" onClick={onClose} className={btn} title="Close" aria-label="Close"><X size={18} /></button>
      </div>

      <div className="flex-1 min-h-0 flex items-center justify-center gap-2 px-2 pb-4">
        {count > 1 && (
          <button type="button" onClick={e => { e.stopPropagation(); prev(); }} className={`${btn} flex-shrink-0`}
            title="Previous" aria-label="Previous image"><ChevronLeft size={20} /></button>
        )}
        <img src={img.url} alt={img.name || ''} onClick={e => e.stopPropagation()}
          className="max-w-full max-h-full object-contain rounded-lg" style={{ minWidth: 0 }} />
        {count > 1 && (
          <button type="button" onClick={e => { e.stopPropagation(); next(); }} className={`${btn} flex-shrink-0`}
            title="Next" aria-label="Next image"><ChevronRight size={20} /></button>
        )}
      </div>
    </div>,
    document.body,
  );
};

export default ImageViewer;
