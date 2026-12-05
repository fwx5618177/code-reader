import { useCallback, useEffect, useRef, useState } from 'react';
import { Mic, Square } from 'lucide-react';
import { mobileShell } from './native-vault';
import { mobileRecording, type RecordingSession } from './native-recording';
import { formatRecordingDuration } from './recording-time';
import workspace from './Workspace.module.scss';
import styles from './RecordingControl.module.scss';

interface Props {
  available: boolean;
  disabled?: boolean;
  onCapture(id: string): void;
  onInboxChanged(): void;
}

const errorMessage = (failure: unknown) => failure instanceof Error ? failure.message : String(failure);

export function RecordingControl({ available, disabled, onCapture, onInboxChanged }: Props) {
  const [recording, setRecording] = useState<RecordingSession | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [now, setNow] = useState(Date.now);
  const sequence = useRef(0);
  const acting = useRef(false);

  const refresh = useCallback(async () => {
    const request = ++sequence.current;
    try {
      const result = await mobileRecording.status();
      if (request === sequence.current) setRecording(result.recording);
    } catch { /* 用户发起或停止录音时会显示原生错误。 */ }
  }, []);

  useEffect(() => {
    if (!mobileShell) return;
    const changed = () => {
      void refresh();
      onInboxChanged();
    };
    const visible = () => { if (document.visibilityState !== 'hidden') changed(); };
    const subscription = mobileRecording.addListener('recordingChanged', changed);
    void subscription.catch(() => {});
    void refresh();
    document.addEventListener('visibilitychange', visible);
    return () => {
      sequence.current += 1;
      document.removeEventListener('visibilitychange', visible);
      void subscription.then((listener) => listener.remove()).catch(() => {});
    };
  }, [onInboxChanged, refresh]);

  useEffect(() => {
    if (recording?.phase !== 'recording') return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 500);
    return () => window.clearInterval(timer);
  }, [recording?.id, recording?.phase]);

  async function perform() {
    if (acting.current || (!recording && disabled)) return;
    acting.current = true;
    setBusy(true);
    setError('');
    try {
      if (recording) {
        const { captureId } = await mobileRecording.stop({ id: recording.id });
        sequence.current += 1;
        setRecording(null);
        onCapture(captureId);
      } else {
        const result = await mobileRecording.start();
        sequence.current += 1;
        setRecording(result.recording);
      }
    } catch (failure) {
      setError(errorMessage(failure));
      await refresh();
    } finally {
      acting.current = false;
      setBusy(false);
    }
  }

  if (!mobileShell || (!available && !recording && !busy)) return null;
  const recordingNow = recording?.phase === 'recording';
  const pending = recording?.phase === 'pending';
  const label = pending ? '重试保存录音' : recordingNow ? '停止录音' : '开始录音';
  const Icon = recordingNow ? Square : Mic;

  return <section className={styles.capture} aria-label="录音">
    <div className={styles.row}>
      <button type="button" className={recording ? workspace.primary : workspace.secondary}
        disabled={busy || (!recording && disabled)} onClick={() => void perform()}>
        <Icon size={18} aria-hidden="true" />
        {label}
      </button>
      {recordingNow && <div className={styles.status}>
        <span role="status">录音中</span>
        <time aria-label="录音时长">{formatRecordingDuration(now - recording.startedAt)}</time>
      </div>}
      {pending && <span role="status" className={styles.status}>录音原件待保存</span>}
    </div>
    {error && <p className={workspace.formError} role="alert">{error}</p>}
  </section>;
}
