import type { ImportResult } from '../../types/role';
import type { RoleImportWorkerRequest, RoleImportWorkerResponse } from './roleImportWorkerProtocol';

class RoleParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RoleParseError';
  }
}

function parseRoleBytesInWorker(bytes: Uint8Array): Promise<ImportResult> {
  return new Promise<ImportResult>((resolve, reject) => {
    let worker: Worker | null = null;
    let deadline: ReturnType<typeof setTimeout> | undefined;
    const cleanup = () => {
      clearTimeout(deadline);
      worker?.terminate();
      worker = null;
    };
    try {
      worker = new Worker(new URL('../../workers/roleImportWorker.ts', import.meta.url), { type: 'module' });
      deadline = setTimeout(() => {
        cleanup();
        reject(new Error('Role import worker did not respond.'));
      }, 30_000);
      worker.onmessage = (event: MessageEvent<RoleImportWorkerResponse>) => {
        const message = event.data;
        cleanup();
        if (message?.type === 'parse-role-ok') {
          resolve(message.result);
        } else if (message?.type === 'parse-role-error') {
          reject(new RoleParseError(message.error));
        } else {
          reject(new Error('Worker parse failed.'));
        }
      };
      worker.onerror = event => {
        cleanup();
        reject(new Error(event.message || 'Role import worker crashed.'));
      };
      worker.onmessageerror = () => {
        cleanup();
        reject(new Error('Role import worker returned an unreadable message.'));
      };
      const transferableBytes = bytes.slice().buffer as ArrayBuffer;
      const request: RoleImportWorkerRequest = { type: 'parse-role', bytes: transferableBytes };
      worker.postMessage(request, [transferableBytes]);
    } catch (error) {
      cleanup();
      reject(error);
    }
  });
}

export async function parseRoleFileWithWorkerFallback(file: File): Promise<ImportResult> {
  const buffer = await file.arrayBuffer();
  const bytes = new Uint8Array(buffer);
  try {
    return await parseRoleBytesInWorker(bytes);
  } catch (error) {
    if (error instanceof RoleParseError) throw error;
    // Keep pako and the normalizer out of the successful main-thread path.
    // Only the transferred copy was detached; retry with the original read.
    const { parseRoleBytes } = await import('./roleSerializationImport');
    return parseRoleBytes(bytes);
  }
}
