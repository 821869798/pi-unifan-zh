import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { DynamicBorder, SessionManager, keyHint } from "@earendil-works/pi-coding-agent";
import {
  CancellableLoader,
  Container,
  Key,
  Spacer,
  Text,
  type Component,
  type Keybinding,
  type TuiMouseEvent,
  type TuiMouseEventResult,
  decodePrintableKey,
  matchesKey,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import {
  buildPreviewError,
  buildSessionDescription,
  buildSessionLabel,
  buildSessionPreview,
  buildSessionSearchEntries,
  computeVisibleCardRange,
  filterSessionEntries,
  formatRelativeTime,
  formatShortDirectory,
  getSessionPaneLayout,
  parseLimit,
  type FilteredSessionEntry,
  type PreviewBlock,
  type SessionInfoLike,
  type SessionPreview,
} from "./sessions.js";
import * as child_process from "child_process";

const DEFAULT_VISIBLE = 12;
const SNIPPET_MAX = 60;
const PREVIEW_LOAD_DEBOUNCE_MS = 50;
const CARD_HEIGHT = 4;

const isPrintable = (data: string): boolean => {
  if (data.length === 0) return false;
  return !/[\x00-\x1f\x7f]/.test(data);
};

const extractPrintableInput = (data: string): string | undefined => {
  const decoded = decodePrintableKey(data);
  if (decoded !== undefined) return decoded;
  return isPrintable(data) ? data : undefined;
};

const getCustomSessionDir = (ctx: ExtensionCommandContext): string | undefined => {
  const manager = ctx.sessionManager as { getCustomSessionDir?: () => string | undefined };
  return typeof manager.getCustomSessionDir === "function" ? manager.getCustomSessionDir() : undefined;
};

const sortSessions = (sessions: SessionInfoLike[]): SessionInfoLike[] =>
  [...sessions].sort((a, b) => b.modified.getTime() - a.modified.getTime());

const formatPlainLine = (session: SessionInfoLike): string => {
  const label = buildSessionLabel(session);
  const description = buildSessionDescription(session, SNIPPET_MAX);
  return `${label}\t${description}`;
};

const padAnsiRight = (text: string, width: number): string => {
  const truncated = truncateToWidth(text, width, "");
  return `${truncated}${" ".repeat(Math.max(0, width - visibleWidth(truncated)))}`;
};

const themeText = (
  theme: { fg: (color: any, text: string) => string; bold: (text: string) => string; italic?: (text: string) => string },
  kind: "title" | "subtitle" | "rule" | "user" | "assistant" | "tool" | "error" | "muted" | "text" | "thinking",
  text: string,
): string => {
  if (kind === "title") return theme.fg("accent", theme.bold(text));
  if (kind === "subtitle") return theme.fg("dim", text);
  if (kind === "rule") return theme.fg("border", text);
  if (kind === "user") return theme.fg("accent", theme.bold(text));
  if (kind === "assistant") return theme.fg("warning", theme.bold(text));
  if (kind === "tool") return theme.fg("muted", theme.bold(text));
  if (kind === "error") return theme.fg("error", text);
  if (kind === "muted") return theme.fg("muted", text);
  if (kind === "thinking") return theme.italic ? theme.italic(theme.fg("dim", text)) : theme.fg("dim", text);
  return theme.fg("text", text);
};

interface PreviewRenderOptions {
  toolsExpanded: boolean;
  thinkingVisible: boolean;
}

const splitLines = (text: string): string[] => text.replace(/\r\n/g, "\n").split("\n");

const compactText = (text: string, maxLines: number): { lines: string[]; hidden: number } => {
  const lines = splitLines(text).map((line) => line.replace(/\s+$/g, "")).filter((line) => line.trim().length > 0);
  if (lines.length <= maxLines) return { lines, hidden: 0 };
  return { lines: lines.slice(0, maxLines), hidden: lines.length - maxLines };
};

const parseSearchTokens = (query: string): string[] =>
  query
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);

