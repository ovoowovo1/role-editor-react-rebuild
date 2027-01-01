export interface CollabTelemetryEvent {
  context: string;
  error: unknown;
  metadata?: Record<string, unknown>;
  timestamp: number;
}

type TelemetrySink = (event: CollabTelemetryEvent) => void;

let activeSink: TelemetrySink | null = null;

export function setCollabTelemetrySink(sink: TelemetrySink | null): void {
  activeSink = sink;
}

export function reportCollabError(context: string, error: unknown, metadata?: Record<string, unknown>): void {
  const event: CollabTelemetryEvent = {
    context,
    error,
    metadata,
    timestamp: Date.now()
  };
  if (activeSink) {
    try {
      activeSink(event);
    } catch {
      // Telemetry sink must never break caller control flow.
    }
    return;
  }
  if (typeof console !== 'undefined' && typeof console.debug === 'function') {
    console.debug(`[collab:${context}]`, error, metadata ?? '');
  }
}
