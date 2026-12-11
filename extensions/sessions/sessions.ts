export interface SessionInfoLike {
  id: string;
  name?: string;
  cwd: string;
  modified: Date;
  created?: Date;
  firstMessage: string;
  allMessagesText?: string;
  path: string;
  messageCount?: number;
}

export type PreviewContent =
  | string
  | Array<
      | { type: "text"; text: string }
      | { type: "image"; mimeType?: string }
      | { type: "toolCall"; name: string; arguments?: Record<string, unknown> }
      | { type: "thinking"; thinking?: string; redacted?: boolean }
    >;

export interface PreviewMessageLike {
  role: string;
  content?: PreviewContent;
  toolName?: string;
  isError?: boolean;
  command?: string;
  output?: string;
  summary?: string;
}

export type PreviewBlock =
  | { kind: "notice"; text: string }
  | { kind: "user"; text: string }
  | { kind: "assistant"; text: string }
  | { kind: "thinking"; text: string; redacted?: boolean }
  | { kind: "toolCall"; name: string; args?: string }
  | { kind: "toolResult"; name?: string; text: string; isError?: boolean }
  | { kind: "bash"; command: string; output?: string; isError?: boolean }
  | { kind: "summary"; label: string; text: string }
  | { kind: "custom"; label: string; text: string };

export interface SessionPreview {
  title: string;
  subtitle: string;
  blocks: PreviewBlock[];
  error?: string;
}

export interface SessionPaneLayout {
  mode: "single" | "split";
  listWidth: number;
  previewWidth: number;
}

export function parseLimit(args: string | undefined, defaultLimit = 5): number {
  if (!args) return defaultLimit;
  const parsed = Number.parseInt(args.trim(), 10);
  if (!Number.isFinite(parsed) || parsed < 1) return defaultLimit;
  return parsed;
}

const pad = (value: number): string => value.toString().padStart(2, "0");

export function formatTimestamp(date: Date): string {
  const year = date.getFullYear();
  const month = pad(date.getMonth() + 1);
  const day = pad(date.getDate());
  const hours = pad(date.getHours());
  const minutes = pad(date.getMinutes());
  return `${year}-${month}-${day} ${hours}:${minutes}`;
}

export function formatRelativeTime(date: Date): string {
  const now = new Date();
  const diffMs = now.getTime() - date.getTime();
  const diffSec = Math.floor(diffMs / 1000);
  const diffMin = Math.floor(diffSec / 60);
  const diffHour = Math.floor(diffMin / 60);
  const diffDay = Math.floor(diffHour / 24);

  if (diffSec < 60) return "刚刚";
  if (diffMin < 60) return `${diffMin}分钟前`;
  if (diffHour < 24) return `${diffHour}小时前`;
  if (diffDay === 1) return "昨天";
  return `${diffDay}天前`;
}

export function buildSessionLabel(session: SessionInfoLike): string {
  const trimmedName = session.name?.trim();
  if (trimmedName) return trimmedName;
  const summary = (session.firstMessage ?? "").replace(/\s+/g, " ").trim();
  if (summary) return summary;
  return session.id.length > 8 ? session.id.slice(0, 8) : session.id;
}

/**
 * 将工作区绝对路径格式化为精简的末尾两级目录（兼容 Windows 与 POSIX 路径）
 */
export function formatShortDirectory(cwd: string): string {
  const normalized = (cwd ?? "").trim().replace(/[\\/]+$/, "");
  if (!normalized) return ".";
  const parts = normalized.split(/[\\/]+/).filter(Boolean);
  if (parts.length === 0) return normalized;
  if (parts.length === 1) return parts[0]!;
  return `${parts[parts.length - 2]}/${parts[parts.length - 1]}`;
}

const normalizeSnippet = (text: string, maxLength: number): string => {
  const cleaned = text.replace(/\s+/g, " ").trim();
  const fallback = cleaned.length > 0 ? cleaned : "无消息记录";
  if (maxLength < 1) return "";
  if (fallback.length <= maxLength) return fallback;
  if (maxLength === 1) return "…";
  return `${fallback.slice(0, maxLength - 1)}…`;
};

export function buildSessionDescription(session: SessionInfoLike, snippetMax = 60): string {
  const snippet = normalizeSnippet(session.firstMessage ?? "", snippetMax);
  return `${formatTimestamp(session.modified)} • ${snippet} — ${session.cwd}`;
}

export interface SessionSearchEntry {
  session: SessionInfoLike;
  searchText: string;
  titleText: string;
  dirText: string;
  bodyText: string;
}

export type SessionMatchSource = "title" | "dir" | "content" | "id";

export interface FilteredSessionEntry {
  session: SessionInfoLike;
  matchSource?: SessionMatchSource;
  matchSnippet?: string;
}

