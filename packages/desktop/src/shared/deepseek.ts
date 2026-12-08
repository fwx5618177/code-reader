export const DEEPSEEK_BASE_URL = 'https://api.deepseek.com/v1';
export const DEEPSEEK_FLASH_MODEL = 'deepseek-flash';

export function isOfficialDeepSeekUrl(baseUrl: string | undefined): boolean {
  const address = baseUrl?.replace(/\/+$/, '');
  return !address || address === 'https://api.deepseek.com' || address === DEEPSEEK_BASE_URL;
}

export function resolveOfficialDeepSeekModel(model: string | undefined): string {
  if (!model || model === 'deepseek-chat' || model === 'deepseek-reasoner') {
    return DEEPSEEK_FLASH_MODEL;
  }
  return model;
}
