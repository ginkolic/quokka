// Unified Composer component across Today, Chat, Tasks, Routines, Report, Task Detail, and Ask Assistant
// (DESIGN §1.4, §8, §10; Issue #197): one consistent shape, Paperclip attach icon, circular ArrowUp send
// button, and circular Stop button. Pages supply only placeholder, submit/stop handlers, and optional slots.
import { t } from '@quokka/strings';
import { ArrowUp, Paperclip, Stop } from '@phosphor-icons/react';
import {
  useEffect,
  useRef,
  type ClipboardEvent,
  type FormEvent,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
} from 'react';
import { WorkingRing } from './ui.tsx';

export interface ComposerProps {
  value: string;
  onChange: (value: string) => void;
  onSubmit: () => void;
  placeholder: string;
  ariaLabel?: string | undefined;
  disabled?: boolean | undefined;
  canSend?: boolean | undefined;
  busy?: boolean | undefined;
  sending?: boolean | undefined;
  onStop?: (() => void) | undefined;
  stopLabel?: string | undefined;
  sendLabel?: string | undefined;
  attachLabel?: string | undefined;
  onAttachClick?: (() => void) | undefined;
  attachDisabled?: boolean | undefined;
  onPaste?: ((event: ClipboardEvent<HTMLTextAreaElement>) => void) | undefined;
  topSlot?: ReactNode | undefined;
  attachmentsSlot?: ReactNode | undefined;
  extraAction?: ReactNode | undefined;
  footerNote?: ReactNode | undefined;
  inputRef?: RefObject<HTMLTextAreaElement | null> | undefined;
  autoFocus?: boolean | undefined;
  dimmed?: boolean | undefined;
  compact?: boolean | undefined;
  maxRows?: number | undefined;
  className?: string | undefined;
}

export function Composer({
  value,
  onChange,
  onSubmit,
  placeholder,
  ariaLabel,
  disabled = false,
  canSend,
  busy = false,
  sending = false,
  onStop,
  stopLabel,
  sendLabel,
  attachLabel,
  onAttachClick,
  attachDisabled = false,
  onPaste,
  topSlot,
  attachmentsSlot,
  extraAction,
  footerNote,
  inputRef: externalRef,
  autoFocus = false,
  dimmed = false,
  compact = false,
  maxRows = 6,
  className = '',
}: ComposerProps) {
  const internalRef = useRef<HTMLTextAreaElement>(null);
  const textareaRef = externalRef ?? internalRef;

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    const lineHeight = 24;
    const maxHeight = lineHeight * maxRows + 16;
    el.style.height = `${Math.min(el.scrollHeight, maxHeight)}px`;
  }, [value, maxRows, textareaRef]);

  useEffect(() => {
    if (autoFocus) textareaRef.current?.focus();
  }, [autoFocus, textareaRef]);

  const sendEnabled =
    canSend !== undefined ? canSend : !disabled && !sending && value.trim().length > 0;

  const handleFormSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (busy && onStop) {
      onStop();
      return;
    }
    if (sendEnabled) onSubmit();
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      if (sendEnabled && !busy) onSubmit();
    }
  };

  return (
    <form
      onSubmit={handleFormSubmit}
      className={
        'flex flex-col rounded-sheet border border-line bg-surface-card transition-opacity ' +
        'focus-within:outline-2 focus-within:-outline-offset-2 focus-within:outline-accent ' +
        (dimmed ? 'opacity-50 focus-within:opacity-100 ' : '') +
        (compact ? 'px-2 py-1.5 ' : 'px-3 py-2 ') +
        className
      }
    >
      {topSlot}
      {attachmentsSlot}
      <div className="flex items-end gap-2">
        {onAttachClick && (
          <button
            type="button"
            disabled={disabled || attachDisabled}
            onClick={onAttachClick}
            aria-label={attachLabel ?? t('assistant.addImage')}
            title={attachLabel ?? t('assistant.addImage')}
            className="flex size-10 shrink-0 cursor-pointer items-center justify-center rounded-full text-text-secondary transition-colors hover:bg-surface-sunken hover:text-text-primary disabled:cursor-not-allowed disabled:opacity-40"
          >
            <Paperclip aria-hidden size={20} />
          </button>
        )}
        <textarea
          ref={textareaRef}
          rows={1}
          value={value}
          disabled={disabled}
          onChange={(e) => onChange(e.target.value)}
          onKeyDown={handleKeyDown}
          onPaste={onPaste}
          placeholder={placeholder}
          aria-label={ariaLabel ?? placeholder}
          className={
            'min-h-10 min-w-0 flex-1 resize-none bg-transparent py-2 text-body text-text-primary placeholder:text-text-muted focus:outline-none disabled:cursor-not-allowed disabled:opacity-60 ' +
            (onAttachClick ? '' : 'pl-2')
          }
        />
        {extraAction}
        {busy && onStop ? (
          <button
            type="button"
            onClick={onStop}
            aria-label={stopLabel ?? t('assistant.stop')}
            title={stopLabel ?? t('assistant.stop')}
            className="flex size-10 shrink-0 cursor-pointer items-center justify-center rounded-full bg-text-primary text-surface-page transition-opacity hover:opacity-90"
          >
            <Stop aria-hidden size={18} weight="fill" />
          </button>
        ) : (
          <button
            type="submit"
            disabled={!sendEnabled}
            aria-label={sendLabel ?? t('assistant.send')}
            title={sendLabel ?? t('assistant.send')}
            className="flex size-10 shrink-0 cursor-pointer items-center justify-center rounded-full bg-accent text-accent-on transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:bg-surface-sunken disabled:text-text-muted"
          >
            {sending ? <WorkingRing size="sm" tone="accent" /> : <ArrowUp aria-hidden size={20} />}
          </button>
        )}
      </div>
      {footerNote}
    </form>
  );
}
