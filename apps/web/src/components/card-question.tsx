// Asking the assistant about an approval card, on the card itself (DESIGN 3: "Clarifying"). The
// question goes to the conversation marked as being about this card; the card stays valid and
// answerable, and shows the question and the assistant's answer where the person is. A question is
// never a decision. The same thread shows on every page and device the card appears on, because it
// is read from the conversation.
import {
  canAskAssistant as canAsk,
  cardQuestionThread as thread,
  sendMessage,
  type ConversationState,
} from '@quokka/client-core';
import type { Approval } from '@quokka/protocol';
import { t } from '@quokka/strings';
import { useEffect, useRef, useState } from 'react';
import { formatPoliteAnnouncement, shouldAnnounceReplyDone } from '../lib/live-announce.ts';
import { onLinkClick, PATHS, usePlace } from '../lib/router.ts';
import { useAssistantDraft } from '../lib/use-needs-you.ts';
import { RichText } from './rich-text.tsx';
import { Alert, Button, fieldClass, StreamingCaret, WorkingRing } from './ui.tsx';

export { canAsk };

function LiveCardQuestionAnswer({ conversation }: { conversation: ConversationState | undefined }) {
  const draft = useAssistantDraft(conversation);
  if (draft.text) {
    return (
      <div aria-hidden className="min-w-0">
        <RichText streaming>{draft.text}</RichText>
        <StreamingCaret className="mt-1.5" />
      </div>
    );
  }
  return (
    <p className="inline-flex items-center gap-2 text-text-muted">
      <WorkingRing size="sm" tone="accent" />
      {draft.status ?? conversation?.draftStatus ?? t('approval.answering')}
    </p>
  );
}

export function CardQuestion({
  approval,
  conversation,
  open,
  onClose,
}: {
  approval: Approval;
  conversation: ConversationState | undefined;
  open: boolean;
  onClose: () => void;
}) {
  const place = usePlace();
  const [text, setText] = useState('');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const [spoken, setSpoken] = useState('');
  const field = useRef<HTMLTextAreaElement>(null);
  const found = thread(conversation, approval.id);
  // While the assistant answers this question, its reply streams here as it does in the chat.
  const answering = Boolean(found?.latest && conversation?.replying);
  const prevAnsweringRef = useRef(answering);
  const announceSeqRef = useRef(0);

  // Announce once when a streaming reply finishes, never token-by-token (DESIGN 14, #119).
  useEffect(() => {
    const prev = prevAnsweringRef.current;
    prevAnsweringRef.current = answering;
    if (shouldAnnounceReplyDone(prev, answering, Boolean(found?.answer))) {
      announceSeqRef.current += 1;
      setSpoken(formatPoliteAnnouncement(t('a11y.replyDone'), announceSeqRef.current));
    }
  }, [answering, found?.answer]);

  const send = async () => {
    const value = text.trim();
    if (!value || sending) return;
    setSending(true);
    setError(undefined);
    const result = await sendMessage(value, { about: { approvalId: approval.id } });
    setSending(false);
    if (!result.ok) {
      setError(result.status === 0 ? t('approval.offline') : result.message);
      return;
    }
    setText('');
    onClose();
  };

  return (
    <>
      <p className="sr-only" role="status" aria-live="polite" aria-atomic="true">
        {spoken}
      </p>
      {open && (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            void send();
          }}
          className="flex flex-col gap-2"
        >
          <textarea
            ref={field}
            autoFocus
            value={text}
            rows={2}
            maxLength={8000}
            disabled={sending}
            aria-label={t('approval.askPlaceholder')}
            placeholder={t('approval.askPlaceholder')}
            onChange={(event) => setText(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                event.preventDefault();
                void send();
              }
              if (event.key === 'Escape') onClose();
            }}
            className={`${fieldClass} min-h-20 max-h-48 resize-none overflow-y-auto py-2 [field-sizing:content]`}
          />
          <div className="flex gap-2">
            <Button
              type="submit"
              variant="secondary"
              loading={sending}
              loadingLabel={t('assistant.sending')}
              disabled={!text.trim()}
            >
              {t('approval.askSend')}
            </Button>
            <Button type="button" variant="ghost" disabled={sending} onClick={onClose}>
              {t('common.cancel')}
            </Button>
          </div>
          <Alert message={error} />
        </form>
      )}
      {found && (
        <section className="flex min-w-0 flex-col gap-3 rounded-mark bg-surface-sunken px-3 py-3 text-secondary">
          <div className="flex max-h-72 min-w-0 flex-col gap-3 overflow-y-auto">
            <div className="flex min-w-0 flex-col gap-1">
              <p className="text-caption text-text-muted">{t('approval.asked')}</p>
              <p className="whitespace-pre-wrap [overflow-wrap:anywhere]">{found.question.text}</p>
            </div>
            <div className="flex min-w-0 flex-col gap-1">
              <p className="text-caption text-text-muted">{t('approval.answered')}</p>
              {found.answer && !answering ? (
                <RichText>{found.answer}</RichText>
              ) : answering ? (
                <LiveCardQuestionAnswer conversation={conversation} />
              ) : (
                <p className="text-text-muted">{t('approval.answerFailed')}</p>
              )}
            </div>
          </div>
          <a
            href={PATHS.chat}
            onClick={onLinkClick('chat', place === 'chat' ? undefined : place)}
            className="inline-flex min-h-11 items-center self-start text-accent hover:underline"
          >
            {t('approval.continueInAssistant')}
          </a>
        </section>
      )}
    </>
  );
}
