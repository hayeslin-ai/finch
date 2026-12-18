/**
 * `@` 文件引用的本地候选枚举（只读、有界）。
 *
 * 仅用于输入框补全：按工作区根列出候选相对路径，不读文件内容、不跟随符号链接，
 * 跳过依赖/构建产物/VCS 目录与敏感/二进制文件（与 src/repository/read.ts 的检索边界一致）。
 * 扫描条目数与返回条数都有上限，超限如实返回 truncated。
 */
import { readdir } from 'node:fs/promises';
import path from 'node:path';

const SKIPPED_DIRECTORIES = new Set([
  '.git',
  '.hg',
  '.svn',
  'node_modules',
  'target',
  'build',
  'dist',
  'out',
  '.gradle',
  '.idea',
  '.mvn',
  'coverage',
  '.cache',
]);

const BINARY_EXTENSIONS = new Set([
  '.jar', '.war', '.ear', '.class', '.zip', '.gz', '.tar', '.7z', '.rar',
  '.png', '.jpg', '.jpeg', '.gif', '.bmp', '.ico', '.webp',
  '.pdf', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx',
  '.so', '.dylib', '.dll', '.exe', '.bin', '.dat',
]);

const SENSITIVE_NAMES = new Set(['.env', '.npmrc', '.netrc', 'id_rsa', 'id_ed25519', 'credentials']);

export const FILE_SUGGEST_LIMIT = 200;
const FILE_SUGGEST_MAX_SCANNED = 20_000;
const FILE_SUGGEST_MAX_DEPTH = 8;

export interface FileSuggestion {
  readonly path: string;
  readonly name: string;
}

export interface FileSuggestResult {
  readonly items: readonly FileSuggestion[];
  readonly truncated: boolean;
}

function isHidden(name: string): boolean {
  return name.startsWith('.');
}

/** 列出工作区候选文件；query 按相对路径做大小写不敏感子串匹配（前缀命中优先）。 */
export async function suggestWorkspaceFiles(
  root: string,
  query: string,
  options: { readonly limit?: number; readonly maxScanned?: number } = {},
): Promise<FileSuggestResult> {
  const limit = options.limit ?? FILE_SUGGEST_LIMIT;
  const maxScanned = options.maxScanned ?? FILE_SUGGEST_MAX_SCANNED;
  const normalizedQuery = query.replace(/\\/g, '/').toLowerCase();
  const matches: FileSuggestion[] = [];
  let scanned = 0;
  let truncated = false;
  const queue: Array<{ readonly dir: string; readonly relative: string; readonly depth: number }> = [
    { dir: root, relative: '', depth: 0 },
  ];

  while (queue.length > 0) {
    const current = queue.shift()!;
    let entries;
    try {
      entries = await readdir(current.dir, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      if (isHidden(entry.name)) continue;
      const relative = current.relative === '' ? entry.name : `${current.relative}/${entry.name}`;
      if (entry.isDirectory()) {
        if (SKIPPED_DIRECTORIES.has(entry.name)) continue;
        if (current.depth + 1 > FILE_SUGGEST_MAX_DEPTH) {
          truncated = true;
          continue;
        }
        queue.push({ dir: path.join(current.dir, entry.name), relative, depth: current.depth + 1 });
        continue;
      }
      if (!entry.isFile()) continue;
      scanned += 1;
      if (scanned > maxScanned) {
        truncated = true;
        break;
      }
      if (SENSITIVE_NAMES.has(entry.name)) continue;
      if (BINARY_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) continue;
      if (normalizedQuery !== '' && !relative.toLowerCase().includes(normalizedQuery)) continue;
      matches.push({ path: relative, name: entry.name });
      if (matches.length >= limit) {
        truncated = true;
        break;
      }
    }
    if (truncated) break;
  }

  // 排序：前缀命中（相对路径或文件名以 query 开头）优先，其次短路径、字典序。
  matches.sort((a, b) => {
    if (normalizedQuery !== '') {
      const aPrefix = a.name.toLowerCase().startsWith(normalizedQuery) || a.path.toLowerCase().startsWith(normalizedQuery);
      const bPrefix = b.name.toLowerCase().startsWith(normalizedQuery) || b.path.toLowerCase().startsWith(normalizedQuery);
      if (aPrefix !== bPrefix) return aPrefix ? -1 : 1;
    }
    return a.path.length - b.path.length || a.path.localeCompare(b.path);
  });

  return { items: matches, truncated };
}
