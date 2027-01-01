declare module 'ws' {
  import type { IncomingMessage } from 'node:http';
  import type { Duplex } from 'node:stream';

  export class WebSocket {
    static readonly OPEN: 1;
    readonly readyState: number;
    send(frame: Uint8Array): void;
    terminate(): void;
    on(event: 'message', callback: (raw: Buffer | ArrayBuffer | Buffer[]) => void): this;
    on(event: 'close', callback: () => void): this;
  }

  export class WebSocketServer {
    constructor(options: { noServer: true });
    handleUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer, callback: (socket: WebSocket) => void): void;
    close(): void;
  }
}
