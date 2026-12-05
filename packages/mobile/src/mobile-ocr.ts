import { Capacitor, registerPlugin } from '@capacitor/core';

export const supportsPageOcr = Capacitor.isNativePlatform();

export const mobileOcr = registerPlugin<{
  recognize(input: { jpeg: string }): Promise<{ text: string }>;
}>('MobileOcr');
