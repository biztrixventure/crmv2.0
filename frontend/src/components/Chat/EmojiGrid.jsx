// A small fixed emoji list, shared by the message box and the reaction menu.
// No library: the whole thing is a few hundred bytes, and a picker package is
// several hundred KB for a chat that mostly needs these.
const EMOJI = [
  '😀', '😁', '😂', '🤣', '😊', '😍', '😘', '😎', '🤔', '😅',
  '😉', '🙂', '😐', '😴', '😢', '😭', '😡', '😱', '🤯', '🥳',
  '👍', '👎', '👏', '🙌', '🙏', '💪', '🤝', '👌', '✌️', '👀',
  '❤️', '💔', '🔥', '⭐', '🎉', '✅', '❌', '⚠️', '❓', '💯',
  '📞', '📧', '📎', '📅', '⏰', '💰', '🚗', '🏆', '☕', '🚀',
];

// onMouseDown + preventDefault keeps the caret in the message box, so the emoji
// lands where the person was typing.
const EmojiGrid = ({ onPick, cols = 10 }) => (
  <div className="grid gap-0.5 p-1.5" style={{ gridTemplateColumns: `repeat(${cols}, 1.75rem)` }} role="listbox" aria-label="Emoji">
    {EMOJI.map(e => (
      <button key={e} type="button" role="option" aria-selected="false"
        onMouseDown={(ev) => { ev.preventDefault(); onPick(e); }}
        className="w-7 h-7 flex items-center justify-center rounded text-base leading-none hover:bg-bg-secondary">
        {e}
      </button>
    ))}
  </div>
);

export default EmojiGrid;