const styleWithHighlight = (
  text: string,
  tokens: string[],
  baseColor: (segment: string) => string,
  highlightColor: (segment: string) => string,
): string => {
  if (tokens.length === 0 || !text) return baseColor(text);
  const escaped = tokens
    .slice()
    .sort((a, b) => b.length - a.length)
    .map((token) => token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const regex = new RegExp(`(${escaped.join("|")})`, "gi");
  let result = "";
  let lastIndex = 0;
  for (const match of text.matchAll(regex)) {
    const index = match.index ?? 0;
    if (index > lastIndex) {
      result += baseColor(text.slice(lastIndex, index));
    }
    result += highlightColor(match[0]);
    lastIndex = index + match[0].length;
  }
  if (lastIndex < text.length) {
    result += baseColor(text.slice(lastIndex));
  }
  return result;
};

const wrapStyled = (
  prefix: string,
  text: string,
  width: number,
  color: (line: string) => string,
  searchTokens: string[] = [],
  highlight?: (segment: string) => string,
): string[] => {
  const contentWidth = Math.max(1, width - visibleWidth(prefix));
  const styledText = highlight && searchTokens.length > 0
    ? styleWithHighlight(text, searchTokens, color, highlight)
    : color(text);
  const wrapped = wrapTextWithAnsi(styledText, contentWidth);
  return wrapped.map((line) => `${prefix}${line}`);
};

const renderTextBlock = (
  label: string,
  text: string,
  width: number,
  theme: { fg: (color: any, text: string) => string; bold: (text: string) => string },
  labelKind: "user" | "assistant" | "tool" | "muted" | "error" | "thinking",
  searchTokens: string[] = [],
): string[] => {
  const lines = [themeText(theme, labelKind, label)];
  const highlight = (segment: string) => theme.fg("warning", theme.bold(segment));
  for (const rawLine of splitLines(text)) {
    if (!rawLine.trim()) {
      lines.push("");
      continue;
    }
    lines.push(
      ...wrapStyled(
        "  ",
        rawLine.trimEnd(),
        width,
        (line) => theme.fg("text", line),
        searchTokens,
        highlight,
      ),
    );
  }
  return lines;
};

const blockMatchesTokens = (block: PreviewBlock, tokens: string[]): boolean => {
  if (tokens.length === 0) return false;
  let content = "";
  if (block.kind === "notice" || block.kind === "user" || block.kind === "assistant" || block.kind === "thinking") {
    content = block.text;
  } else if (block.kind === "toolCall") {
    content = `${block.name} ${block.args ?? ""}`;
  } else if (block.kind === "toolResult") {
    content = `${block.name ?? ""} ${block.text}`;
  } else if (block.kind === "bash") {
    content = `${block.command} ${block.output ?? ""}`;
  } else {
    content = `${block.label} ${block.text}`;
  }
  const lower = content.toLowerCase();
  return tokens.some((token) => lower.includes(token));
};

const isToolBlock = (block: PreviewBlock): boolean =>
  block.kind === "toolCall" || block.kind === "toolResult" || block.kind === "bash";

const summarizeToolRun = (blocks: PreviewBlock[]): string => {
  const names = new Set<string>();
  let outputLines = 0;
  let hasError = false;

  for (const block of blocks) {
    if (block.kind === "toolCall") names.add(block.name);
    if (block.kind === "toolResult") {
      if (block.name) names.add(block.name);
      outputLines += compactText(block.text, Number.MAX_SAFE_INTEGER).lines.length;
      hasError ||= !!block.isError;
    }
    if (block.kind === "bash") {
      names.add("bash");
      outputLines += compactText(block.output ?? "", Number.MAX_SAFE_INTEGER).lines.length;
      hasError ||= !!block.isError;
    }
  }

  const nameList = Array.from(names).slice(0, 4).join(", ");
  const moreNames = names.size > 4 ? ` +${names.size - 4}` : "";
  const output = outputLines > 0 ? ` · ${outputLines} 行输出` : "";
  return `${hasError ? "✖" : "▸"} 工具执行 · ${blocks.length} 个事件${nameList ? ` · ${nameList}${moreNames}` : ""}${output} (按 t 展开)`;
};

const renderPreviewBlock = (
  block: PreviewBlock,
  width: number,
  theme: { fg: (color: any, text: string) => string; bold: (text: string) => string; italic?: (text: string) => string },
  options: PreviewRenderOptions,
  searchTokens: string[] = [],
): string[] => {
  const highlight = (segment: string) => theme.fg("warning", theme.bold(segment));

  if (block.kind === "notice") {
    return wrapTextWithAnsi(themeText(theme, "muted", block.text), width);
  }

  if (block.kind === "user") {
    return renderTextBlock("◆ 用户", block.text, width, theme, "user", searchTokens);
  }

  if (block.kind === "assistant") {
    return renderTextBlock("● 助手", block.text, width, theme, "assistant", searchTokens);
  }

  if (block.kind === "thinking") {
    if (!options.thinkingVisible) return [themeText(theme, "thinking", "◌ 思考过程已隐藏 (按 h 显示)")];
    return renderTextBlock("◌ 思考过程", block.text, width, theme, "thinking", searchTokens);
  }

  if (block.kind === "toolCall") {
    const header = `▸ 工具调用 · ${block.name}`;
    if (!options.toolsExpanded || !block.args) return [themeText(theme, "tool", header)];
    return [
      themeText(theme, "tool", header),
      ...wrapStyled("  ", block.args, width, (line) => theme.fg("muted", line), searchTokens, highlight),
    ];
  }

  if (block.kind === "toolResult") {
    const label = `${block.isError ? "✖" : "▸"} 工具返回${block.name ? ` · ${block.name}` : ""}`;
    const compact = compactText(block.text, options.toolsExpanded ? 200 : 4);
    const lines = [themeText(theme, block.isError ? "error" : "tool", label)];
    for (const line of compact.lines) {
      lines.push(
        ...wrapStyled(
          "  ",
          line,
          width,
          (value) => theme.fg(block.isError ? "error" : "muted", value),
          searchTokens,
          highlight,
        ),
      );
    }
    if (compact.hidden > 0) lines.push(theme.fg("dim", `  … 已折叠 ${compact.hidden} 行输出 (按 t 键展开全部)`));
    return lines;
  }

  if (block.kind === "bash") {
    const label = `${block.isError ? "✖" : "▸"} Bash 命令`;
    const lines = [themeText(theme, block.isError ? "error" : "tool", label)];
    if (block.command) {
      lines.push(...wrapStyled("  ", `$ ${block.command}`, width, (line) => theme.fg("accent", line), searchTokens, highlight));
    }
    const compact = compactText(block.output ?? "", options.toolsExpanded ? 200 : 4);
    for (const line of compact.lines) {
      lines.push(
        ...wrapStyled(
          "  ",
          line,
          width,
          (value) => theme.fg(block.isError ? "error" : "muted", value),
          searchTokens,
          highlight,
        ),
      );
    }
    if (compact.hidden > 0) lines.push(theme.fg("dim", `  … 已折叠 ${compact.hidden} 行输出 (按 t 键展开全部)`));
    return lines;
  }

  if (block.kind === "summary") {
    return renderTextBlock(`◇ ${block.label}`, block.text, width, theme, "muted", searchTokens);
  }

  return renderTextBlock(`◇ ${block.label}`, block.text, width, theme, "muted", searchTokens);
};

interface SessionStats {
  add: number;
  mod: number;
  del: number;
}

const statsCache = new Map<string, SessionStats>();
const statsLoading = new Set<string>();

const execCmd = (cmd: string, cwd: string): Promise<string> => {
  return new Promise((resolve) => {
    child_process.exec(cmd, { cwd, encoding: "utf8" }, (err, stdout) => {
      resolve(err ? "" : stdout);
    });
  });
};

const loadSessionStats = (session: SessionInfoLike, isLatestForCwd: boolean, tui: any) => {
  const key = session.path;
  if (statsCache.has(key) || statsLoading.has(key)) return;

  statsLoading.add(key);

  const after = session.created ? session.created.toISOString() : new Date(session.modified.getTime() - 24 * 3600 * 1000).toISOString();
  const before = session.modified.toISOString();
  const logCmd = `git log --after="${after}" --before="${before}" --numstat --pretty=format:`;
  const diffCmd = isLatestForCwd ? `git diff --numstat` : ``;

  Promise.all([
    execCmd(logCmd, session.cwd),
    diffCmd ? execCmd(diffCmd, session.cwd) : Promise.resolve("")
  ]).then(([logOut, diffOut]) => {
    let added = 0;
    let deleted = 0;
    const parseOut = (out: string) => {
      const lines = out.split("\n");
      for (const line of lines) {
        const parts = line.trim().split(/\s+/);
        if (parts.length >= 2) {
          const a = parseInt(parts[0], 10);
          const d = parseInt(parts[1], 10);
          if (!isNaN(a)) added += a;
          if (!isNaN(d)) deleted += d;
        }
      }
    };
    parseOut(logOut);
    parseOut(diffOut);

    const mod = Math.min(added, deleted);
    const add = added - mod;
    const del = deleted - mod;

    statsCache.set(key, { add, mod, del });
    statsLoading.delete(key);
    tui.requestRender();
  });
};

const renderSessionCard = (
  entry: FilteredSessionEntry,
  isSelected: boolean,
  focusList: boolean,
  width: number,
  theme: { fg: (color: any, text: string) => string; bold: (text: string) => string },
  statsCacheMap: Map<string, SessionStats>,
  searchTokens: string[],
): [string, string, string, string] => {
  const { session } = entry;
  const borderColor = (text: string) =>
    isSelected ? theme.fg(focusList ? "accent" : "muted", text) : theme.fg("dim", text);
  const innerWidth = Math.max(8, width - 4);
  const hLine = "─".repeat(Math.max(0, width - 2));
  const topLine = truncateToWidth(borderColor(`╭${hLine}╮`), width, "", true);
  const bottomLine = truncateToWidth(borderColor(`╰${hLine}╯`), width, "", true);

  const prefix = isSelected ? "▸ " : "  ";
  const prefixWidth = visibleWidth(prefix);
  const timeStr = formatRelativeTime(session.modified);
  const timeWidth = visibleWidth(timeStr);
  const title = buildSessionLabel(session);
  const titleMaxWidth = Math.max(4, innerWidth - prefixWidth - timeWidth - 2);
  const truncatedTitle = truncateToWidth(title, titleMaxWidth, "…");
  const titleVisibleWidth = visibleWidth(truncatedTitle);
  const padLen = Math.max(1, innerWidth - prefixWidth - titleVisibleWidth - timeWidth);

  const highlightTitle = (segment: string) => theme.fg("warning", theme.bold(segment));
  const baseTitleColor = (segment: string) =>
    isSelected
      ? theme.fg(focusList ? "accent" : "muted", theme.bold(segment))
      : theme.fg("text", segment);
  const styledPrefix = isSelected ? theme.fg(focusList ? "accent" : "muted", prefix) : prefix;
  const styledTitle = styleWithHighlight(truncatedTitle, searchTokens, baseTitleColor, highlightTitle);
  const row1Inner = padAnsiRight(
    `${styledPrefix}${styledTitle}${" ".repeat(padLen)}${theme.fg("dim", timeStr)}`,
    innerWidth,
  );
  const line1 = truncateToWidth(
    `${borderColor("│")} ${row1Inner} ${borderColor("│")}`,
    width,
    "",
    true,
  );

  const shortId = session.id.length > 8 ? session.id.slice(0, 8) : session.id;
  const shortDir = formatShortDirectory(session.cwd);
  let row2Content = "";

  if (entry.matchSource === "content" && entry.matchSnippet) {
    const snippetStyled = styleWithHighlight(
      entry.matchSnippet,
      searchTokens,
      (segment) => theme.fg("text", segment),
      (segment) => theme.fg("warning", theme.bold(segment)),
    );
    row2Content = `${theme.fg("warning", "命中: ")}${snippetStyled}${theme.fg("dim", ` · ${shortDir} · #${shortId}`)}`;
  } else {
    const parts: string[] = [theme.fg("muted", shortDir)];
    if (typeof session.messageCount === "number" && session.messageCount > 0) {
      parts.push(theme.fg("dim", `${session.messageCount}条`));
    }
    const stats = statsCacheMap.get(session.path);
    if (stats && (stats.add > 0 || stats.mod > 0 || stats.del > 0)) {
      const statParts: string[] = [];
      if (stats.add > 0) statParts.push(theme.fg("success", `+${stats.add}`));
      if (stats.mod > 0) statParts.push(theme.fg("warning", `~${stats.mod}`));
      if (stats.del > 0) statParts.push(theme.fg("error", `-${stats.del}`));
      parts.push(statParts.join(" "));
    }
    parts.push(theme.fg("dim", `#${shortId}`));
    row2Content = parts.join(theme.fg("dim", " · "));
  }

  const row2Inner = padAnsiRight(truncateToWidth(row2Content, innerWidth, "…", true), innerWidth);
  const line2 = truncateToWidth(
    `${borderColor("│")} ${row2Inner} ${borderColor("│")}`,
    width,
    "",
    true,
  );
  return [topLine, line1, line2, bottomLine];
};

const renderPreview = (
  preview: SessionPreview | undefined,
  width: number,
  height: number,
  scrollOffset: number,
  theme: { fg: (color: any, text: string) => string; bold: (text: string) => string; italic?: (text: string) => string },
  options: PreviewRenderOptions,
  focus: "list" | "preview",
  searchTokens: string[] = [],
  autoScrollToMatch = false,
  isDraggingScrollbar = false,
): { lines: string[]; totalLines: number; maxScroll: number; effectiveOffset: number; thumbStart: number; thumbSize: number } => {
  const raw: string[] = [];
  let firstMatchLine = -1;

  if (!preview) {
    raw.push(" ".repeat(Math.max(0, Math.floor((width - 8) / 2))) + themeText(theme, "title", "会话预览"));
    raw.push(" ".repeat(Math.max(0, Math.floor((width - 20) / 2))) + themeText(theme, "subtitle", "正在加载所选会话…"));
  } else {
    const titleStr = "会话内容实时预览";
    const titleColor = focus === "preview" ? themeText(theme, "title", titleStr) : themeText(theme, "subtitle", titleStr);
    const titlePadding = " ".repeat(Math.max(0, Math.floor((width - visibleWidth(titleStr)) / 2)));
    raw.push(`${titlePadding}${titleColor}`);

    const subStr = truncateToWidth(preview.subtitle, Math.max(4, width - 2), "…");
    const subPadding = " ".repeat(Math.max(0, Math.floor((width - visibleWidth(subStr)) / 2)));
    raw.push(`${subPadding}${themeText(theme, "subtitle", subStr)}`);

    raw.push(themeText(theme, "rule", "─".repeat(Math.max(0, width))));

    for (let i = 0; i < preview.blocks.length; i++) {
      const block = preview.blocks[i]!;
      if (!options.toolsExpanded && isToolBlock(block)) {
        const run: PreviewBlock[] = [];
        while (i < preview.blocks.length && isToolBlock(preview.blocks[i]!)) {
          run.push(preview.blocks[i]!);
          i++;
        }
        i--;
        if (raw.length > 3) raw.push("");
        if (firstMatchLine === -1 && run.some((item) => blockMatchesTokens(item, searchTokens))) {
          firstMatchLine = raw.length;
        }
        raw.push(...wrapTextWithAnsi(themeText(theme, "tool", summarizeToolRun(run)), width));
        continue;
      }

      if (raw.length > 3) raw.push("");
      const blockLines = renderPreviewBlock(block, width, theme, options, searchTokens);
      if (firstMatchLine === -1 && searchTokens.length > 0) {
        const relIdx = blockLines.findIndex((line) => {
          const plain = line.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "").toLowerCase();
          return searchTokens.some((token) => plain.includes(token));
        });
        if (relIdx !== -1) {
          firstMatchLine = raw.length + relIdx;
        }
      }
      raw.push(...blockLines);
    }
  }

  const maxScroll = Math.max(0, raw.length - height);
  const targetOffset =
    autoScrollToMatch && firstMatchLine >= 0
      ? Math.max(0, Math.min(maxScroll, firstMatchLine - 2))
      : scrollOffset;
  const boundedOffset = Math.max(0, Math.min(targetOffset, maxScroll));

  const visible: string[] = [];
  const rawThumbSize = Math.max(1, Math.min(height, Math.round((height / Math.max(1, raw.length)) * height)));
  const thumbSize = maxScroll > 0 && height > 1 ? Math.min(height - 1, rawThumbSize) : rawThumbSize;
  const thumbStart = maxScroll > 0
    ? Math.max(0, Math.min(height - thumbSize, Math.round((boundedOffset / maxScroll) * (height - thumbSize))))
    : 0;

  for (let i = 0; i < height; i++) {
    const lineIndex = boundedOffset + i;
    const line = lineIndex < raw.length ? raw[lineIndex]! : "";

    let scrollChar = "";
    if (maxScroll > 0 && i >= thumbStart && i < thumbStart + thumbSize) {
      scrollChar = theme.fg(isDraggingScrollbar ? "accent" : "text", "█");
    } else {
      scrollChar = theme.fg("border", "│");
    }

    visible.push(padAnsiRight(line, Math.max(0, width - 1)) + scrollChar);
  }

  return { lines: visible, totalLines: raw.length, maxScroll, effectiveOffset: boundedOffset, thumbStart, thumbSize };
};