export const buildSearchText = (session: SessionInfoLike): string =>
  [
    session.name?.trim() ?? "",
    session.firstMessage ?? "",
    session.cwd ?? "",
    session.id,
    session.allMessagesText ?? "",
  ]
    .join(" ")
    .toLowerCase();

export function buildSessionSearchEntries(sessions: SessionInfoLike[]): SessionSearchEntry[] {
  return sessions.map((session) => ({
    session,
    searchText: buildSearchText(session),
    titleText: [session.name?.trim() ?? "", session.firstMessage ?? ""].join(" ").toLowerCase(),
    dirText: (session.cwd ?? "").toLowerCase(),
    bodyText: (session.allMessagesText ?? session.firstMessage ?? "").replace(/\s+/g, " ").trim(),
  }));
}

/**
 * 从聊天正文中提取首个命中关键词附近的上下文摘录
 */
export function extractMatchSnippet(text: string, query: string, maxLength = 44): string | undefined {
  const clean = text.replace(/\s+/g, " ").trim();
  const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!clean || tokens.length === 0 || maxLength < 4) return undefined;

  const lower = clean.toLowerCase();
  let bestIdx = -1;
  let bestTokenLen = 0;
  for (const token of tokens) {
    const idx = lower.indexOf(token);
    if (idx !== -1 && (bestIdx === -1 || idx < bestIdx)) {
      bestIdx = idx;
      bestTokenLen = token.length;
    }
  }
  if (bestIdx === -1) return undefined;

  const minEnd = Math.min(clean.length, bestIdx + bestTokenLen);
  let start = Math.max(0, bestIdx - Math.max(4, Math.floor((maxLength - 2 - bestTokenLen) * 0.35)));
  if (minEnd - start > maxLength - 2) {
    start = Math.max(0, minEnd - (maxLength - 2));
  }
  let end = Math.min(clean.length, start + maxLength - (start > 0 ? 1 : 0));
  if (end < clean.length) {
    end = Math.max(minEnd, end - 1);
    if (end - start > maxLength - (start > 0 ? 1 : 0) - 1) {
      start = Math.min(bestIdx, Math.max(0, end - (maxLength - 2)));
    }
  }
  return `${start > 0 ? "…" : ""}${clean.slice(start, end)}${end < clean.length ? "…" : ""}`;
}

export function filterSessionEntries(entries: SessionSearchEntry[], filter: string): FilteredSessionEntry[] {
  const normalized = filter.trim().toLowerCase();
  if (!normalized) return entries.map((entry) => ({ session: entry.session }));

  const tokens = normalized.split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return entries.map((entry) => ({ session: entry.session }));

  const results: FilteredSessionEntry[] = [];
  for (const entry of entries) {
    if (!tokens.every((token) => entry.searchText.includes(token))) continue;

    let matchSource: SessionMatchSource = "content";
    let matchSnippet: string | undefined;
    if (tokens.every((token) => entry.titleText.includes(token))) {
      matchSource = "title";
    } else if (tokens.every((token) => entry.dirText.includes(token))) {
      matchSource = "dir";
    } else if (tokens.every((token) => entry.session.id.toLowerCase().includes(token))) {
      matchSource = "id";
    } else {
      matchSource = "content";
      matchSnippet = extractMatchSnippet(entry.bodyText, normalized);
    }

    results.push({
      session: entry.session,
      matchSource,
      matchSnippet,
    });
  }
  return results;
}

export function filterSessionInfos(sessions: SessionInfoLike[], filter: string): SessionInfoLike[] {
  return filterSessionEntries(buildSessionSearchEntries(sessions), filter).map((entry) => entry.session);
}

/**
 * 计算虚拟滚动卡片列表的可见窗口范围 [startIndex, endIndex)
 */
export function computeVisibleCardRange(
  selectedIndex: number,
  total: number,
  visibleCards: number,
): { startIndex: number; endIndex: number } {
  if (total <= 0 || visibleCards <= 0) return { startIndex: 0, endIndex: 0 };
  const clampedCount = Math.min(visibleCards, total);
  const clampedSelected = Math.max(0, Math.min(selectedIndex, total - 1));
  const startIndex = Math.max(
    0,
    Math.min(clampedSelected - Math.floor(clampedCount / 2), total - clampedCount),
  );
  return {
    startIndex,
    endIndex: Math.min(total, startIndex + clampedCount),
  };
}

export function getSessionPaneLayout(width: number): SessionPaneLayout {
  if (width < 80) {
    return { mode: "single", listWidth: width, previewWidth: 0 };
  }

  const dividerWidth = 3;
  const available = Math.max(0, width - dividerWidth);
  let listRatio = 0.38;
  if (width < 110) {
    listRatio = 0.44;
  } else if (width >= 180) {
    listRatio = 0.34;
  }

  const listWidth = Math.max(38, Math.min(64, Math.floor(available * listRatio)));
  return {
    mode: "split",
    listWidth,
    previewWidth: Math.max(0, available - listWidth),
  };
}

