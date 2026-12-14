import type { AppEvent } from '../../shared/domain';

export interface EventSink {
  emit(event: AppEvent): void;
}

/** Collects events in memory; used by tests. */
export class RecordingEventSink implements EventSink {
  readonly events: AppEvent[] = [];
  emit(event: AppEvent): void {
    this.events.push(event);
  }
}