const loadSessionPreview = async (session: SessionInfoLike): Promise<SessionPreview> => {
  try {
    const manager = SessionManager.open(session.path);
    const context = manager.buildSessionContext();
    return buildSessionPreview(session, context.messages as any[]);
  } catch (error) {
    return buildPreviewError(session, error);
  }
};

async function listSessions(ctx: ExtensionCommandContext): Promise<SessionInfoLike[] | null> {
  const sessionDir = ctx.sessionManager.getSessionDir();
  if (!ctx.hasUI) {
    const sessions = await SessionManager.list(ctx.cwd, sessionDir);
    return sortSessions(sessions);
  }

  let loadError: string | undefined;
  const sessions = await ctx.ui.custom<SessionInfoLike[] | null>((tui, theme, _kb, done) => {
    const container = new Container();
    const borderColor = (text: string) => theme.fg("border", text);

    const loader = new CancellableLoader(
      tui,
      (text) => theme.fg("accent", text),
      (text) => theme.fg("muted", text),
      "正在加载会话列表...",
    );

    let settled = false;
    const finish = (result: SessionInfoLike[] | null) => {
      if (settled) return;
      settled = true;
      done(result);
    };

    loader.onAbort = () => finish(null);

    container.addChild(new DynamicBorder(borderColor));
    container.addChild(loader);
    container.addChild(new Spacer(1));
    container.addChild(new Text(keyHint("tui.select.cancel", "取消"), 1, 0));
    container.addChild(new Spacer(1));
    container.addChild(new DynamicBorder(borderColor));

    const load = async () => {
      try {
        const results = await SessionManager.list(ctx.cwd, sessionDir, (loaded, total) => {
          if (total > 0) {
            loader.setMessage(`正在加载历史会话 (${loaded}/${total})...`);
          }
        });
        finish(sortSessions(results));
      } catch (error) {
        loadError = error instanceof Error ? error.message : "未知错误";
        finish(null);
      }
    };

    void load();

    return {
      render: (width) => container.render(width),
      invalidate: () => container.invalidate(),
      handleInput: (data) => {
        loader.handleInput(data);
        tui.requestRender();
      },
    };
  });

  if (loadError) {
    ctx.ui.notify(`加载会话列表失败: ${loadError}`, "error");
  }

  return sessions;
}

