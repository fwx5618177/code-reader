export async function fetchDesktopMapResource(url: string, signal: AbortSignal) {
  if (signal.aborted) throw new DOMException('地图请求已取消', 'AbortError');
  const resource = await window.electron.web.fetchMapResource(url);
  if (signal.aborted) throw new DOMException('地图请求已取消', 'AbortError');
  return resource;
}
