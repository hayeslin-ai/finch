/**
 * Web 层使用的 SDK 类型再导出（架构约束：Pi SDK 只允许在 src/agent 与 src/app 导入）。
 *
 * WHY：runtime-manager 等 web 模块需要 ExtensionContext / ToolDefinition 类型，
 * 但不得直接引用 `@earendil-works/`。这里集中做类型再导出，web 层只引用本文件。
 */
export type {
  ExtensionContext,
  ExtensionUIContext,
  ToolDefinition,
} from '@earendil-works/pi-coding-agent';