export interface SessionPickerOptions {
  tui: {
    terminal?: { columns?: number; rows?: number };
    requestRender: () => void;
  };
  theme: {
    fg: (color: any, text: string) => string;
    bold: (text: string) => string;
    italic?: (text: string) => string;
  };
  kb: {
    matches: (data: string, keybinding: Keybinding) => boolean;
  };
  done: (selection: SessionInfoLike | null) => void;
  sessions: SessionInfoLike[];
  maxVisible: number;
  loadPreview?: (session: SessionInfoLike) => Promise<SessionPreview>;
  loadWorkspaceSessions?: (allWorkspaces: boolean) => Promise<SessionInfoLike[]>;
  loadStats?: (session: SessionInfoLike, isLatestForCwd: boolean) => void;
  notifyError?: (msg: string) => void;
}

interface PickerLayoutSnapshot {
  mode: "single" | "split";
  width: number;
  listWidth: number;
  dividerWidth: number;
  filterRowY: number;
  listStartY: number;
  visibleCards: number;
  listStartIndex: number;
  listEndIndex: number;
  previewMaxScroll: number;
  previewStartY: number;
  previewHeight: number;
  previewThumbStart: number;
  previewThumbSize: number;
}

export function createSessionPickerComponent(options: SessionPickerOptions): Component {
  const { tui, theme, kb, maxVisible } = options;
  const fetchPreview = options.loadPreview ?? loadSessionPreview;
  let sorted = sortSessions(options.sessions);
  let entries = buildSessionSearchEntries(sorted);
  const sessionByPath = new Map(sorted.map((session) => [session.path, session]));

  let filter = "";
  let searchMode = false;
  let filteredEntries: FilteredSessionEntry[] = entries.map((entry) => ({ session: entry.session }));
  let selectedPath = sorted[0]?.path ?? "";
  let previewScrollOffset = 0;
  let previewUserScrolled = false;
  let previewAutoScrolledKey = "";
  let toolsExpanded = false;
  let thinkingVisible = false;
  const previewCache = new Map<string, SessionPreview>();
  let activePreview: SessionPreview | undefined;
  let previewTimer: ReturnType<typeof setTimeout> | undefined;
  let previewSeq = 0;

  let focus: "list" | "preview" = "list";
  let showAllWorkspaces = false;
  let isLoading = false;
  let lastLayout: PickerLayoutSnapshot | undefined;
  let scrollbarDrag: { grabOffset: number } | undefined;

  const done = (selection: SessionInfoLike | null) => {
    scrollbarDrag = undefined;
    if (previewTimer) {
      clearTimeout(previewTimer);
      previewTimer = undefined;
    }
    options.done(selection);
  };

  const scrollPreviewToThumbTop = (desiredThumbTop: number): boolean => {
    if (!lastLayout || lastLayout.previewMaxScroll <= 0) return false;
    const travel = Math.max(1, lastLayout.previewHeight - lastLayout.previewThumbSize);
    const clampedTop = Math.max(0, Math.min(travel, desiredThumbTop));
    const nextOffset = Math.max(
      0,
      Math.min(
        lastLayout.previewMaxScroll,
        Math.round((clampedTop / travel) * lastLayout.previewMaxScroll),
      ),
    );
    const changed = nextOffset !== previewScrollOffset;
    previewScrollOffset = nextOffset;
    previewUserScrolled = true;
    return changed;
  };

  const previewKey = (session: SessionInfoLike): string => `${session.path}:${session.modified.getTime()}`;

  const getLatestSessionMap = (list: SessionInfoLike[]) => {
    const latestMap = new Map<string, string>();
    for (const s of list) {
      if (!latestMap.has(s.cwd)) {
        latestMap.set(s.cwd, s.path);
      }
    }
    return latestMap;
  };

  const triggerStatsLoad = (list: SessionInfoLike[]) => {
    if (!options.loadStats) return;
    const latestMap = getLatestSessionMap(list);
    for (const s of list) {
      const isLatest = latestMap.get(s.cwd) === s.path;
      options.loadStats(s, isLatest);
    }
  };

  triggerStatsLoad(sorted);

  const loadWorkspaceSessions = async (allWorkspaces: boolean) => {
    if (!options.loadWorkspaceSessions) return;
    isLoading = true;
    tui.requestRender();
    try {
      const results = await options.loadWorkspaceSessions(allWorkspaces);
      sorted = sortSessions(results);
      sessionByPath.clear();
      for (const s of sorted) {
        sessionByPath.set(s.path, s);
      }
      entries = buildSessionSearchEntries(sorted);
      triggerStatsLoad(sorted);

      filteredEntries = filterSessionEntries(entries, filter);
      const matchedIndex = filteredEntries.findIndex((entry) => entry.session.path === selectedPath);
      if (matchedIndex < 0) {
        selectedPath = filteredEntries[0]?.session.path ?? "";
      }
      rebuild();
      schedulePreviewLoad();
    } catch (error) {
      options.notifyError?.(`加载会话失败: ${error instanceof Error ? error.message : error}`);
    } finally {
      isLoading = false;
      tui.requestRender();
    }
  };

  const schedulePreviewLoad = () => {
    previewScrollOffset = 0;
    previewUserScrolled = false;
    previewAutoScrolledKey = "";
    const session = sessionByPath.get(selectedPath);
    if (!session) {
      activePreview = undefined;
      return;
    }

    const key = previewKey(session);
    const cached = previewCache.get(key);
    if (cached) {
      activePreview = cached;
      return;
    }

    activePreview = {
      title: buildSessionLabel(session),
      subtitle: `${session.modified.toLocaleString()} · 正在加载预览`,
      blocks: [{ kind: "notice", text: "正在加载所选会话内容…" }],
    };

    if (previewTimer) clearTimeout(previewTimer);
    const seq = ++previewSeq;
    previewTimer = setTimeout(() => {
      void fetchPreview(session).then((preview) => {
        if (seq !== previewSeq || selectedPath !== session.path) return;
        previewCache.set(key, preview);
        activePreview = preview;
        tui.requestRender();
      });
    }, PREVIEW_LOAD_DEBOUNCE_MS);
  };

  const setSelectedPath = (path: string | undefined) => {
    if (!path || path === selectedPath) return;
    selectedPath = path;
    schedulePreviewLoad();
  };

  const getSelectedIndex = (): number => {
    if (filteredEntries.length === 0) return -1;
    const idx = filteredEntries.findIndex((entry) => entry.session.path === selectedPath);
    return idx >= 0 ? idx : 0;
  };

  const moveSelection = (delta: number) => {
    if (filteredEntries.length === 0) return;
    const currentIndex = Math.max(0, getSelectedIndex());
    const nextIndex = Math.max(0, Math.min(filteredEntries.length - 1, currentIndex + delta));
    setSelectedPath(filteredEntries[nextIndex]?.session.path);
  };

  const rebuild = () => {
    filteredEntries = filterSessionEntries(entries, filter);
    previewUserScrolled = false;
    previewAutoScrolledKey = "";
    const matchedIndex = filteredEntries.findIndex((entry) => entry.session.path === selectedPath);
    if (matchedIndex < 0) {
      selectedPath = filteredEntries[0]?.session.path ?? "";
      schedulePreviewLoad();
    }
  };

  const buildFilterLine = (maxLineWidth: number): string => {
    let rawLine: string;
    if (searchMode) {
      rawLine = `${theme.fg("accent", theme.bold("搜索: "))}${theme.fg("accent", "/")}${theme.fg("text", filter)}${theme.fg("accent", "█")}${theme.fg("dim", "  (Enter 确认 · Esc 清空)")}`;
    } else if (filter.length > 0) {
      rawLine = `${theme.fg("accent", "筛选: ")}${theme.fg("text", filter)}${theme.fg("dim", "  (/ 编辑 · Esc 清除)")}`;
    } else {
      rawLine = `${theme.fg("muted", "搜索: ")}${theme.fg("dim", "按 / 搜索会话与聊天内容")}`;
    }
    return truncateToWidth(rawLine, Math.max(1, maxLineWidth), "…", true);
  };

  const renderSinglePane = (width: number): readonly string[] => {
    const termRows = Math.max(12, tui.terminal?.rows ?? 24);
    const scopeLabel = showAllWorkspaces ? " [全部工作区]" : " [当前项目]";
    const headerTitle = `${theme.fg("accent", theme.bold(" 历史会话列表"))}${theme.fg("dim", scopeLabel)}`;
    const filterLine = buildFilterLine(width);
    const innerDivider = theme.fg("border", "─".repeat(Math.max(0, width)));
    const topBorder = theme.fg("accent", "┌" + "─".repeat(Math.max(0, width - 2)) + "┐");
    const bottomBorder = theme.fg("accent", "└" + "─".repeat(Math.max(0, width - 2)) + "┘");
    const helpLine = truncateToWidth(
      theme.fg("dim", " / 搜索 · 滚轮/↑↓ 浏览 · Enter 恢复 · Ctrl+T 工作区 · Esc 退出"),
      width,
      "…",
      true,
    );

    const overheadRows = 6; // topBorder + headerTitle + filterLine + innerDivider + helpLine + bottomBorder
    const bodyHeight = Math.max(3, termRows - overheadRows);
    const statusRows = filteredEntries.length > 0 ? 1 : 0;
    const visibleCards = Math.max(1, Math.min(maxVisible, Math.floor((bodyHeight - statusRows) / CARD_HEIGHT)));
    const searchTokens = parseSearchTokens(filter);

    const bodyLines: string[] = [];
    let startIndex = 0;
    let endIndex = 0;

    if (isLoading) {
      bodyLines.push(theme.fg("muted", "  正在加载会话列表..."));
    } else if (filteredEntries.length === 0) {
      bodyLines.push(theme.fg("warning", "  未找到匹配的历史会话（按 Esc 清空筛选）"));
    } else {
      const selectedIndex = getSelectedIndex();
      const range = computeVisibleCardRange(selectedIndex, filteredEntries.length, visibleCards);
      startIndex = range.startIndex;
      endIndex = range.endIndex;
      for (let i = startIndex; i < endIndex; i++) {
        const entry = filteredEntries[i]!;
        bodyLines.push(
          ...renderSessionCard(
            entry,
            i === selectedIndex,
            focus === "list",
            width,
            theme,
            statsCache,
            searchTokens,
          ),
        );
      }
      while (bodyLines.length < bodyHeight - 1) bodyLines.push("");
      const statusText = `  第 ${selectedIndex + 1}/${filteredEntries.length} 条 · 滚轮/↑↓ 浏览 · 双击或 Enter 恢复`;
      bodyLines.push(truncateToWidth(theme.fg("dim", statusText), width, "…", true));
    }

    while (bodyLines.length < bodyHeight) bodyLines.push("");

    lastLayout = {
      mode: "single",
      width,
      listWidth: width,
      dividerWidth: 0,
      filterRowY: 2,
      listStartY: 4,
      visibleCards,
      listStartIndex: startIndex,
      listEndIndex: endIndex,
      previewMaxScroll: 0,
      previewStartY: 0,
      previewHeight: 0,
      previewThumbStart: 0,
      previewThumbSize: 0,
    };

    const lines = [
      topBorder,
      truncateToWidth(headerTitle, width, "…", true),
      filterLine,
      innerDivider,
      ...bodyLines.slice(0, bodyHeight),
      helpLine,
      bottomBorder,
    ];
    return lines.map((line) => truncateToWidth(line, width, "", true));
  };

  const buildTopBorder = (listWidth: number, previewWidth: number): string => {
    const leftTitle = " 切换历史会话 ";
    const leftTitleWidth = visibleWidth(leftTitle);
    const leftPrefix = listWidth >= leftTitleWidth + 2 ? `┌─${leftTitle}` : "┌─";
    const leftFill = "─".repeat(Math.max(0, listWidth - visibleWidth(leftPrefix)));
    const left = truncateToWidth(`${leftPrefix}${leftFill}`, listWidth, "", true);

    const scopeTitle = showAllWorkspaces ? " 全部工作区 " : " 当前项目 ";
    const scopeWidth = visibleWidth(scopeTitle);
    let right: string;
    if (previewWidth >= scopeWidth + 2) {
      right = `${"─".repeat(previewWidth - scopeWidth - 1)}${scopeTitle}┐`;
    } else {
      right = `${"─".repeat(Math.max(0, previewWidth - 1))}┐`;
    }
    return `${theme.fg("border", left)}${theme.fg("border", "─┬─")}${theme.fg("border", right)}`;
  };

  const buildBottomBorder = (listWidth: number, previewWidth: number, bottomHint: string): string => {
    const left = `└${"─".repeat(Math.max(0, listWidth - 1))}`;
    const maxHintCols = Math.max(0, previewWidth - 2);
    const trimmedHint = maxHintCols > 0 ? truncateToWidth(bottomHint, maxHintCols, "…", true) : "";
    const hintCols = visibleWidth(trimmedHint);
    const rightFill = "─".repeat(Math.max(0, previewWidth - hintCols - 1));
    const right = `${rightFill}${trimmedHint}┘`;
    return `${theme.fg("border", left)}${theme.fg("border", "─┴─")}${theme.fg("border", right)}`;
  };

  const renderSplitPane = (width: number): readonly string[] => {
    const layout = getSessionPaneLayout(width);
    const termRows = Math.max(12, tui.terminal?.rows ?? 24);
    const contentHeight = Math.max(8, termRows - 2);
    const filterLine = buildFilterLine(layout.listWidth);
    const dividerLine = theme.fg("border", "─".repeat(Math.max(0, layout.listWidth)));
    const searchTokens = parseSearchTokens(filter);

    const statusRows = filteredEntries.length > 0 ? 1 : 0;
    const cardAreaRows = Math.max(CARD_HEIGHT, contentHeight - 2 - statusRows);
    const visibleCards = Math.max(1, Math.floor(cardAreaRows / CARD_HEIGHT));

    const leftLines: string[] = [filterLine, dividerLine];
    let startIndex = 0;
    let endIndex = 0;

    if (isLoading) {
      leftLines.push(theme.fg("muted", "  正在加载会话列表..."));
    } else if (filteredEntries.length === 0) {
      leftLines.push(theme.fg("warning", "  未找到匹配的历史会话（按 Esc 清空）"));
    } else {
      const selectedIndex = getSelectedIndex();
      const range = computeVisibleCardRange(selectedIndex, filteredEntries.length, visibleCards);
      startIndex = range.startIndex;
      endIndex = range.endIndex;
      for (let i = startIndex; i < endIndex; i++) {
        const entry = filteredEntries[i]!;
        leftLines.push(
          ...renderSessionCard(
            entry,
            i === selectedIndex,
            focus === "list",
            layout.listWidth,
            theme,
            statsCache,
            searchTokens,
          ),
        );
      }
      while (leftLines.length < contentHeight - 1) leftLines.push("");
      const statusText = `  第 ${selectedIndex + 1}/${filteredEntries.length} 条 · 滚轮/↑↓ 浏览 · 双击恢复`;
      leftLines.push(truncateToWidth(theme.fg("dim", statusText), layout.listWidth, "…", true));
    }

    while (leftLines.length < contentHeight) leftLines.push("");

    const autoKey = `${selectedPath}:${filter}`;
    const shouldAutoScroll =
      searchTokens.length > 0 &&
      !previewUserScrolled &&
      previewAutoScrolledKey !== autoKey &&
      activePreview !== undefined &&
      !activePreview.subtitle.includes("正在加载预览");

    const renderedPreview = renderPreview(
      activePreview,
      layout.previewWidth,
      contentHeight,
      previewScrollOffset,
      theme,
      { toolsExpanded, thinkingVisible },
      focus,
      searchTokens,
      shouldAutoScroll,
      scrollbarDrag !== undefined,
    );
    previewScrollOffset = renderedPreview.effectiveOffset;
    if (shouldAutoScroll) {
      previewAutoScrolledKey = autoKey;
    }

    lastLayout = {
      mode: "split",
      width,
      listWidth: layout.listWidth,
      dividerWidth: 3,
      filterRowY: 1,
      listStartY: 3,
      visibleCards,
      listStartIndex: startIndex,
      listEndIndex: endIndex,
      previewMaxScroll: renderedPreview.maxScroll,
      previewStartY: 1,
      previewHeight: contentHeight,
      previewThumbStart: renderedPreview.thumbStart,
      previewThumbSize: renderedPreview.thumbSize,
    };

    const modeHints = `t:${toolsExpanded ? "折叠工具" : "展开工具"} · h:${thinkingVisible ? "隐藏思考" : "显示思考"}`;
    const workspaceHint = showAllWorkspaces ? "Ctrl+T:当前项目" : "Ctrl+T:全部工作区";
    const bottomHint = ` / 搜索 · 滚轮/↑↓ · ${modeHints} · ${workspaceHint} · Esc:退出 `;

    const lines = [buildTopBorder(layout.listWidth, layout.previewWidth)];
    for (let i = 0; i < contentHeight; i++) {
      const left = padAnsiRight(leftLines[i] ?? "", layout.listWidth);
      const right = renderedPreview.lines[i] ?? " ".repeat(layout.previewWidth);
      lines.push(`${left}${theme.fg("border", " │ ")}${right}`);
    }
    lines.push(buildBottomBorder(layout.listWidth, layout.previewWidth, bottomHint));
    return lines.map((line) => truncateToWidth(line, width, "", true));
  };

  rebuild();
  schedulePreviewLoad();

  return {
    capturesViewportInput: true,
    render: (width) => {
      const layout = getSessionPaneLayout(width);
      if (layout.mode === "single") return renderSinglePane(width);
      return renderSplitPane(width);
    },
    invalidate: () => {
      previewCache.clear();
      rebuild();
    },
    handleMouse: (event: TuiMouseEvent): TuiMouseEventResult | undefined => {
      if (!lastLayout) return undefined;

      if (scrollbarDrag) {
        if (event.type === "drag") {
          const trackY = event.y - lastLayout.previewStartY;
          const changed = scrollPreviewToThumbTop(trackY - scrollbarDrag.grabOffset);
          return { handled: true, render: changed };
        }
        if (event.type === "release") {
          scrollbarDrag = undefined;
          return { handled: true, render: true };
        }
      }

      const isRightPane =
        lastLayout.mode === "split" &&
        event.x >= lastLayout.listWidth + lastLayout.dividerWidth;

      if (event.type === "wheel" && event.wheelDelta) {
        if (isRightPane) {
          focus = "preview";
          previewUserScrolled = true;
          const step = Math.sign(event.wheelDelta) * Math.max(1, Math.min(6, Math.abs(Math.round(event.wheelDelta))));
          const nextOffset = Math.max(0, Math.min(lastLayout.previewMaxScroll, previewScrollOffset + step));
          const changed = nextOffset !== previewScrollOffset;
          previewScrollOffset = nextOffset;
          return { handled: true, render: changed };
        }

        if (isLoading || filteredEntries.length === 0) {
          return { handled: true, render: false };
        }
        focus = "list";
        const delta = event.wheelDelta < 0 ? -1 : 1;
        const before = selectedPath;
        moveSelection(delta);
        return { handled: true, render: selectedPath !== before };
      }

      if (event.button === "left" && (event.type === "press" || event.type === "click")) {
        if (
          event.type === "press" &&
          lastLayout.mode === "split" &&
          lastLayout.previewMaxScroll > 0 &&
          event.x >= lastLayout.width - 2 &&
          event.y >= lastLayout.previewStartY &&
          event.y < lastLayout.previewStartY + lastLayout.previewHeight
        ) {
          focus = "preview";
          searchMode = false;
          previewUserScrolled = true;
          const trackY = event.y - lastLayout.previewStartY;
          const inThumb =
            trackY >= lastLayout.previewThumbStart &&
            trackY < lastLayout.previewThumbStart + lastLayout.previewThumbSize;
          if (inThumb) {
            scrollbarDrag = { grabOffset: trackY - lastLayout.previewThumbStart };
          } else {
            const grabOffset = Math.floor(lastLayout.previewThumbSize / 2);
            scrollPreviewToThumbTop(trackY - grabOffset);
            scrollbarDrag = { grabOffset };
          }
          return { handled: true, capture: true, focus: true, render: true };
        }

        if (isRightPane) {
          focus = "preview";
          searchMode = false;
          return { handled: true, focus: true, render: true };
        }

        if (event.y === lastLayout.filterRowY) {
          focus = "list";
          searchMode = true;
          return { handled: true, focus: true, render: true };
        }

        const relY = event.y - lastLayout.listStartY;
        const maxCardsRows = (lastLayout.listEndIndex - lastLayout.listStartIndex) * CARD_HEIGHT;
        if (relY >= 0 && relY < maxCardsRows) {
          const slot = Math.floor(relY / CARD_HEIGHT);
          const targetIndex = lastLayout.listStartIndex + slot;
          const entry = filteredEntries[targetIndex];
          if (entry) {
            focus = "list";
            searchMode = false;
            if (event.type === "press") {
              setSelectedPath(entry.session.path);
              return { handled: true, focus: true, render: true };
            }
            if (event.type === "click") {
              setSelectedPath(entry.session.path);
              if ((event.clickCount ?? 1) >= 2) {
                done(entry.session);
              }
              return { handled: true, focus: true, render: true };
            }
          }
        }

        focus = "list";
        return { handled: true, focus: true, render: true };
      }

      return undefined;
    },
    handleInput: (data) => {
      if (matchesKey(data, Key.ctrl("t")) || matchesKey(data, Key.alt("w")) || data === "\u0014" || data === "\u001bw") {
        showAllWorkspaces = !showAllWorkspaces;
        void loadWorkspaceSessions(showAllWorkspaces);
        return;
      }

      if (isLoading) return;

      if (searchMode) {
        if (matchesKey(data, Key.escape) || kb.matches(data, "tui.select.cancel")) {
          searchMode = false;
          if (filter.length > 0) {
            filter = "";
            rebuild();
          }
          tui.requestRender();
          return;
        }

        if (matchesKey(data, Key.enter) || matchesKey(data, Key.return) || data === "\r" || data === "\n" || kb.matches(data, "tui.select.confirm")) {
          searchMode = false;
          tui.requestRender();
          return;
        }

        if (matchesKey(data, Key.ctrl("u"))) {
          if (filter.length > 0) {
            filter = "";
            rebuild();
            tui.requestRender();
          }
          return;
        }

        if (matchesKey(data, Key.backspace) || matchesKey(data, Key.delete)) {
          if (filter.length > 0) {
            filter = filter.slice(0, -1);
            rebuild();
            tui.requestRender();
          }
          return;
        }

        if (matchesKey(data, Key.tab) || data === "\t") {
          searchMode = false;
          if (lastLayout?.mode !== "single") {
            focus = "preview";
          }
          tui.requestRender();
          return;
        }

        if (matchesKey(data, Key.up) || kb.matches(data, "tui.select.up")) {
          moveSelection(-1);
          tui.requestRender();
          return;
        }

        if (matchesKey(data, Key.down) || kb.matches(data, "tui.select.down")) {
          moveSelection(1);
          tui.requestRender();
          return;
        }

        if (matchesKey(data, Key.pageUp) || kb.matches(data, "tui.select.pageUp")) {
          moveSelection(-(lastLayout?.visibleCards ?? maxVisible));
          tui.requestRender();
          return;
        }

        if (matchesKey(data, Key.pageDown) || kb.matches(data, "tui.select.pageDown")) {
          moveSelection(lastLayout?.visibleCards ?? maxVisible);
          tui.requestRender();
          return;
        }

        const printable = extractPrintableInput(data);
        if (printable !== undefined) {
          filter += printable;
          rebuild();
          tui.requestRender();
        }
        return;
      }

      if (data === "/" || matchesKey(data, Key.slash)) {
        searchMode = true;
        focus = "list";
        tui.requestRender();
        return;
      }

      if (matchesKey(data, Key.tab) || data === "\t") {
        focus = focus === "list" ? "preview" : "list";
        tui.requestRender();
        return;
      }
      if (matchesKey(data, Key.left)) {
        if (focus === "preview") {
          focus = "list";
          tui.requestRender();
        }
        return;
      }
      if (matchesKey(data, Key.right)) {
        if (focus === "list" && lastLayout?.mode !== "single") {
          focus = "preview";
          tui.requestRender();
        }
        return;
      }

      if (matchesKey(data, Key.backspace) || matchesKey(data, Key.delete)) {
        if (filter.length > 0) {
          filter = filter.slice(0, -1);
          rebuild();
          tui.requestRender();
        }
        return;
      }

      const currentLayout = getSessionPaneLayout(tui.terminal?.columns ?? 80);
      if (currentLayout.mode === "split") {
        if (data === "t" || matchesKey(data, "t")) {
          toolsExpanded = !toolsExpanded;
          previewScrollOffset = 0;
          previewUserScrolled = true;
          tui.requestRender();
          return;
        }
        if (data === "h" || matchesKey(data, "h")) {
          thinkingVisible = !thinkingVisible;
          previewScrollOffset = 0;
          previewUserScrolled = true;
          tui.requestRender();
          return;
        }
      }

      if (matchesKey(data, Key.escape) || kb.matches(data, "tui.select.cancel")) {
        if (filter.length > 0) {
          filter = "";
          rebuild();
          tui.requestRender();
          return;
        }
        done(null);
        return;
      }

      if (matchesKey(data, Key.enter) || matchesKey(data, Key.return) || data === "\r" || data === "\n" || kb.matches(data, "tui.select.confirm")) {
        const selected = filteredEntries.find((entry) => entry.session.path === selectedPath)?.session
          ?? filteredEntries[0]?.session
          ?? null;
        if (selected) {
          done(selected);
        }
        return;
      }

      if (currentLayout.mode === "split" && focus === "preview") {
        const pageSize = Math.max(4, (tui.terminal?.rows ?? 24) - 4);
        if (matchesKey(data, Key.pageDown) || matchesKey(data, Key.ctrl("d")) || kb.matches(data, "tui.select.pageDown")) {
          previewUserScrolled = true;
          previewScrollOffset = Math.min(lastLayout?.previewMaxScroll ?? Number.MAX_SAFE_INTEGER, previewScrollOffset + pageSize);
          tui.requestRender();
          return;
        }
        if (matchesKey(data, Key.pageUp) || matchesKey(data, Key.ctrl("u")) || kb.matches(data, "tui.select.pageUp")) {
          previewUserScrolled = true;
          previewScrollOffset = Math.max(0, previewScrollOffset - pageSize);
          tui.requestRender();
          return;
        }
        if (matchesKey(data, Key.down) || matchesKey(data, Key.ctrl("j")) || data === "j" || matchesKey(data, "j")) {
          previewUserScrolled = true;
          previewScrollOffset = Math.min(lastLayout?.previewMaxScroll ?? Number.MAX_SAFE_INTEGER, previewScrollOffset + 1);
          tui.requestRender();
          return;
        }
        if (matchesKey(data, Key.up) || matchesKey(data, Key.ctrl("k")) || data === "k" || matchesKey(data, "k")) {
          previewUserScrolled = true;
          previewScrollOffset = Math.max(0, previewScrollOffset - 1);
          tui.requestRender();
          return;
        }
      }

      if (focus === "list") {
        const pageCards = Math.max(1, lastLayout?.visibleCards ?? maxVisible);
        if (matchesKey(data, Key.up) || kb.matches(data, "tui.select.up") || data === "k" || matchesKey(data, "k")) {
          moveSelection(-1);
          tui.requestRender();
          return;
        }
        if (matchesKey(data, Key.down) || kb.matches(data, "tui.select.down") || data === "j" || matchesKey(data, "j")) {
          moveSelection(1);
          tui.requestRender();
          return;
        }
        if (matchesKey(data, Key.pageUp) || kb.matches(data, "tui.select.pageUp")) {
          moveSelection(-pageCards);
          tui.requestRender();
          return;
        }
        if (matchesKey(data, Key.pageDown) || kb.matches(data, "tui.select.pageDown")) {
          moveSelection(pageCards);
          tui.requestRender();
        }
      }
    },
  };
}

