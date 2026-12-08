import { BookOpen, RefreshCw, TriangleAlert } from 'lucide-react';
import type { ReactNode } from 'react';
import { useShallow } from 'zustand/react/shallow';

import { CALL_APPS, type CallApp } from '../../state/types';
import { useAppStore } from '../../state/store';
import { controller } from '../controller';
import { callAppInfo, CALL_APP_INFO, hearingRoutes } from '../lib/callApps';
import { cx } from '../lib/cx';
import { deviceOptions } from '../lib/devices';
import { Segmented, SelectField } from './controls';
import { Dialog } from './Dialog';

function Step({ title, done, children }: { title: string; done?: boolean; children: ReactNode }) {
  return (
    <li className={cx('step', done && 'is-done')}>
      <div className="step__body">
        <h3 className="step__title">
          {title} {done ? <span className="badge badge--ok">done</span> : null}
        </h3>
        {children}
      </div>
    </li>
  );
}

/** Step-by-step wiring of Tarjuman into a call, written for the app the call is in, with live checks. */
export function SetupGuide({
  open,
  onClose,
  overlay,
}: {
  open: boolean;
  onClose: () => void;
  overlay?: ReactNode;
}) {
  const devices = useAppStore((state) => state.devices);
  const sinkId = useAppStore((state) => state.settings.outgoing.sinkId);
  const micDeviceId = useAppStore((state) => state.settings.outgoing.micDeviceId);
  const callApp = useAppStore((state) => state.settings.callApp);
  const captures = useAppStore(
    useShallow((state) => ({
      outgoing: state.channels.outgoing.capture,
      incoming: state.channels.incoming.capture,
    })),
  );
  const captureWarning = useAppStore((state) => state.channels.outgoing.captureWarning);

  const app = callAppInfo(callApp);
  // The desktop app listens to the calling program itself: no sharing, no second cable.
  const direct = devices.canCaptureApps;
  const routes = hearingRoutes(app);
  const hasTab = routes.includes('tab');
  const hasDesktop = routes.includes('screen-or-cable');

  const virtualOutputs = devices.outputs.filter((device) => device.virtual);
  const firstVirtual = virtualOutputs[0];
  const sinkIsVirtual = virtualOutputs.some((device) => device.deviceId === sinkId);
  const realMics = devices.inputs.filter((device) => !device.virtual);
  const micIsReal = micDeviceId !== '' && realMics.some((device) => device.deviceId === micDeviceId);

  return (
    <Dialog
      open={open}
      onClose={onClose}
      title="Use Tarjuman in a call"
      icon={<BookOpen size={18} aria-hidden="true" />}
      overlay={overlay}
    >
      <div className="guide-apps">
        <Segmented<CallApp>
          label="Which app is the call in?"
          value={callApp}
          options={CALL_APPS.map((id) => ({ value: id, label: CALL_APP_INFO[id].name }))}
          onChange={(next) => controller().updateSettings({ callApp: next })}
        />
        <p className="muted small">{app.quirk}</p>
      </div>

      <ol className="steps">
        <Step title="Install a virtual audio cable" done={virtualOutputs.length > 0}>
          <p className="muted">
            A virtual cable is a pretend sound device with two ends: what Tarjuman plays into one end,{' '}
            {app.name} hears as a microphone at the other.
          </p>
          <ul>
            <li>
              <strong>Windows:</strong> VB-CABLE from vb-audio.com/Cable. Restart the computer afterwards. Its
              two ends are called "CABLE Input" (where Tarjuman plays) and "CABLE Output" (what the app
              listens to).
            </li>
            <li>
              <strong>macOS:</strong> BlackHole 2ch (<span className="kbd">brew install blackhole-2ch</span>).
            </li>
            <li>
              <strong>Linux:</strong> a PipeWire or PulseAudio null sink with a remap source (see the
              documentation).
            </li>
          </ul>
          <p className="muted small">
            Never make the cable the Windows default output: all sound of the computer would vanish into it.
          </p>
          <div className="step__actions">
            <span className={virtualOutputs.length > 0 ? 'outcome--ok' : 'muted'}>
              {!devices.labelsAvailable
                ? 'Device names are hidden until microphone access is allowed.'
                : virtualOutputs.length > 0
                  ? `Found: ${virtualOutputs.map((device) => device.label).join(', ')}`
                  : 'No virtual cable found yet.'}
            </span>
            {!devices.labelsAvailable ? (
              <button
                type="button"
                className="button button--small"
                onClick={() => void controller().unlockDeviceLabels()}
              >
                Show device names
              </button>
            ) : (
              <button
                type="button"
                className="button button--small"
                onClick={() => void controller().refreshDevices()}
              >
                <RefreshCw size={13} aria-hidden="true" /> Refresh devices
              </button>
            )}
          </div>
        </Step>

        <Step title={`Send your translated voice into ${app.name}`} done={sinkIsVirtual && micIsReal}>
          {captureWarning ? (
            <div className="guide-warning" role="alert">
              <TriangleAlert size={16} aria-hidden="true" />
              <p>{captureWarning}</p>
            </div>
          ) : null}

          <h4 className="guide-side">In Tarjuman</h4>
          <SelectField
            label="Your microphone"
            value={micDeviceId}
            options={deviceOptions(devices.inputs, micDeviceId, 'Microphone')}
            onChange={(next) => controller().updateSettings({ outgoing: { micDeviceId: next } })}
            note={
              micDeviceId === ''
                ? 'Choose your real microphone by name, not "System default": the default can turn into the cable.'
                : undefined
            }
          />
          <SelectField
            label="Translated voice goes to"
            value={sinkId}
            options={deviceOptions(devices.outputs, sinkId, 'Speaker')}
            onChange={(next) => controller().updateSettings({ outgoing: { sinkId: next } })}
            disabled={!devices.canChooseOutput}
          />
          {firstVirtual && !sinkIsVirtual ? (
            <div className="step__actions">
              <button
                type="button"
                className="button button--small button--primary"
                onClick={() => controller().updateSettings({ outgoing: { sinkId: firstVirtual.deviceId } })}
              >
                Use {firstVirtual.label}
              </button>
            </div>
          ) : null}

          <h4 className="guide-side">In {app.name}</h4>
          <p className="muted">{app.devicePath}. Set:</p>
          <ul>
            <li>
              <strong>Microphone:</strong> the cable's recording end, "CABLE Output" on Windows, "BlackHole
              2ch" on macOS.
            </li>
            {app.processing.map((item) => (
              <li key={item.name}>
                <strong>{item.name}:</strong> {item.setTo}.
              </li>
            ))}
          </ul>
          {!app.confirmed ? (
            <p className="muted small">
              Menu names differ between versions of {app.name}; look for the same settings under their own
              names.
            </p>
          ) : null}
          <p className="guide-rule">Tarjuman plays into CABLE Input. {app.name} listens to CABLE Output.</p>
          {callApp === 'teams-web' ? (
            <p className="muted small">
              The browser asks separately for the Teams tab: allow the microphone there, and check the same
              choice in Chrome's site controls for teams.microsoft.com.
            </p>
          ) : null}
          <div className="step__actions">
            {/* Direct call in the click handler: audio may only start from a user action. */}
            <button
              type="button"
              className="button button--small"
              onClick={() => void controller().playTestPhrase('outgoing')}
            >
              Play a test phrase
            </button>
            <span className="muted small">
              Watch the microphone level in {app.name} move
              {callApp === 'teams-web' || callApp === 'teams-desktop' ? ' ("Make a test call")' : ''}.
            </span>
          </div>
        </Step>

        <Step title={`Let Tarjuman hear ${app.name}`} done={captures.incoming === 'capturing'}>
          <p className="muted">
            Wear headphones, so the translated voice is not picked up by your microphone.
          </p>
          {direct ? (
            <>
              <ul>
                {hasDesktop ? (
                  <li>
                    <strong>
                      {app.surface === 'either' ? 'If it is the desktop program' : 'Nothing to share'}:
                    </strong>{' '}
                    press "Capture their audio". Tarjuman listens to the program itself and picks the calling
                    app that is running; to name it yourself, open the devices and voice of "They speak".
                  </li>
                ) : null}
                {hasTab ? (
                  <li>
                    <strong>
                      {app.surface === 'browser'
                        ? `${app.name} runs in your browser`
                        : 'If the call is in your browser'}
                      :
                    </strong>{' '}
                    in the devices and voice of "They speak", choose that browser as the program. Tarjuman
                    then hears everything the browser plays, so keep other tabs quiet.
                  </li>
                ) : null}
              </ul>
              <p className="muted small">
                While it listens, Tarjuman turns the calling program down in Windows so that it does not talk
                over the translation, and gives it its volume back when you stop.
              </p>
            </>
          ) : (
            <>
              <ul>
                {hasTab ? (
                  <li>
                    <strong>
                      {app.surface === 'browser'
                        ? `${app.name} (in a browser tab)`
                        : 'If the call is in a browser tab'}
                      {app.surface === 'browser' ? ', simplest' : ''}:
                    </strong>{' '}
                    press "Capture their audio", choose the tab of the call and tick "Also share tab audio".
                  </li>
                ) : null}
                {hasDesktop ? (
                  <>
                    <li>
                      <strong>
                        {app.surface === 'either' ? 'If it is the desktop program' : 'Share the screen'}:
                      </strong>{' '}
                      press "Capture their audio", choose "Entire screen" and tick "Also share system audio"
                      (the box is at the bottom of Chrome's dialog). This works on Windows, and on macOS 14.2
                      or newer.
                    </li>
                    <li>
                      <strong>Most dependable:</strong> set the speaker of {app.name} to a second virtual
                      cable and select it under "Audio device" in the devices and voice of "They speak".
                    </li>
                  </>
                ) : null}
              </ul>
              <p className="muted small">
                Live mode on the listening side needs the tab, the second cable, or Windows 11 with a current
                Chrome, which leaves Tarjuman's own voice out of the shared sound.
              </p>
            </>
          )}
          <div className="step__actions">
            <button
              type="button"
              className="button button--small"
              onClick={() => void controller().playTestPhrase('incoming')}
            >
              Play a test phrase
            </button>
            <span className="muted small">You should hear it in your headphones.</span>
          </div>
        </Step>

        <Step
          title="Start interpreting"
          done={captures.outgoing === 'capturing' && captures.incoming === 'capturing'}
        >
          <p className="muted">
            Speak in complete sentences and pause briefly between them: each sentence is translated when you
            pause.
          </p>
          <div className="step__actions">
            <button
              type="button"
              className="button button--primary"
              disabled={captures.outgoing === 'capturing' || captures.outgoing === 'starting'}
              onClick={() => void controller().startChannel('outgoing')}
            >
              Start microphone
            </button>
            <button
              type="button"
              className="button button--primary"
              disabled={captures.incoming === 'capturing' || captures.incoming === 'starting'}
              onClick={() => void controller().startChannel('incoming')}
            >
              Capture their audio
            </button>
          </div>
        </Step>
      </ol>
    </Dialog>
  );
}
