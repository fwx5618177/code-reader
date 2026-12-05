import { useState, type FormEvent } from 'react';
import { Capacitor } from '@capacitor/core';
import { mobileAi, type MobileAiConfig } from './native-ai';
import workspace from './Workspace.module.scss';
import styles from './AiWorkbench.module.scss';

export function AiServiceSettings({ current, done, back, setBusy }: {
  current: MobileAiConfig | null;
  done(config: MobileAiConfig | null): void;
  back(): void;
  setBusy(value: boolean): void;
}) {
  const [url, setUrl] = useState(current?.baseUrl ?? '');
  const [model, setModel] = useState(current?.model ?? '');
  const [transcriptionModel, setTranscriptionModel] = useState(current?.transcriptionModel ?? '');
  const [key, setKey] = useState('');
  const [removeKey, setRemoveKey] = useState(false);
  const [safariClipperEnabled, setSafariClipperEnabled] = useState(current?.safariClipperEnabled ?? false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const ready = Boolean(url.trim() && (model.trim() || transcriptionModel.trim()));
  const safariClipperAvailable = Capacitor.getPlatform() === 'ios';

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving || !ready) return;
    await change(async () => (await mobileAi.saveConfig({
      baseUrl: url.trim(), model: model.trim(), ...(transcriptionModel.trim() ? { transcriptionModel: transcriptionModel.trim() } : {}),
      ...(key.trim() || removeKey ? { apiKey: key.trim() } : {}),
      ...(safariClipperAvailable ? { safariClipperEnabled: Boolean(model.trim() && safariClipperEnabled) } : {}),
    })).config);
  }

  async function change(action: () => Promise<MobileAiConfig | null>) {
    if (saving) return;
    setSaving(true);
    setBusy(true);
    setError('');
    try { done(await action()); }
    catch (failure) { setError(failure instanceof Error ? failure.message : String(failure)); }
    finally { setSaving(false); setBusy(false); }
  }

  return <form className={styles.form} onSubmit={(event) => void submit(event)}>
    <p className={styles.hint}>填写 OpenAI 兼容服务的地址，并至少配置对话或转写模型中的一种。</p>
    <label>服务地址<input type="url" autoCapitalize="none" autoComplete="off" spellCheck={false} placeholder="https://服务地址/v1"
      disabled={saving} value={url} onChange={(event) => setUrl(event.currentTarget.value)} /></label>
    <label>对话模型（可选）<input autoCapitalize="none" autoComplete="off" spellCheck={false} placeholder="服务方提供的对话模型 ID"
      disabled={saving} value={model} onChange={(event) => setModel(event.currentTarget.value)} /></label>
    <label>转写模型（可选）<input autoCapitalize="none" autoComplete="off" spellCheck={false} placeholder="服务方提供的音频转写模型 ID"
      disabled={saving} value={transcriptionModel} onChange={(event) => setTranscriptionModel(event.currentTarget.value)} /></label>
    <label>API Key<input type="password" autoCapitalize="none" autoComplete="off" disabled={saving || removeKey} value={key}
      placeholder={current?.hasApiKey ? '已保存在设备上，留空沿用' : '服务需要密钥时填写'} onChange={(event) => setKey(event.currentTarget.value)} /></label>
    {current?.hasApiKey && <label className={styles.check}><input type="checkbox" checked={removeKey} disabled={saving} onChange={(event) => {
      setRemoveKey(event.currentTarget.checked);
      setKey('');
    }} />移除已保存的 API Key</label>}
    {safariClipperAvailable && <>
      <label className={styles.check}><input type="checkbox" checked={Boolean(model.trim() && safariClipperEnabled)} disabled={saving || !model.trim()}
        onChange={(event) => setSafariClipperEnabled(event.currentTarget.checked)} />允许 Safari 剪藏使用当前 AI</label>
      <p className={styles.hint}>启用后，Safari 剪藏中经你确认的网页内容可发送到当前 AI 服务。</p>
    </>}
    {error && <p className={workspace.formError} role="alert">{error}</p>}
    <div className={styles.actions}>
      <button type="button" className={workspace.secondary} disabled={saving} onClick={back}>返回</button>
      {current && <button type="button" className={workspace.secondary} disabled={saving} onClick={() => void change(async () => {
        await mobileAi.clearConfig();
        return null;
      })}>清除服务设置</button>}
      <button type="submit" className={workspace.primary} disabled={saving || !ready}>保存设置</button>
    </div>
  </form>;
}
