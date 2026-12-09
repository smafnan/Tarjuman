import {
  CircleAlert,
  CircleCheck,
  CircleMinus,
  CircleX,
  ExternalLink,
  Plus,
  Settings,
  Trash2,
} from 'lucide-react';
import { useEffect, useState, type ReactNode } from 'react';

import type {
  DiagnosticsReport,
  KeysResponse,
  KeyStatus,
  SpeechCheckReport,
  SpeechCheckResult,
} from '../../../../shared/api';
import { LANG_CODES, LANGUAGES, type LangCode } from '../../../../shared/languages';
import {
  followsOriginal,
  MAX_GLOSSARY_ENTRIES,
  MAX_GLOSSARY_TERM_CHARS,
  MAX_MEETING_CONTEXT_CHARS,
  type ChannelId,
  type Engine,
  type GlossaryEntry,
} from '../../../../shared/settings';
import { useAppStore } from '../../state/store';
import { PAUSE_MS_MAX, PAUSE_MS_MIN } from '../../state/types';
import { controller } from '../controller';
import { sessionChannelPatch } from '../lib/channels';
import { engineLine, ENGINE_LABEL_LONG } from '../lib/engine';
import { errorMessage } from '../lib/format';
import {
  callChoice,
  callPatch,
  captionChoices,
  hearPatch,
  OWN_VOICE,
  spokenPatch,
  type CallChoice,
} from '../lib/languages';
import { PROVIDER_KIND_LABEL } from '../lib/providers';
import { nextTab } from '../lib/tabs';
import { Segmented, SelectField, Slider, Spinner, Switch } from './controls';
import { Dialog } from './Dialog';
import { LangText } from './LangText';

export type SettingsTab = 'keys' | 'languages' | 'audio' | 'appearance';

const TABS: { id: SettingsTab; label: string }[] = [
  { id: 'keys', label: 'API keys' },
  { id: 'languages', label: 'Languages & style' },
  { id: 'audio', label: 'Audio' },
  { id: 'appearance', label: 'Appearance' },
];

// ---------------------------------------------------------------------------------------
// API keys
// ---------------------------------------------------------------------------------------

