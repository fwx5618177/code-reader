import { useEffect, useRef, useState } from 'react';
import { Settings2, X } from 'lucide-react';
import { AiServiceSettings } from './AiServiceSettings';
import { mobileAi, type MobileAiConfig } from './native-ai';
import { VaultDialog } from './organize/VaultDialog';
import { saveTranscription } from './transcription';
import { useAttachment } from './use-attachment';
import { createUuid } from './uuid';
import { fileName } from './vault-paths';
import workspace from './Workspace.module.scss';
import styles from './AiWorkbench.module.scss';

const messageOf = (failure: unknown): string => failure instanceof Error ? failure.message : String(failure);

export default function TranscriptionDialog({ folderId, path, directory, append, close, saved }: {
  folderId: string;
  path: string;
  directory: string;
  append?: { path: string; save(): Promise<boolean> };
  close(): void;
  saved(path: string): Promise<void>;
}) {
  const audio = useAttachment(folderId, path, true);
  const [config, setConfig] = useState<MobileAiConfig | null>();
  const [settings, setSettings] = useState(false);
  const [settingBusy, setSettingBusy] = useState(false);
  const [sending, setSending] = useState(false);
  const [saving, setSaving] = useState(false);
  const [text, setText] = useState<string>();
  const [error, setError] = useState('');
  const request = useRef<string>();
  const writing = useRef(false);
  const model = config?.transcriptionModel;

  useEffect(() => {
    let active = true;
    void mobileAi.getConfig().then(({ config: stored }) => {
      if (active) setConfig(stored);
    }, (failure: unknown) => {
      if (!active) return;
      setConfig(null);
      setError(messageOf(failure));
    });
    return () => {
      active = false;
      const requestId = request.current;
      request.current = undefined;
      if (requestId) void mobileAi.cancel({ requestId }).catch(() => undefined);
    };
  }, []);

  function cancel() {
    const requestId = request.current;
    request.current = undefined;
    setSending(false);
    if (requestId) void mobileAi.cancel({ requestId }).catch(() => undefined);
  }

  async function transcribe() {
    if (!audio?.asset || !config || !model || request.current) return;
    const requestId = createUuid();
    request.current = requestId;
    setSending(true);
    setError('');
    try {
      const result = await mobileAi.transcribe({ requestId, attachmentToken: audio.asset.token,
        baseUrl: config.baseUrl, transcriptionModel: model });
      if (request.current !== requestId) return;
      if (!result.text.trim()) throw new Error('服务未返回可用的转写文本。');
      setText(result.text);
    } catch (failure) {
      if (request.current !== requestId) return;
      setError(messageOf(failure));
      if (typeof failure === 'object' && failure !== null && 'code' in failure && failure.code === 'AI_CONFIG_CHANGED') {
        const updated = await mobileAi.getConfig().catch(() => ({ config: null }));
        if (request.current === requestId) setConfig(updated.config);
      }
    } finally {
      if (request.current === requestId) {
        request.current = undefined;
        setSending(false);
      }
    }
  }

  async function save(toCurrentNote: boolean) {
    if (!text?.trim() || writing.current || (toCurrentNote && !append)) return;
    writing.current = true;
    setSaving(true);
    setError('');
    try {
      if (toCurrentNote && append && !(await append.save())) throw new Error('请先处理当前笔记的保存冲突。');
      const target = await saveTranscription({ audio: { folderId, path }, text, directory, appendTo: toCurrentNote ? append?.path : undefined });
      await saved(target);
    } catch (failure) {
      setError(messageOf(failure));
    } finally {
      writing.current = false;
      setSaving(false);
    }
  }

  const closePanel = () => { cancel(); close(); };
  return <VaultDialog title="录音转写" busy={saving || settingBusy} close={closePanel} initialFocus="button[aria-label='关闭录音转写']">
    <div className={`${workspace.create} ${styles.panel}`}>
      <div className={workspace.createHeader}>
        <h2>{settings ? 'AI 服务设置' : '录音转写'}</h2>
        <button type="button" className={workspace.iconButton} aria-label="关闭录音转写" disabled={saving || settingBusy}
          onClick={closePanel}><X size={20} aria-hidden="true" /></button>
      </div>
      {settings ? <AiServiceSettings current={config ?? null} setBusy={setSettingBusy} back={() => setSettings(false)}
        done={(next) => { setConfig(next); setSettings(false); setError(''); }} /> : <>
        <p className={styles.hint}>{fileName(path)}</p>
        {text === undefined ? <>
          <div className={styles.service}>
            <span>{config === undefined ? '正在读取设置' : model ?? '请配置转写模型'}</span>
            <button className={workspace.secondary} type="button" disabled={sending || config === undefined} onClick={() => setSettings(true)}>
              <Settings2 size={16} aria-hidden="true" />设置 AI 服务
            </button>
          </div>
          {config && model && <p className={styles.hint}>确认后会将这份音频发送到 {config.baseUrl} 进行转写。</p>}
          {!audio && <p role="status" className={styles.hint}>正在读取音频文件</p>}
          {sending && <p role="status" className={styles.hint}>正在转写音频</p>}
          <div className={styles.actions}>
            {sending ? <button className={workspace.secondary} type="button" onClick={cancel}>取消转写</button>
              : <button className={workspace.primary} type="button" disabled={!audio?.asset || !model}
                onClick={() => void transcribe()}>发送并转写</button>}
          </div>
        </> : <div className={styles.form}>
          <label>转写文本<textarea aria-label="转写文本" rows={8} value={text} disabled={saving}
            onChange={(event) => setText(event.currentTarget.value)} /></label>
          <div className={styles.actions}>
            <button className={workspace.primary} type="button" disabled={saving || !text.trim()}
              onClick={() => void save(false)}>保存为转写笔记</button>
            {append && <button className={workspace.secondary} type="button" disabled={saving || !text.trim()}
              onClick={() => void save(true)}>追加到当前笔记</button>}
          </div>
        </div>}
      </>}
      {(error || audio?.error) && <p className={workspace.formError} role="alert">{error || audio?.error}</p>}
    </div>
  </VaultDialog>;
}
