// ================================
// 落盘注册表（渲染进程唯一入口）
// 持有防抖写入的模块在此注册 flush 回调；主进程在切换知识库（关闭数据库、重新加载窗口）
// 与关闭窗口、退出应用前发出落盘请求，本模块并发执行全部回调后回 ack
// ================================

/** 立即写回尚未落盘的数据；完成（或失败）后 resolve/reject */
export type FlushCallback = () => Promise<void>;

export interface FlushRegistry {
  /** 注册回调，返回注销函数 */
  register: (callback: FlushCallback, documentId?: string) => () => void;
  /** 并发执行全部回调；严格模式等待每个回调后汇总失败。 */
  flushAll: (options?: { strict?: boolean; documentId?: string }) => Promise<void>;
}

export function createFlushRegistry(): FlushRegistry {
  const callbacks = new Map<FlushCallback, string | undefined>();

  return {
    register(callback, documentId) {
      callbacks.set(callback, documentId);
      return () => {
        callbacks.delete(callback);
      };
    },

    async flushAll(options) {
      // 先复制：回调执行期间的注册/注销不影响本轮
      const selected = [...callbacks].filter(([, id]) => options?.documentId === undefined || id === options.documentId);
      const results = await Promise.allSettled(selected.map(([callback]) => Promise.resolve().then(callback)));
      const errors = results.flatMap((result) => result.status === 'rejected' ? [result.reason as unknown] : []);
      for (const error of errors) console.error('[Flush] 落盘回调失败:', error);
      if (options?.strict && errors.length > 0) throw new Error(errors.map(String).join('\n'));
    },
  };
}

const registry = createFlushRegistry();

export const registerFlush = registry.register;
export const flushAll = registry.flushAll;
export const flushDocument = (documentId: string) => registry.flushAll({ documentId, strict: true });

/**
 * 响应主进程的落盘请求，返回取消订阅函数；应用启动时调用一次
 */
export function listenForFlushRequests(): () => void {
  return window.electron.lifecycle.onFlushRequest(() => flushAll({ strict: true }));
}
