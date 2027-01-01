export interface OpenIdbOptions {
  name: string;
  version: number;
  timeoutMs: number;
  timeoutErrorMessage: string;
  openErrorMessage: string;
  onUpgrade(db: IDBDatabase): void;
  onOpen?(db: IDBDatabase): void;
}

export function openIdbDatabase(options: OpenIdbOptions): Promise<IDBDatabase> {
  return new Promise<IDBDatabase>((resolve, reject) => {
    let expired = false;
    const timeout = setTimeout(() => {
      expired = true;
      reject(new Error(options.timeoutErrorMessage));
    }, options.timeoutMs);

    try {
      const request = indexedDB.open(options.name, options.version);
      request.onupgradeneeded = () => {
        if (expired) {
          request.transaction?.abort();
          return;
        }
        options.onUpgrade(request.result);
      };
      request.onerror = () => {
        clearTimeout(timeout);
        if (!expired) {
          reject(request.error ?? new Error(options.openErrorMessage));
        }
      };
      request.onsuccess = () => {
        clearTimeout(timeout);
        const db = request.result;
        if (expired) {
          db.close();
          return;
        }
        options.onOpen?.(db);
        resolve(db);
      };
    } catch (error) {
      clearTimeout(timeout);
      if (!expired) reject(error);
    }
  });
}
