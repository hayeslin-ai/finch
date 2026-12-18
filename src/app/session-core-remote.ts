/**
 * 远程登录设置投影：从 LoadedConfig 生成 RemoteBridgeSettings。
 *
 * WHY 单独小模块：composition 与 session-core 共享同一投影规则，
 * 避免两处对 available / issues / limits 的口径分叉。
 */
import type { LoadedConfig } from '../config/load.js';
import type { RemoteBridgeSettings } from '../remote/login-flow.js';

export function formatRemoteSettings(
  config: LoadedConfig,
  remoteValues: Readonly<Record<string, string>>,
): RemoteBridgeSettings {
  const remoteIssues = config.issues
    .filter((issue) => issue.group === 'remote')
    .map((issue) => ({ key: issue.key, reason: issue.reason }));
  return {
    available: config.available.remote,
    issues: remoteIssues,
    values: remoteValues,
    connectTimeoutMs: config.limits.CONNECT_TIMEOUT_MS,
    queryTimeoutMs: config.limits.QUERY_TIMEOUT_MS,
    limits: {
      maxQueries: config.limits.MAX_QUERY_COUNT,
      maxFiles: config.limits.MAX_FILES,
      maxResultLines: config.limits.MAX_RESULT_LINES,
      maxResultBytes: config.limits.MAX_RESULT_BYTES,
    },
    ...(remoteValues['APP_USER'] === undefined ? {} : { appUser: remoteValues['APP_USER'] }),
  };
}
