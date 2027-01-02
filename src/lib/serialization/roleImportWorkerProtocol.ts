import type { ImportResult } from '../../types/role';

export type RoleImportWorkerRequest = { type: 'parse-role'; bytes: ArrayBuffer };
export type RoleImportWorkerSuccess = { type: 'parse-role-ok'; result: ImportResult };
export type RoleImportWorkerFailure = { type: 'parse-role-error'; error: string };
export type RoleImportWorkerResponse = RoleImportWorkerSuccess | RoleImportWorkerFailure;