const cleanPreviewText = (text: string): string => text.replace(/\s+$/g, "");

function textBlocksFromContent(content: PreviewContent | undefined): PreviewBlock[] {
  if (!content) return [];
  if (typeof content === "string") return content.trim() ? [{ kind: "assistant", text: cleanPreviewText(content) }] : [];

  const blocks: PreviewBlock[] = [];
  for (const part of content) {
    if (part.type === "text" && part.text.trim()) {
      blocks.push({ kind: "assistant", text: cleanPreviewText(part.text) });
    } else if (part.type === "image") {
      blocks.push({ kind: "notice", text: `[图片${part.mimeType ? `: ${part.mimeType}` : ""}]` });
    } else if (part.type === "toolCall") {
      const args = part.arguments && Object.keys(part.arguments).length > 0 ? JSON.stringify(part.arguments) : undefined;
      blocks.push({ kind: "toolCall", name: part.name, args });
    } else if (part.type === "thinking") {
      blocks.push({
        kind: "thinking",
        text: part.redacted ? "[思考过程已脱敏]" : cleanPreviewText(part.thinking ?? "[思考过程]"),
        redacted: part.redacted,
      });
    }
  }
  return blocks;
}

function contentToPlainText(content: PreviewContent | undefined): string {
  if (!content) return "";
  if (typeof content === "string") return content;
  return content
    .map((part) => {
      if (part.type === "text") return part.text;
      if (part.type === "image") return `[图片${part.mimeType ? `: ${part.mimeType}` : ""}]`;
      if (part.type === "toolCall") return `[工具调用: ${part.name}]`;
      if (part.type === "thinking") return part.redacted ? "[思考过程已脱敏]" : (part.thinking ?? "[思考过程]");
      return "";
    })
    .filter(Boolean)
    .join("\n");
}

function messageToBlocks(message: PreviewMessageLike): PreviewBlock[] {
  if (message.role === "user") {
    const text = cleanPreviewText(contentToPlainText(message.content));
    return text ? [{ kind: "user", text }] : [];
  }

  if (message.role === "assistant") {
    return textBlocksFromContent(message.content);
  }

  if (message.role === "toolResult" || message.role === "tool") {
    const text = cleanPreviewText(contentToPlainText(message.content));
    return text ? [{ kind: "toolResult", name: message.toolName, text, isError: message.isError }] : [];
  }

  if (message.role === "bashExecution") {
    const command = message.command ?? "";
    return command || message.output
      ? [{ kind: "bash", command, output: cleanPreviewText(message.output ?? ""), isError: message.isError }]
      : [];
  }

  if (message.role === "compactionSummary" || message.role === "branchSummary") {
    const text = cleanPreviewText(message.summary ?? contentToPlainText(message.content));
    return text ? [{ kind: "summary", label: message.role === "branchSummary" ? "分支摘要" : "对话压缩摘要", text }] : [];
  }

  const text = cleanPreviewText(message.summary ?? contentToPlainText(message.content));
  return text ? [{ kind: "custom", label: message.role || "消息", text }] : [];
}

export function buildSessionPreview(
  session: SessionInfoLike,
  messages: PreviewMessageLike[],
  options: { maxMessages?: number } = {},
): SessionPreview {
  const maxMessages = options.maxMessages ?? 80;
  const blocks: PreviewBlock[] = [];
  const omitted = Math.max(0, messages.length - maxMessages);
  const visibleMessages = omitted > 0 ? messages.slice(-maxMessages) : messages;

  if (omitted > 0) {
    blocks.push({ kind: "notice", text: `… 已省略前 ${omitted} 条历史消息` });
  }

  for (const message of visibleMessages) {
    blocks.push(...messageToBlocks(message));
  }

  const messageCount = session.messageCount ?? messages.length;
  return {
    title: buildSessionLabel(session),
    subtitle: `${formatTimestamp(session.modified)} · 共 ${messageCount} 条消息 · ${session.cwd}`,
    blocks: blocks.length > 0 ? blocks : [{ kind: "notice", text: "暂无可预览的消息内容。" }],
  };
}

export function buildPreviewError(session: SessionInfoLike, error: unknown): SessionPreview {
  const message = error instanceof Error ? error.message : String(error);
  return {
    title: buildSessionLabel(session),
    subtitle: `${formatTimestamp(session.modified)} · 预览暂不可用`,
    blocks: [{ kind: "notice", text: `加载会话预览失败: ${message}` }],
    error: message,
  };
}