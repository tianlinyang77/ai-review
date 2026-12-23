// Only allowlisted categories cross the diagnostic/publication boundary.
// Never expose provider bodies, exception messages, endpoints or credentials.
export function reviewErrorCode(error) {
  if (error?.code === 'provider_cooldown') return 'provider_cooldown';
  if (error?.code === 'incomplete_response' && ['output_truncated', 'empty_response', 'response_refused', 'response_protocol'].includes(error.reason)) return error.reason;
  if (['ci_schema_invalid', 'ci_evidence_invalid', 'snapshot_changed', 'snapshot_unavailable'].includes(error?.code)) return error.code;
  if (['TimeoutError', 'APIConnectionTimeoutError'].includes(error?.name) || error?.code === 'ETIMEDOUT') return 'timeout';
  if (error?.status === 401 || error?.status === 403) return 'authentication';
  if (error?.status === 429) return 'rate_limit';
  if (error?.status === 413 || error?.code === 'input_too_large') return 'input_too_large';
  if (error?.status >= 500 && error.status < 600) return 'upstream_error';
  if (error?.status === 408 || error?.name === 'APIConnectionError' ||
      ['ECONNREFUSED', 'ECONNRESET', 'EPIPE', 'EAI_AGAIN', 'ENOTFOUND', 'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT']
        .includes(error?.cause?.code || error?.code)) return 'connection_error';
  if (error?.status >= 400 && error.status < 500) return 'request_rejected';
  if (error?.code === 'incomplete_response' || error instanceof SyntaxError) return 'invalid_response';
  return 'model_error';
}

export function isProviderFailure(error) {
  return ['provider_cooldown', 'authentication', 'rate_limit', 'upstream_error', 'connection_error'].includes(reviewErrorCode(error));
}

export function reviewFailureLabel(code) {
  return ({ output_truncated: '模型输出达到长度上限，最终结果被截断', empty_response: '模型最终回答为空',
    response_refused: '模型拒绝回答或内容被接口拦截', response_protocol: '模型响应不符合约定协议',
    ci_schema_invalid: '模型返回的 JSON 或必填字段不符合 CI 格式', ci_evidence_invalid: '模型引用无法与本批日志逐字核对',
    snapshot_changed: 'PR 或工作流版本已变化，停止当前分析',
    snapshot_unavailable: '无法获取 GitHub 当前版本',
    timeout: '模型请求超时', authentication: '模型鉴权或权限失败', rate_limit: '模型接口限流',
    input_too_large: '输入超过模型接口限制', invalid_response: '模型未返回完整、有效的审查格式',
    upstream_error: '模型网关或上游服务异常', connection_error: '模型连接失败', provider_cooldown: '模型通道暂缓请求',
    request_rejected: '模型接口拒绝请求', model_error: '模型调用失败', verification_unavailable: '候选问题复核失败' })[code] || '审查未完成';
}
