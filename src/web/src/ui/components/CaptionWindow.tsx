import { X } from 'lucide-react';
import { createPortal } from 'react-dom';
import { useMemo } from 'react';

import type { LangCode } from '../../../../shared/languages';
import type { ChannelId } from '../../../../shared/settings';
import { useAppStore } from '../../state/store';
import type { TranscriptEntry } from '../../state/types';
import { isFinished } from '../lib/announce';
import { captionStatus } from '../lib/captionStatus';
import { CHANNEL_COPY } from '../lib/channels';
import { cx } from '../lib/cx';
import { formatSeconds } from '../lib/format';
import { LangText, scriptClass } from './LangText';

/** How many sentences the floating window keeps; the older ones are reached by scrolling up. */
const KEPT = 6;

interface Reading {
  /** What the owner reads: large. */
  main: string | null;
  mainLang: LangCode;
  /** The other language of the sentence: small, underneath. */
  aside: string | null;
  asideLang: LangCode;
}

/** What the owner reads of a sentence: the translation of theirs, their own words of mine. */
function readingOf(entry: TranscriptEntry): Reading | null {
  const target = entry.translations[entry.targetLang] ?? null;
  if (entry.status === 'dropped' || (!target && !entry.sourceText)) return null;
  if (entry.channel === 'incoming') {
    // Nothing to show of the translation and no work left on it: the original is all there is.
    if (!target && isFinished(entry.status)) {
      return { main: entry.sourceText, mainLang: entry.sourceLang, aside: null, asideLang: entry.targetLang };
    }
    return { main: target, mainLang: entry.targetLang, aside: entry.sourceText, asideLang: entry.sourceLang };
  }
  return { main: entry.sourceText, mainLang: entry.sourceLang, aside: target, asideLang: entry.targetLang };
}

/**
 * A long sentence is set smaller, so that it still fits the window whole: its beginning must
 * not scroll out of sight while its end is being read.
 */
function sizeOf(text: string): 'l' | 'm' | 's' {
  if (text.length <= 70) return 'l';
  return text.length <= 150 ? 'm' : 's';
}

function Head({
  channel,
  speaker,
  textMs,
}: {
  channel: ChannelId;
  speaker?: string | null;
  textMs?: number | null;
}) {
  return (
    <p className="caption__head">
      <span className="nuqta" aria-hidden="true" />
      <span className="caption__who" title={speaker ?? undefined}>
        {speaker ?? CHANNEL_COPY[channel].tag}
      </span>
      {textMs !== null && textMs !== undefined ? (
        <span
          className="caption__took"
          title={`Translation ready ${formatSeconds(textMs)} after the sentence ended`}
        >
          {formatSeconds(textMs)}
        </span>
      ) : null}
    </p>
  );
}

function Caption({ entry, reading }: { entry: TranscriptEntry; reading: Reading }) {
  return (
    <li className={`caption caption--${entry.channel}`}>
      <Head channel={entry.channel} speaker={entry.speaker} textMs={entry.textMs} />
      {reading.main ? (
        <LangText
          lang={reading.mainLang}
          as="p"
          className={`caption__main caption__main--${sizeOf(reading.main)}`}
        >
          {reading.main}
        </LangText>
      ) : (
        <p className="caption__pending" aria-hidden="true" />
      )}
      {reading.aside ? (
        <LangText lang={reading.asideLang} as="p" className="caption__aside">
          {reading.aside}
        </LangText>
      ) : null}
    </li>
  );
}

function Captions({ onClose }: { onClose?: () => void }) {
  const transcript = useAppStore((state) => state.transcript);
  const status = useAppStore((state) => captionStatus(state));
  // Whose voice is in the air, for the colour of the mark beside the status.
  const speaker = useAppStore((state): ChannelId | null =>
    state.channels.incoming.speaking ? 'incoming' : state.channels.outgoing.speaking ? 'outgoing' : null,
  );
  // The live voice's running words, only while they are ahead of the conversation: once the
  // sentence itself is there, the same words would stand in the window twice.
  const running = useAppStore((state) => {
    const { speaking, pending, liveTarget } = state.channels.incoming;
    return speaking || pending > 0 ? liveTarget : '';
  });
  const theirs = useAppStore((state) => state.settings.session.channels.incoming.targetLang);

  const shown = useMemo(() => {
    const found: { entry: TranscriptEntry; reading: Reading }[] = [];
    for (let i = transcript.length - 1; i >= 0 && found.length < KEPT; i--) {
      const entry = transcript[i]!;
      const reading = readingOf(entry);
      if (reading) found.unshift({ entry, reading });
    }
    return found;
  }, [transcript]);

  return (
    <div className="captions">
      <header className={cx('captions__bar', speaker && `captions__bar--${speaker}`)}>
        <span className="nuqta" aria-hidden="true" />
        <p className="captions__status">{status}</p>
        <span className="captions__mark" aria-hidden="true">
          Tarjuman
        </span>
        {/* A window without a frame is moved by this bar and closed here. */}
        {onClose ? (
          <button
            type="button"
            className="captions__close"
            onClick={onClose}
            aria-label="Close captions window"
          >
            <X size={13} strokeWidth={1.6} aria-hidden="true" />
          </button>
        ) : null}
      </header>
      {/* Laid out from the bottom up, so the newest line stays in view without any script:
          this page's own scripts are slowed while the call has the screen. */}
      <div className="captions__scroll">
        {shown.length === 0 && !running ? (
          <p className="captions__empty">Captions appear here as soon as someone speaks.</p>
        ) : (
          // The conversation in the main page is the live region: announcing here too would
          // read every caption twice.
          <ol className="captions__list" aria-live="off">
            {shown.map(({ entry, reading }) => (
              <Caption key={entry.id} entry={entry} reading={reading} />
            ))}
            {running ? (
              <li className="caption caption--incoming caption--running">
                <Head channel="incoming" />
                {/* Only the end of the running words: what is being said right now. */}
                <div className={cx('caption__tail', scriptClass(theirs))}>
                  <LangText lang={theirs} as="p" className="caption__main">
                    {running}
                  </LangText>
                </div>
              </li>
            ) : null}
          </ol>
        )}
      </div>
    </div>
  );
}

/**
 * The captions, drawn into the floating window's page. `onClose` is given for a window that
 * has no frame of its own to close it by.
 */
export function CaptionWindow({ target, onClose }: { target: HTMLElement | null; onClose?: () => void }) {
  return target ? createPortal(<Captions onClose={onClose} />, target) : null;
}
