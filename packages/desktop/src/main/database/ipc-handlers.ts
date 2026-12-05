// ================================
// Database IPC Handlers
// Bridge between renderer and main process database
// ================================

import { ipcMain } from 'electron';
import { getSQLiteService, type FTSResult } from './sqlite';
import { parseTransactionStatements } from './statements';
import { FILE_SOURCE_CONFLICT, type DocumentWrite, type StorageWrite } from '../../shared/document-write';
import { hashContent } from '../../render/lib/core/delta/content-hasher';
import { getWorkspaceManager } from '../workspace/workspace-manager';

/**
 * Register all database-related IPC handlers
 */
export function registerDatabaseHandlers(): void {
  const sqlite = getSQLiteService();
  const forWrite = (write?: StorageWrite) => {
    if (!write || typeof write !== 'object') return null;
    const manager = getWorkspaceManager();
    if ('expectedWorkspaceId' in write && write.expectedWorkspaceId !== manager.getCurrent().id) {
      throw new Error('当前知识库已切换，请切回原知识库后重试');
    }
    if ('expectedFolderId' in write && !sqlite.get('SELECT 1 FROM folders WHERE id = ? AND is_deleted = 0', [write.expectedFolderId])) {
      throw new Error('所选文件夹已不存在，请重新选择');
    }
    const id = 'folderId' in write ? write.folderId : write.itemId;
    return typeof id === 'string' ? manager.getActiveVault() : null;
  };
  const guarded = (write?: StorageWrite): write is DocumentWrite =>
    Boolean(write && typeof write === 'object' && 'itemId' in write && typeof write.itemId === 'string' && write.baseHash);
  const checkDocument = (write: DocumentWrite): void => {
    const current = sqlite.get<{ content: string | null }>('SELECT content FROM knowledge_items WHERE id = ? AND is_deleted = 0', [write.itemId]);
    if (!current || hashContent(current.content ?? '') !== write.baseHash) throw new Error(FILE_SOURCE_CONFLICT);
  };

  // ================================
  // Lifecycle Handlers
  // ================================

  /**
   * Initialize the database
   */
  ipcMain.handle('db:initialize', async () => {
    try {
      sqlite.initialize();
      return { success: true };
    } catch (error) {
      console.error('[DB:IPC] Initialize error:', error);
      throw error;
    }
  });

  /**
   * Close the database
   */
  ipcMain.handle('db:close', async () => {
    try {
      sqlite.close();
      return { success: true };
    } catch (error) {
      console.error('[DB:IPC] Close error:', error);
      throw error;
    }
  });

  // ================================
  // Query Handlers
  // ================================

  /**
   * Execute a write query (INSERT, UPDATE, DELETE)
   */
  ipcMain.handle('db:run', async (_event, sql: string, params?: unknown[], write?: StorageWrite) => {
    try {
      const vault = forWrite(write);
      const run = () => sqlite.run(sql, params);
      const result = vault && write ? vault.write(write, run)
        : guarded(write) ? sqlite.transaction(() => { checkDocument(write); return run(); }) : run();
      return {
        changes: result.changes,
        lastInsertRowid: Number(result.lastInsertRowid),
      };
    } catch (error) {
      console.error('[DB:IPC] Run error:', error);
      throw error;
    }
  });

  /**
   * 在同一个事务中依次执行多条写语句：任一失败则全部回滚
   */
  ipcMain.handle('db:transaction', async (_event, statements: unknown, write?: StorageWrite) => {
    try {
      const parsed = parseTransactionStatements(statements);
      const run = () => parsed.map(({ sql, params }) => {
        const result = sqlite.run(sql, params);
        return { changes: result.changes, lastInsertRowid: Number(result.lastInsertRowid) };
      });
      const vault = forWrite(write);
      return vault && write ? vault.write(write, run) : sqlite.transaction(() => {
        if (guarded(write)) checkDocument(write);
        return run();
      });
    } catch (error) {
      console.error('[DB:IPC] Transaction error:', error);
      throw error;
    }
  });

  /**
   * Get a single row
   */
  ipcMain.handle(
    'db:get',
    async <T>(
      _event: Electron.IpcMainInvokeEvent,
      sql: string,
      params?: unknown[]
    ): Promise<T | undefined> => {
      try {
        return sqlite.get<T>(sql, params);
      } catch (error) {
        console.error('[DB:IPC] Get error:', error);
        throw error;
      }
    }
  );

  /**
   * Get all rows
   */
  ipcMain.handle(
    'db:all',
    async <T>(
      _event: Electron.IpcMainInvokeEvent,
      sql: string,
      params?: unknown[]
    ): Promise<T[]> => {
      try {
        return sqlite.all<T>(sql, params);
      } catch (error) {
        console.error('[DB:IPC] All error:', error);
        throw error;
      }
    }
  );

  /**
   * Execute raw SQL (for migrations)
   */
  ipcMain.handle('db:exec', async (_event, sql: string) => {
    try {
      sqlite.exec(sql);
      return { success: true };
    } catch (error) {
      console.error('[DB:IPC] Exec error:', error);
      throw error;
    }
  });

  // ================================
  // Search Handlers
  // ================================

  /**
   * Full-text search
   */
  ipcMain.handle(
    'db:search',
    async (
      _event,
      query: string,
      options?: { types?: string[]; limit?: number; offset?: number }
    ): Promise<FTSResult[]> => {
      try {
        return sqlite.search(query, options);
      } catch (error) {
        console.error('[DB:IPC] Search error:', error);
        throw error;
      }
    }
  );

  /**
   * Rebuild FTS index
   */
  ipcMain.handle('db:rebuildFTS', async () => {
    try {
      sqlite.rebuildFTSIndex();
      return { success: true };
    } catch (error) {
      console.error('[DB:IPC] Rebuild FTS error:', error);
      throw error;
    }
  });

  // ================================
  // Maintenance Handlers
  // ================================

  /**
   * Get schema version
   */
  ipcMain.handle('db:getSchemaVersion', async (): Promise<number> => {
    try {
      return sqlite.getSchemaVersion();
    } catch (error) {
      console.error('[DB:IPC] Get schema version error:', error);
      throw error;
    }
  });

  /**
   * Vacuum the database
   */
  ipcMain.handle('db:vacuum', async () => {
    try {
      sqlite.vacuum();
      return { success: true };
    } catch (error) {
      console.error('[DB:IPC] Vacuum error:', error);
      throw error;
    }
  });

  /**
   * Clear all data from the database
   */
  ipcMain.handle('db:clearAllData', async () => {
    try {
      sqlite.clearAllData();
      return { success: true };
    } catch (error) {
      console.error('[DB:IPC] Clear all data error:', error);
      throw error;
    }
  });

  /**
   * Get database statistics
   */
  ipcMain.handle('db:stats', async () => {
    try {
      return sqlite.getStats();
    } catch (error) {
      console.error('[DB:IPC] Stats error:', error);
      throw error;
    }
  });

  console.log('[DB:IPC] Database handlers registered');
}

/**
 * Cleanup database handlers and close connection
 */
export function cleanupDatabaseHandlers(): void {
  const sqlite = getSQLiteService();
  sqlite.close();

  // Remove handlers
  const handlers = [
    'db:initialize',
    'db:close',
    'db:run',
    'db:transaction',
    'db:get',
    'db:all',
    'db:exec',
    'db:search',
    'db:rebuildFTS',
    'db:getSchemaVersion',
    'db:vacuum',
    'db:stats',
    'db:clearAllData',
  ];

  handlers.forEach((channel) => {
    ipcMain.removeHandler(channel);
  });

  console.log('[DB:IPC] Database handlers cleaned up');
}

export default registerDatabaseHandlers;
