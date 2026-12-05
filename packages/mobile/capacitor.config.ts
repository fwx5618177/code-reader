import type { CapacitorConfig } from '@capacitor/cli';

const config: CapacitorConfig = {
  appId: 'com.codereader.mobile',
  appName: 'Code Reader',
  webDir: 'dist',
  // 调试版桥接日志会打印同步凭据、AI 密钥及知识库文本。
  loggingBehavior: 'none',
  ios: { preferredContentMode: 'mobile' },
};

export default config;
