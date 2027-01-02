import type { RoleImportWorkerFailure, RoleImportWorkerRequest, RoleImportWorkerSuccess } from '../lib/serialization/roleImportWorkerProtocol';
import { parseRoleBytes } from '../lib/serialization/roleSerializationImport';

self.onmessage = (event: MessageEvent<RoleImportWorkerRequest>) => {
  const message = event.data;
  if (message?.type !== 'parse-role') return;
  try {
    const result = parseRoleBytes(new Uint8Array(message.bytes));
    const payload: RoleImportWorkerSuccess = { type: 'parse-role-ok', result };
    self.postMessage(payload);
  } catch (error) {
    const payload: RoleImportWorkerFailure = {
      type: 'parse-role-error',
      error: error instanceof Error ? error.message : String(error)
    };
    self.postMessage(payload);
  }
};
