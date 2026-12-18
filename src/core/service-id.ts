/**
 * 工作区 / 知识作用域标识。
 *
 * WHY 用 realpath 的哈希而不是目录 basename：
 * 同名仓库（例如两个环境各有一个 order-service）按 basename 共享知识会互相污染；
 * realpath 哈希保证同名不同路径的工作区天然隔离，同路径不同写法（符号链接）得到同一标识。
 *
 * 纯函数、不触碰文件系统：调用方负责先做 realpath（见 src/web/workspace-store.ts）。
 */
import { createHash } from 'node:crypto';

/** 工作区标识长度前缀：sha256(realpath) 的前 16 个十六进制字符。 */
export const WORKSPACE_HASH_LENGTH = 16;

/** 由已 realpath 的绝对路径计算工作区标识（同时用作 Web 的 wsId 与知识 scopeId）。 */
export function workspaceHash(realpath: string): string {
  return createHash('sha256').update(realpath, 'utf8').digest('hex').slice(0, WORKSPACE_HASH_LENGTH);
}

/** 校验标识是否是合法的安全路径段（与 knowledge/store.ts 的约束一致）。 */
export function isValidScopeId(value: string): boolean {
  return /^[A-Za-z0-9_.-]{1,64}$/.test(value) && value !== '.' && value !== '..';
}

/**
 * 工作区逻辑作用域名。
 *
 * 与 wsId 相同取值，预先加前缀避免与旧 basename scope 在视觉上混淆；
 * 旧实现曾直接使用 basename（如 order-service），新 scope 形如 `ws-<hash>`。
 */
export function workspaceScopeId(realpath: string): string {
  return `ws-${workspaceHash(realpath)}`;
}
