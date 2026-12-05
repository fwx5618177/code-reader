import { useMemo, useState, useSyncExternalStore } from 'react';
import { applyBaseLayout, BASE_LAYOUT_ROLES, type BaseLayoutRoles, type BaseView } from '@code-reader/vault-views/base-query';
import { isMobileBaseLayout, mobileBaseLayouts } from './BaseResults';
import styles from './MobileBase.module.scss';

const changed = 'code-reader-base-layout-changed';

function subscribe(listener: () => void) {
  window.addEventListener(changed, listener);
  window.addEventListener('storage', listener);
  return () => {
    window.removeEventListener(changed, listener);
    window.removeEventListener('storage', listener);
  };
}

function declaredRoles(view: BaseView): BaseLayoutRoles {
  const options = view.options?.get('roles');
  const roles: BaseLayoutRoles = {};
  if (options instanceof Map) for (const role of BASE_LAYOUT_ROLES) {
    const value = options.get(role);
    if (typeof value === 'string' && value.trim()) roles[role] = value;
  }
  return roles;
}

/** 在设备上授权某个库内的单一自定义类型使用指定原生布局。 */
export function useLocalBaseLayout(folderId: string, view?: BaseView) {
  const customType = view && !isMobileBaseLayout(view.type) ? view.type : undefined;
  const key = customType ? 'code-reader/base-layout/v1/' + JSON.stringify([folderId, customType]) : undefined;
  const alias = useSyncExternalStore(subscribe, () => {
    if (!key) return '';
    try {
      const value = localStorage.getItem(key);
      return value && isMobileBaseLayout(value) ? value : '';
    } catch { return ''; }
  }, () => '');
  const resolved = useMemo(() => view && alias ? applyBaseLayout(view, alias, declaredRoles(view)) : view, [alias, view]);
  return {
    customType, alias, view: resolved,
    set(value: string) {
      if (!key || value && !isMobileBaseLayout(value)) return;
      if (value) localStorage.setItem(key, value);
      else localStorage.removeItem(key);
      window.dispatchEvent(new Event(changed));
    },
  };
}

export function LocalBaseLayoutChooser({ type, value, set }: { type: string; value: string; set: (value: string) => void }) {
  const [error, setError] = useState('');
  return <div className={styles.localLayout}>
    <label>本机布局 · {type}<select value={value} onChange={(event) => {
      try { set(event.currentTarget.value); setError(''); }
      catch { setError('无法在本机保存布局设置'); }
    }}>
      <option value="">默认表格</option>
      {mobileBaseLayouts.map(([layout, name]) => <option key={layout} value={layout}>{name}</option>)}
    </select></label>
    {error && <span role="alert">{error}</span>}
  </div>;
}
