import { registerPlugin, type PluginListenerHandle } from '@capacitor/core';

export interface RecordingSession {
  id: string;
  startedAt: number;
  phase: 'recording' | 'pending';
}

interface MobileRecordingPlugin {
  start(): Promise<{ recording: RecordingSession }>;
  status(): Promise<{ recording: RecordingSession | null }>;
  stop(input: { id: string }): Promise<{ captureId: string }>;
  addListener(event: 'recordingChanged', listener: () => void): Promise<PluginListenerHandle>;
}

export const mobileRecording = registerPlugin<MobileRecordingPlugin>('MobileRecording');
