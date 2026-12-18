/**
 * 工具操作的审计与展示摘要（统一出口）。
 *
 * WHY 单独抽出：CLI 的审计账本、Web 的 transcript 工具条目都需要同一份
 * 「不泄露路径、关键词原文或业务正文」的摘要；两处各写一份必然漂移。
 *
 * 约束：
 * - 参数摘要只保留关键词个数、行号区间、深度这类非敏感规模；
 * - 目标只记 `repo`、附件编号、`local` 或远程目标；
 * - 结果只记编号、规模与是否截断。
 */

/** 单个远程工具调用的目标：本地操作记 repo 或附件编号，远程记目标机。 */
export function auditTargetOf(
  toolName: string,
  args: Record<string, unknown>,
  remoteTarget: string,
): string {
  if (toolName.startsWith('source_')) {
    return 'repo';
  }
  if (toolName.startsWith('remote_')) {
    return remoteTarget === '' ? 'remote' : remoteTarget;
  }
  const attachmentId = args['attachmentId'];
  return typeof attachmentId === 'string' ? attachmentId : 'local';
}

/** 参数摘要：只保留关键词个数、行号区间这类非敏感信息。 */
export function auditParamsOf(toolName: string, args: Record<string, unknown>): string {
  if (toolName === 'source_read' || toolName === 'local_log_read' || toolName === 'remote_log_read') {
    const start = args['startLine'];
    const end = args['endLine'];
    const range = `行 ${String(start)}-${String(end)}`;
    if (toolName === 'source_read') {
      return `${String(args['relativePath'])} ${range}`;
    }
    if (toolName === 'remote_log_read') {
      return `${String(args['fileRef'])} ${range}`;
    }
    return range;
  }
  if (toolName === 'remote_log_list') {
    const depth = args['maxDepth'] ?? 2;
    const subDir = args['subDir'];
    return typeof subDir === 'string' && subDir !== ''
      ? `枚举 ${subDir}，深度 ${String(depth)}`
      : `枚举根目录，深度 ${String(depth)}`;
  }
  if (toolName === 'remote_query_plan') {
    // 目的与关键词原文不进账本，只记规模。
    const planKeywords = Array.isArray(args['keywords']) ? args['keywords'].length : 0;
    const depth = args['maxDepth'] ?? 2;
    const subDir = args['subDir'];
    const scope = typeof subDir === 'string' && subDir !== '' ? subDir : '根目录';
    return `${String(planKeywords)} 个关键词 @${scope}，深度 ${String(depth)}`;
  }

  const terms = args['terms'];
  const count = Array.isArray(terms) ? terms.length : 0;
  if (toolName === 'remote_log_search') {
    const refs = Array.isArray(args['fileRefs']) ? args['fileRefs'].length : 0;
    return `${count} 个关键词 @${refs === 0 ? '全部已枚举文件' : `${String(refs)} 个文件`}`;
  }
  const subPath = args['subPath'];
  return typeof subPath === 'string' ? `${count} 个关键词 @${subPath}` : `${count} 个关键词`;
}

/** 结果摘要：只记编号、规模与是否截断，不记内容。 */
export function auditResultOf(result: unknown, isError: boolean): string {
  if (isError) {
    return '执行失败';
  }
  const details = (result as { details?: Record<string, unknown> } | undefined)?.details;
  if (details === undefined) {
    return '完成';
  }
  if (typeof details['error'] === 'string') {
    return '拒绝';
  }
  const parts: string[] = [];
  if (typeof details['filesScanned'] === 'number') {
    parts.push(`扫描 ${String(details['filesScanned'])} 个文件`);
  }
  const evidenceId = details['evidenceId'];
  if (typeof evidenceId === 'string') {
    parts.push(evidenceId);
  }
  const truncated = details['truncated'];
  if (truncated === true || (typeof truncated === 'string' && truncated !== 'none')) {
    parts.push('已截断');
  }
  return parts.length === 0 ? '完成' : parts.join('，');
}

/** 工具开始事件 → 展示摘要（写入 transcript 时用；不含结果正文）。 */
export function toolSummaryOf(toolName: string, args: unknown, remoteTarget: string): string {
  const record =
    typeof args === 'object' && args !== null && !Array.isArray(args)
      ? (args as Record<string, unknown>)
      : {};
  return `${auditTargetOf(toolName, record, remoteTarget)} · ${auditParamsOf(toolName, record)}`;
}

/** 工具名 → 审计操作类型；未知工具一律记为 DENY，避免漏审。 */
export const AUDIT_OPERATIONS: Readonly<Record<string, import('../core/audit.js').AuditOperation>> = {
  source_search: 'SOURCE_SEARCH',
  source_read: 'SOURCE_READ',
  local_log_search: 'LOCAL_SEARCH',
  local_log_read: 'LOCAL_READ',
  remote_query_plan: 'PLAN',
  remote_log_list: 'LIST',
  remote_log_search: 'SEARCH',
  remote_log_read: 'READ',
};