function KeyCard({
  status,
  writable,
  onSaved,
}: {
  status: KeyStatus;
  writable: boolean;
  onSaved: (response: KeysResponse) => void;
}) {
  const [value, setValue] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (next: string | null) => {
    setBusy(true);
    setError(null);
    try {
      onSaved(await controller().saveKeys({ [status.name]: next }));
      setValue('');
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  const state =
    status.source === 'env'
      ? 'Set in the environment'
      : status.source === 'file'
        ? `Saved (${status.hint ?? '••••'})`
        : 'Not set';

  return (
    <div className="card">
      <div className="card__head">
        <span className="card__title">{status.label}</span>
        {status.recommended ? <span className="badge badge--accent">Recommended</span> : null}
        <span className={`badge ${status.set ? 'badge--ok' : ''}`}>{state}</span>
        <span className="card__spacer" />
        <a href={status.signupUrl} target="_blank" rel="noopener noreferrer" className="small">
          Get a free key <ExternalLink size={12} aria-hidden="true" />
        </a>
      </div>
      <p className="muted small">{status.description}</p>
      {status.source === 'env' ? (
        <p className="field__note">
          This key comes from the server's environment and cannot be changed here.
        </p>
      ) : (
        <form
          className="row"
          onSubmit={(event) => {
            event.preventDefault();
            if (value.trim()) void submit(value.trim());
          }}
        >
          <div className="field">
            <input
              className="input"
              type="password"
              autoComplete="off"
              spellCheck={false}
              aria-label={`${status.label} key`}
              placeholder={status.set ? 'Paste a new key to replace it' : 'Paste the key here'}
              value={value}
              disabled={!writable || busy}
              onChange={(event) => setValue(event.target.value)}
            />
          </div>
          <button
            type="submit"
            className="button button--primary"
            disabled={!writable || busy || !value.trim()}
          >
            {busy ? <Spinner /> : null} Save
          </button>
          {status.source === 'file' ? (
            <button
              type="button"
              className="button"
              disabled={!writable || busy}
              onClick={() => void submit(null)}
            >
              Remove
            </button>
          ) : null}
        </form>
      )}
      {error ? <p className="field__note field__note--danger">{error}</p> : null}
    </div>
  );
}

const OUTCOME = {
  ok: { icon: CircleCheck, label: 'OK' },
  // It answered, so the key works; the detail says what was doubtful about the answer.
  warning: { icon: CircleAlert, label: 'Connected' },
  failed: { icon: CircleX, label: 'Failed' },
  skipped: { icon: CircleMinus, label: 'Not set up' },
} as const;

function Diagnostics() {
  const [report, setReport] = useState<DiagnosticsReport | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const run = async () => {
    setBusy(true);
    setError(null);
    try {
      setReport(await controller().runDiagnostics());
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="stack stack--tight">
      <div className="row">
        <button type="button" className="button" disabled={busy} onClick={() => void run()}>
          {busy ? <Spinner /> : null} Test providers
        </button>
        <span className="muted small">
          Sends one small real request to each provider that is set up. Speech recognition is sent a tone
          without words: that shows whether it answers and whether it invents words, not how well it
          recognizes speech.
        </span>
      </div>
      {error ? <p className="field__note field__note--danger">{error}</p> : null}
      {report ? (
        <table className="table">
          <thead>
            <tr>
              <th scope="col">Step</th>
              <th scope="col">Provider</th>
              <th scope="col">Result</th>
              <th scope="col">Time</th>
              <th scope="col">Detail</th>
            </tr>
          </thead>
          <tbody>
            {report.results.map((result) => {
              const Icon = OUTCOME[result.outcome].icon;
              return (
                <tr key={`${result.kind}:${result.id}`}>
                  <td>{PROVIDER_KIND_LABEL[result.kind]}</td>
                  <td>{result.label}</td>
                  <td className={`outcome--${result.outcome}`}>
                    <Icon size={14} aria-hidden="true" /> {OUTCOME[result.outcome].label}
                  </td>
                  <td>{result.outcome === 'skipped' ? '—' : `${result.ms} ms`}</td>
                  <td dir="auto">{result.detail}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      ) : null}
    </div>
  );
}

/** How much of the sentence a recognizer must get right to count as good. */
const GOOD_ACCURACY = 0.85;

function speechVerdict(result: SpeechCheckResult) {
  if (result.outcome === 'skipped') return { tone: 'skipped', icon: CircleMinus, label: 'Skipped' } as const;
  if (result.outcome === 'failed') return { tone: 'failed', icon: CircleX, label: 'Failed' } as const;
  const share = result.accuracy ?? 0;
  const good = share >= GOOD_ACCURACY;
  return {
    tone: good ? 'ok' : 'warning',
    icon: good ? CircleCheck : CircleAlert,
    label: `${Math.round(share * 100)}% of words`,
  } as const;
}

/** How well each recognizer writes down real speech: a known sentence per language of the call. */
function SpeechCheck() {
  const [reports, setReports] = useState<SpeechCheckReport[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const run = async () => {
    setBusy(true);
    setError(null);
    try {
      setReports(await controller().runSpeechCheck());
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="stack stack--tight">
      <div className="row">
        <button type="button" className="button" disabled={busy} onClick={() => void run()}>
          {busy ? <Spinner /> : null} Test speech recognition
        </button>
        <span className="muted small">
          Has the app&apos;s voice say one sentence in each language of the call, and shows how much of it
          each speech recognizer wrote down correctly.
        </span>
      </div>
      {error ? <p className="field__note field__note--danger">{error}</p> : null}
      {reports?.map((report) => (
        <table className="table" key={report.lang}>
          <caption>
            {LANGUAGES[report.lang].name}, said: <LangText lang={report.lang}>{report.expected}</LangText>
          </caption>
          <thead>
            <tr>
              <th scope="col">Provider</th>
              <th scope="col">Result</th>
              <th scope="col">Time</th>
              <th scope="col">Wrote down</th>
            </tr>
          </thead>
          <tbody>
            {report.results.map((result) => {
              const verdict = speechVerdict(result);
              const Icon = verdict.icon;
              return (
                <tr key={result.id}>
                  <td>{result.label}</td>
                  <td className={`outcome--${verdict.tone}`}>
                    <Icon size={14} aria-hidden="true" /> {verdict.label}
                  </td>
                  <td>{result.outcome === 'skipped' ? '—' : `${result.ms} ms`}</td>
                  <td>
                    {result.outcome === 'ok' ? (
                      <LangText lang={report.lang}>{result.heard || '(nothing)'}</LangText>
                    ) : (
                      result.detail
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      ))}
    </div>
  );
}

function KeysTab() {
  const [keys, setKeys] = useState<KeysResponse | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    controller()
      .getKeys()
      .then((response) => {
        if (!cancelled) setKeys(response);
      })
      .catch((e: unknown) => {
        if (!cancelled) setError(errorMessage(e));
      });
    return () => {
      cancelled = true;
    };
  }, []);

  if (error) return <p className="field__note field__note--danger">Could not load the keys: {error}</p>;
  if (!keys) {
    return (
      <p className="muted">
        <Spinner /> Loading…
      </p>
    );
  }

  return (
    <div className="stack">
      <p className="muted">
        Tarjuman uses free tiers of these services. Keys are stored on the computer that runs the Tarjuman
        server and are never sent to the browser again.
      </p>
      {!keys.writable ? (
        <p className="field__note field__note--warn">
          This server does not accept keys from the browser. Set them in its environment (.env file) instead.
        </p>
      ) : null}
      {keys.problems.map((problem) => (
        <p key={problem} className="field__note field__note--warn" role="alert">
          {problem}
        </p>
      ))}
      {keys.keys.map((status) => (
        <KeyCard key={status.name} status={status} writable={keys.writable} onSaved={setKeys} />
      ))}
      <Diagnostics />
      <SpeechCheck />
    </div>
  );
}

// ---------------------------------------------------------------------------------------
// Languages & style
// ---------------------------------------------------------------------------------------

function GlossaryEditor() {
  const glossary = useAppStore((state) => state.settings.session.glossary);
  // Rows are edited locally so a half-typed term is not sanitised away while typing.
  const [rows, setRows] = useState<GlossaryEntry[]>(glossary);

  const commit = (next: GlossaryEntry[]) => {
    setRows(next);
    controller().updateSettings({ session: { glossary: next.filter((row) => row.term.trim()) } });
  };
  const edit = (index: number, patch: Partial<GlossaryEntry>) =>
    commit(rows.map((row, i) => (i === index ? { ...row, ...patch } : row)));

  return (
    <div className="stack stack--tight">
      <h3 className="section-title">Glossary</h3>
      <p className="muted small">
        Names and terms that must be rendered exactly. Leave the translation empty to keep a term unchanged.
      </p>
      <div className="glossary">
        {rows.map((row, index) => (
          <div className="glossary__row" key={index}>
            <input
              className="input"
              dir="auto"
              aria-label={`Term ${index + 1}`}
              placeholder="Term, as spoken"
              maxLength={MAX_GLOSSARY_TERM_CHARS}
              value={row.term}
              onChange={(event) => edit(index, { term: event.target.value })}
            />
            <input
              className="input"
              dir="auto"
              aria-label={`Translation of term ${index + 1}`}
              placeholder="Must be rendered as (optional)"
              maxLength={MAX_GLOSSARY_TERM_CHARS}
              value={row.translation}
              onChange={(event) => edit(index, { translation: event.target.value })}
            />
            <button
              type="button"
              className="icon-button"
              aria-label={`Remove term ${index + 1}`}
              onClick={() => commit(rows.filter((_, i) => i !== index))}
            >
              <Trash2 size={15} aria-hidden="true" />
            </button>
          </div>
        ))}
      </div>
      <div>
        <button
          type="button"
          className="button button--small"
          disabled={rows.length >= MAX_GLOSSARY_ENTRIES}
          onClick={() => setRows([...rows, { term: '', translation: '' }])}
        >
          <Plus size={14} aria-hidden="true" /> Add a term
        </button>
      </div>
    </div>
  );
}

function MeetingContext() {
  const saved = useAppStore((state) => state.settings.session.meetingContext);
  // The text is edited locally: the stored copy is trimmed on every change, and writing that
  // back into the field would swallow each space the moment it is typed.
  const [text, setText] = useState(saved);
  return (
    <div className="field">
      <div className="field__head">
        <label className="field__label" htmlFor="meeting-context">
          Meeting context
        </label>
        <span className="field__note">
          {text.length} / {MAX_MEETING_CONTEXT_CHARS}
        </span>
      </div>
      <textarea
        id="meeting-context"
        className="textarea"
        dir="auto"
        maxLength={MAX_MEETING_CONTEXT_CHARS}
        placeholder="For example: weekly planning call of a software team; we discuss releases, tickets and deadlines."
        value={text}
        onChange={(event) => {
          setText(event.target.value);
          controller().updateSettings({ session: { meetingContext: event.target.value } });
        }}
      />
      <p className="field__note">
        One or two sentences about the meeting help the translator pick the right terms.
      </p>
    </div>
  );
}

/**
 * Live or sentence by sentence for one side. The one line under the switch is the same one
 * the console shows; the facts for both ways are set out once, below the two switches.
 */
function EngineChoice({ channel }: { channel: ChannelId }) {
  const engine = useAppStore((state) => state.settings.session.channels[channel].engine);
  const untranslated = useAppStore((state) => followsOriginal(state.settings.session.channels[channel]));
  const server = useAppStore((state) => state.server?.live ?? null);
  const runtime = useAppStore((state) => state.channels[channel]);
  const line = engineLine({
    channel,
    engine,
    untranslated,
    server,
    live: runtime.live,
    liveNote: runtime.liveNote,
    capturing: runtime.capture === 'capturing',
  });
  return (
    <div className={`engine-choice engine-choice--${channel}`}>
      <Segmented<Engine>
        label={channel === 'outgoing' ? 'Your side: what you speak' : 'Their side: what they speak'}
        value={engine}
        options={[
          { value: 'live', label: ENGINE_LABEL_LONG.live },
          { value: 'sentence', label: ENGINE_LABEL_LONG.sentence },
        ]}
        onChange={(next) => controller().updateSettings(sessionChannelPatch(channel, { engine: next }))}
      />
      <p className={`field__note${line.tone === 'warn' ? ' field__note--warn' : ''}`}>{line.text}</p>
    </div>
  );
}

function Engines() {
  const server = useAppStore((state) => state.server?.live ?? null);
  return (
    <div className="stack stack--tight engines">
      <h3 className="section-title">How each side is interpreted</h3>
      <p className="muted small">
        The two sides are chosen separately: what the other person hears from you should be exact, and you
        cannot check it; what you hear from them you can check against the captions, and following a long turn
        while it is spoken is worth more.
      </p>
      <div className="engine-choices">
        <EngineChoice channel="outgoing" />
        <EngineChoice channel="incoming" />
      </div>
      <dl className="engine-facts">
        <div>
          <dt>Live</dt>
          <dd>
            Starts speaking while the other person is still talking: the voice starts about 3 s after the
            speaker begins and ends 2.5 to 3 s after they stop. On the same recordings its translations scored
            10 to 30 % lower than sentence by sentence.
            {server?.label ? ` Model: ${server.label}.` : ''}
          </dd>
        </div>
        <div>
          <dt>Sentence by sentence</dt>
          <dd>
            Each sentence is recognized, translated and then spoken once it has ended: the voice starts 2 to 4
            s after the sentence. This is the most exact way, and every step can be steered.
          </dd>
        </div>
        <div>
          <dt>In both</dt>
          <dd>
            The sentence steps still write the conversation, and their voice takes over whenever live cannot
            speak. The glossary, the form of address and the choice of voice apply to that conversation text
            and to the sentence voice, not to the live voice.
          </dd>
        </div>
        <div>
          <dt>Privacy</dt>
          <dd>
            On Google&apos;s free tier, Google may use the audio to improve its products, as with the other
            free Google steps.
          </dd>
        </div>
      </dl>
    </div>
  );
}

/**
 * A person's own languages: what they speak and what the call hears from them, what the
 * others speak and what they hear of it. In a call between two languages the first choice of
 * each row is enough, and the other follows; in a meeting of many, each is chosen freely.
 */
function LanguagesTab() {
  const settings = useAppStore((state) => state.settings);
  const session = settings.session;
  const { outgoing, incoming } = session.channels;
  const named = (code: LangCode) => ({
    value: code,
    label: `${LANGUAGES[code].name} · ${LANGUAGES[code].nativeName}`,
  });
  const spoken = LANG_CODES.map(named);
  const forTheCall = [
    ...LANG_CODES.filter((code) => code !== outgoing.sourceLang).map((code) => ({
      value: code as string,
      label: `${LANGUAGES[code].name} · translated voice`,
    })),
    { value: OWN_VOICE as string, label: 'My own voice · not translated' },
  ];
  // The language they speak is a choice too: they are then heard as they are.
  const forMe = LANG_CODES.map((code) =>
    code === incoming.sourceLang
      ? { value: code, label: `${LANGUAGES[code].name} · their own voice, not translated` }
      : named(code),
  );
  const asTheyAre = incoming.targetLang === incoming.sourceLang;
  const theirs = LANGUAGES[incoming.sourceLang].name;
  const captions = captionChoices(session);
  const call = callChoice(session);

  const apply = (patch: ReturnType<typeof spokenPatch>) => {
    if (patch) controller().updateSettings(patch);
  };

  return (
    <div className="stack">
      <div className="row row--top">
        <SelectField
          label="I speak"
          value={outgoing.sourceLang}
          options={spoken}
          onChange={(value) => apply(spokenPatch(session, 'mine', value as LangCode, false))}
        />
        <SelectField
          label="The call hears me in"
          value={call}
          options={forTheCall}
          onChange={(value) => apply(callPatch(settings, value as CallChoice))}
          note={
            call === OWN_VOICE
              ? 'Your own voice goes into the call as it is. Your words are still written down.'
              : undefined
          }
        />
      </div>
      <div className="row row--top">
        <SelectField
          label="They speak"
          value={incoming.sourceLang}
          options={spoken}
          onChange={(value) => apply(spokenPatch(session, 'theirs', value as LangCode, false))}
          note="The language of the people in the call who do not use Tarjuman."
        />
        <SelectField
          label="I hear them in"
          value={incoming.targetLang}
          options={forMe}
          onChange={(value) => apply(hearPatch(session, value as LangCode))}
          note={
            asTheyAre
              ? `People who speak ${theirs} are heard as they are. Nothing of what they say is translated.`
              : undefined
          }
        />
      </div>
      <Switch
        checked={incoming.speak}
        onChange={(speak) => controller().updateSettings(sessionChannelPatch('incoming', { speak }))}
        label={
          asTheyAre
            ? `Speak colleagues in my room to me in ${theirs}`
            : 'Speak their words to me in that language'
        }
        note={
          asTheyAre
            ? `For colleagues who speak another language, unless the call already hears them in ${theirs}.`
            : incoming.speak
              ? undefined
              : 'You hear their own voice and read the captions.'
        }
      />

      <Engines />

      {captions.length > 0 ? (
        <fieldset className="segmented">
          <legend className="field__label">Also show captions in</legend>
          <div className="checks">
            {captions.map((code) => (
              <label key={code} className="check">
                <input
                  type="checkbox"
                  checked={session.captionLangs.includes(code)}
                  onChange={(event) =>
                    controller().updateSettings({
                      session: {
                        captionLangs: event.target.checked
                          ? [...session.captionLangs, code]
                          : session.captionLangs.filter((lang) => lang !== code),
                      },
                    })
                  }
                />
                {LANGUAGES[code].name}
              </label>
            ))}
          </div>
        </fieldset>
      ) : null}

      <Segmented
        label="Form of address"
        value={session.formality}
        options={[
          { value: 'formal', label: 'Formal — "Sie" / "آپ"' },
          { value: 'informal', label: 'Informal — "du"' },
        ]}
        onChange={(formality) => controller().updateSettings({ session: { formality } })}
      />

      <MeetingContext />

      <GlossaryEditor />
    </div>
  );
}

// ---------------------------------------------------------------------------------------
// Audio and appearance
// ---------------------------------------------------------------------------------------

function AudioTab() {
  const settings = useAppStore((state) => state.settings);
  const update = controller().updateSettings.bind(controller());
  return (
    <div className="stack">
      <Switch
        checked={settings.headphones}
        onChange={(headphones) => update({ headphones })}
        label="I am using headphones"
        note="Leave this on when translated speech only reaches your ears. Without headphones, turn it off: the microphone is then paused while a translation plays, so it is not translated again."
      />
      <Segmented
        label="Speech detection sensitivity"
        value={settings.vadSensitivity}
        options={[
          { value: 'low', label: 'Low' },
          { value: 'normal', label: 'Normal' },
          { value: 'high', label: 'High' },
        ]}
        onChange={(vadSensitivity) => update({ vadSensitivity })}
      />
      <p className="field__note">
        Low ignores background voices in a noisy room; High also catches quiet or distant speakers.
      </p>
      <Slider
        label="Pause that ends a sentence"
        value={settings.pauseMs}
        min={PAUSE_MS_MIN}
        max={PAUSE_MS_MAX}
        step={50}
        format={(value) => `${value} ms`}
        onChange={(pauseMs) => update({ pauseMs })}
        note="Shorter is faster but cuts sentences in the middle more often; longer waits for complete sentences."
      />
      <Switch
        checked={settings.browserTtsFallback}
        onChange={(browserTtsFallback) => update({ browserTtsFallback })}
        label="Use the browser's voice if the server voice fails"
        note="The browser's voice always plays on the default speakers, so it only helps for what you hear."
      />
    </div>
  );
}

function AppearanceTab() {
  const ui = useAppStore((state) => state.settings.ui);
  const update = controller().updateSettings.bind(controller());
  return (
    <div className="stack">
      <Segmented
        label="Theme"
        // Dark is the interface as designed; a `system` saved by an earlier version shows as dark.
        value={ui.theme === 'light' ? 'light' : 'dark'}
        options={[
          { value: 'dark', label: 'Dark' },
          { value: 'light', label: 'Daylight' },
        ]}
        onChange={(theme) => update({ ui: { theme } })}
      />
      <Segmented
        label="Urdu typeface"
        value={ui.urduFont}
        options={[
          {
            value: 'nastaliq',
            label: (
              <>
                Nastaliq ·{' '}
                <span className="font-preview font-preview--nastaliq" lang="ur" dir="rtl">
                  اردو
                </span>
              </>
            ),
          },
          {
            value: 'naskh',
            label: (
              <>
                Naskh ·{' '}
                <span className="font-preview font-preview--naskh" lang="ur" dir="rtl">
                  اردو
                </span>
              </>
            ),
          },
        ]}
        onChange={(urduFont) => update({ ui: { urduFont } })}
      />
      <Slider
        label="Caption size"
        value={ui.captionScale}
        min={0.85}
        max={1.6}
        step={0.05}
        format={(value) => `${Math.round(value * 100)}%`}
        onChange={(captionScale) => update({ ui: { captionScale } })}
      />
    </div>
  );
}

// ---------------------------------------------------------------------------------------

interface SettingsDialogProps {
  open: boolean;
  tab: SettingsTab;
  onTabChange: (tab: SettingsTab) => void;
  onClose: () => void;
  overlay?: ReactNode;
}

export function SettingsDialog({ open, tab, onTabChange, onClose, overlay }: SettingsDialogProps) {
  const version = useAppStore((state) => state.server?.version);
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title="Settings"
      icon={<Settings size={18} aria-hidden="true" />}
      overlay={overlay}
      footer={
        <>
          <span>{version ? `Tarjuman ${version}` : 'Tarjuman'}</span>
          <span>Settings are saved in this browser.</span>
        </>
      }
    >
      <div
        className="tabs"
        role="tablist"
        aria-label="Settings sections"
        onKeyDown={(event) => {
          const next = nextTab(
            TABS.map((item) => item.id),
            tab,
            event.key,
          );
          if (next === null) return;
          event.preventDefault();
          onTabChange(next);
          document.getElementById(`settings-tab-${next}`)?.focus();
        }}
      >
        {TABS.map((item) => (
          <button
            key={item.id}
            type="button"
            role="tab"
            className="tab"
            id={`settings-tab-${item.id}`}
            aria-selected={tab === item.id}
            tabIndex={tab === item.id ? 0 : -1}
            aria-controls="settings-panel"
            onClick={() => onTabChange(item.id)}
          >
            {item.label}
          </button>
        ))}
      </div>
      {/* Keyed by tab, so each section eases in when it is chosen. */}
      <div key={tab} role="tabpanel" id="settings-panel" aria-labelledby={`settings-tab-${tab}`}>
        {tab === 'keys' ? <KeysTab /> : null}
        {tab === 'languages' ? <LanguagesTab /> : null}
        {tab === 'audio' ? <AudioTab /> : null}
        {tab === 'appearance' ? <AppearanceTab /> : null}
      </div>
    </Dialog>
  );
}
