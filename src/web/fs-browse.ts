/**
 * 有界目录导航（D2）。
 *
 * GET /api/fs/list?path=：省略 path 默认 home；显式 path 可浏览用户可读目录（含 home 外挂载卷）。
 * 只返回导航所需信息：目录名（显示名）、路径引用、父目录与 truncated；最多 200 项；
 * 不显示符号链接，不读文件内容。此接口不构成源码/附件授权——注册工作区时仍执行最终边界检查。
 */
import { lstat, readdir, realpath, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export const FS_LIST_LIMIT = 200;

export interface FsEntry {
  readonly name: string;
  readonly path: string;
}

export interface FsListResult {
  readonly path: string;
  readonly parent: string | null;
  readonly home: string;
  readonly entries: readonly FsEntry[];
  readonly truncated: boolean;
}

export class FsBrowseError extends Error {
  constructor(
    readonly code: 'invalid_request' | 'not_found',
    message: string,
  ) {
    super(message);
    this.name = 'FsBrowseError';
  }
}

/** 列出目录下的普通子目录（不含符号链接）。 */
export async function listDirectories(inputPath: string | undefined): Promise<FsListResult> {
  const home = os.homedir();
  const requested = inputPath === undefined || inputPath === '' ? home : inputPath;
  if (requested.includes('\u0000')) {
    throw new FsBrowseError('invalid_request', '路径不合法');
  }
  let resolved: string;
  try {
    resolved = await realpath(path.resolve(requested));
    const info = await stat(resolved);
    if (!info.isDirectory()) {
      throw new Error('not directory');
    }
  } catch {
    throw new FsBrowseError('not_found', '目录不存在或不可读');
  }

  let entries: FsEntry[] = [];
  let truncated = false;
  try {
    const dirents = await readdir(resolved, { withFileTypes: true });
    const directories = dirents.filter((entry) => entry.isDirectory() && !entry.isSymbolicLink());
    directories.sort((a, b) => a.name.localeCompare(b.name));
    truncated = directories.length > FS_LIST_LIMIT;
    entries = directories.slice(0, FS_LIST_LIMIT).map((entry) => ({
      name: entry.name,
      path: path.join(resolved, entry.name),
    }));
  } catch {
    throw new FsBrowseError('not_found', '目录不可读');
  }

  // 用 lstat 排除类型竞争（Dirent 不可信时以 lstat 为准）。
  const filtered: FsEntry[] = [];
  for (const entry of entries) {
    try {
      const info = await lstat(entry.path);
      if (info.isDirectory() && !info.isSymbolicLink()) {
        filtered.push(entry);
      }
    } catch {
      // 读取间隙目录被删除：跳过。
    }
  }

  const parentCandidate = path.dirname(resolved);
  const parent = parentCandidate === resolved ? null : parentCandidate;

  return { path: resolved, parent, home, entries: filtered, truncated };
}
