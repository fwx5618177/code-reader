import { registerPlugin } from '@capacitor/core';

export interface MobileAiConfig {
  baseUrl: string;
  model: string;
  transcriptionModel?: string;
  hasApiKey: boolean;
  safariClipperEnabled?: boolean;
}

export interface MobileAiConfigInput {
  baseUrl: string;
  model: string;
  transcriptionModel?: string;
  apiKey?: string;
  safariClipperEnabled?: boolean;
}

interface MobileAiPlugin {
  getConfig(): Promise<{ config: MobileAiConfig | null }>;
  saveConfig(input: MobileAiConfigInput): Promise<{ config: MobileAiConfig | null }>;
  clearConfig(): Promise<void>;
  complete(input: { requestId: string; messages: Array<{ role: 'system' | 'user'; content: string }> }): Promise<{ text: string }>;
  transcribe(input: { requestId: string; attachmentToken: string; baseUrl: string; transcriptionModel: string }): Promise<{ text: string }>;
  cancel(input: { requestId: string }): Promise<void>;
}

export const mobileAi = registerPlugin<MobileAiPlugin>('MobileAi');
