export function aiHttpStatus(error: unknown): number | undefined {
  if (typeof error === 'object' && error !== null && 'status' in error && typeof error.status === 'number') {
    return error.status;
  }
  const message = error instanceof Error ? error.message : String(error);
  const match = /^(?:Error: )?([45]\d\d)(?=\s|:|$)/.exec(message);
  return match ? Number(match[1]) : undefined;
}

/** SDK 错误可能包含响应正文或密钥。认证等常见错误直接给出可操作的提示。 */
export function describeAiError(error: unknown): string {
  switch (aiHttpStatus(error)) {
    case 401: return '401 认证失败。请在 AI 服务中检查 API Key 是否有效，并与当前 Base URL 匹配。';
    case 402: return '402 账户余额不足。请检查 AI 服务商的余额。';
    case 403: return '403 访问被拒绝。请检查 API Key 的权限。';
    case 404: return '404 找不到接口或模型。请检查 AI 服务中的 Base URL 和模型名称。';
    case 429: return '429 请求过多。请稍后重试。';
    default: {
      const message = error instanceof Error ? error.message : String(error);
      if (message === 'No embedding provider configured') return '未配置向量模型，无法建立语义索引。';
      if (message === 'Source item has no embedding') return '条目还没有语义索引。';
      if (message.startsWith('No API key configured')) return '401 未配置 API Key。请在 AI 服务中填写密钥。';
      return message.replace(/\bBearer\s+[\w.=-]+/gi, 'Bearer ***')
        .replace(/\bsk-[\w-]+/gi, 'sk-***')
        .slice(0, 400);
    }
  }
}
