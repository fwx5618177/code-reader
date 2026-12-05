import { useCallback, useEffect, useRef, useState } from 'react';
import type { BrowserClipSummary } from '../../../shared/browser-clipper';
import { ipcErrorMessage } from '../../lib/utils/ipc-error';

export function useBrowserClips() {
  const [items, setItems] = useState<BrowserClipSummary[]>([]);
  const [error, setError] = useState('');
  const request = useRef(0);
  const refresh = useCallback(() => {
    const current = ++request.current;
    void window.electron.browserClipper.list().then((value) => {
      if (request.current !== current) return;
      setItems(value);
      setError('');
    }, (failure: unknown) => {
      if (request.current === current) setError(ipcErrorMessage(failure));
    });
  }, []);
  useEffect(() => {
    const unsubscribe = window.electron.browserClipper.onChanged(refresh);
    refresh();
    return () => { request.current += 1; unsubscribe(); };
  }, [refresh]);
  return { items, error, refresh };
}