async function showSessionPicker(
  ctx: ExtensionCommandContext,
  sessions: SessionInfoLike[],
  maxVisible: number,
): Promise<SessionInfoLike | null> {
  return ctx.ui.custom<SessionInfoLike | null>((tui, theme, kb, done) => {
    return createSessionPickerComponent({
      tui,
      theme,
      kb,
      done,
      sessions,
      maxVisible,
      loadPreview: loadSessionPreview,
      loadWorkspaceSessions: async (allWorkspaces) => {
        if (allWorkspaces) {
          const customSessionDir = getCustomSessionDir(ctx);
          return customSessionDir ? await SessionManager.listAll(customSessionDir) : await SessionManager.listAll();
        }
        return await SessionManager.list(ctx.cwd, ctx.sessionManager.getSessionDir());
      },
      loadStats: (session, isLatest) => loadSessionStats(session, isLatest, tui),
      notifyError: (msg) => ctx.ui.notify(msg, "error"),
    });
  }, {
    overlay: true,
    overlayOptions: {
      anchor: "top-left",
      row: 0,
      col: 0,
      width: "100%",
      maxHeight: "100%",
      margin: 0,
    },
  });
}

async function runSessionsCommand(args: string | undefined, ctx: ExtensionCommandContext): Promise<void> {
  const limit = parseLimit(args, DEFAULT_VISIBLE);
  const sessions = await listSessions(ctx);

  if (!sessions || sessions.length === 0) {
    if (ctx.hasUI) {
      ctx.ui.notify("当前项目未找到任何历史会话。", "info");
    } else {
      console.log("当前项目未找到任何历史会话。");
    }
    return;
  }

  if (!ctx.hasUI) {
    for (const session of sessions) {
      console.log(formatPlainLine(session));
    }
    return;
  }

  const selection = await showSessionPicker(ctx, sessions, limit);
  if (!selection) return;

  const result = await ctx.switchSession(selection.path);
  if (result.cancelled) {
    ctx.ui.notify("已取消切换会话。", "info");
  }
}

export default function sessionsExtension(pi: ExtensionAPI) {
  pi.registerCommand("sessions", {
    description: "浏览并切换历史会话（双栏实时内容预览与恢复，中文增强版）",
    handler: async (args, ctx) => {
      await runSessionsCommand(args, ctx);
    },
  });
}