import type { ResolvedApiEndpoint } from '../../core/llmClient';

const SENSITIVE_QUERY_PARAM = /^(?:(?:x[-_](?:goog[-_])?)?api[-_]?key|key|authorization|auth|token|access[-_]?token|secret)$/i;

function decodeQueryName(raw: string): string {
  try {
    return decodeURIComponent(raw.replace(/\+/g, ' '));
  } catch {
    return raw;
  }
}

function maskSensitiveUrl(url: string): string {
  const queryStart = url.indexOf('?');
  if (queryStart < 0) return url;
  const hashStart = url.indexOf('#', queryStart);
  const query = hashStart < 0 ? url.slice(queryStart + 1) : url.slice(queryStart + 1, hashStart);
  const masked = query
    .split('&')
    .map((pair) => {
      const eq = pair.indexOf('=');
      if (eq < 0) return pair;
      const name = pair.slice(0, eq);
      return SENSITIVE_QUERY_PARAM.test(decodeQueryName(name)) ? `${name}=***` : pair;
    })
    .join('&');
  return `${url.slice(0, queryStart + 1)}${masked}${hashStart < 0 ? '' : url.slice(hashStart)}`;
}

function isPreviewUrlValid(url: string): boolean {
  if (!url) return false;
  try {
    new URL(url, typeof document !== 'undefined' ? document.baseURI : 'https://placeholder.local');
    return true;
  } catch {
    return false;
  }
}

interface EndpointPreviewProps {
  baseUrl: string;
  resolved: ResolvedApiEndpoint | null;
}

export function EndpointPreview({ baseUrl, resolved }: EndpointPreviewProps) {
  const hasInput = baseUrl.trim().length > 0;
  return (
    <>
      <div class="mg-hint mg-endpoint-hint">
        支持完整端点地址与 /api/v3 等路径；末尾加 # 可锁定原样地址不自动拼接。
      </div>
      {hasInput && resolved && (!resolved.url || !isPreviewUrlValid(resolved.url)) ? (
        <div
          class="mg-hint"
          role="alert"
          style={{ color: 'var(--mg-danger)', marginTop: '4px' }}
        >
          API 地址格式无效（不能仅填写 # 或非法地址）。
        </div>
      ) : resolved && resolved.url ? (
        <div class="mg-endpoint-preview">
          <span class="mg-endpoint-preview-label">实际请求地址：</span>
          <code class="mg-mono mg-endpoint-preview-url">{maskSensitiveUrl(resolved.url)}</code>
          {resolved.exact && <span class="mg-badge mg-badge--entity">原样锁定</span>}
        </div>
      ) : null}
    </>
  );
}
