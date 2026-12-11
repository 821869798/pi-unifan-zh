import assert from 'node:assert/strict';
import { test, after } from 'node:test';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';
import { visibleWidth } from '@earendil-works/pi-tui';

// 在 node_modules 下创建临时编译目录，保证可解析 @earendil-works/pi-tui 等裸包名。
const root = await mkdtemp(join(import.meta.dirname, '../../../node_modules/.tmp-sessions-test-'));
after(() => rm(root, { recursive: true, force: true }));
await writeFile(join(root, 'package.json'), '{"type":"module"}');

for (const name of ['sessions', 'index']) {
  const source = await readFile(new URL(`../${name}.ts`, import.meta.url), 'utf8');
  const output = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
  }).outputText;
  await writeFile(join(root, `${name}.js`), output);
}

const {
  buildSessionLabel,
  formatShortDirectory,
  buildSessionSearchEntries,
  extractMatchSnippet,
  filterSessionEntries,
  computeVisibleCardRange,
} = await import(pathToFileURL(join(root, 'sessions.js')));

const { createSessionPickerComponent } = await import(pathToFileURL(join(root, 'index.js')));

const stripAnsi = (str) => str.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '');

const mockTheme = {
  fg: (_color, text) => text,
  bold: (text) => text,
  italic: (text) => text,
};

const createMockKb = () => ({
  matches(data, keybinding) {
    if (keybinding === 'tui.select.up') return data === '\x1b[A';
    if (keybinding === 'tui.select.down') return data === '\x1b[B';
    if (keybinding === 'tui.select.pageUp') return data === '\x1b[5~';
    if (keybinding === 'tui.select.pageDown') return data === '\x1b[6~';
    if (keybinding === 'tui.select.confirm') return data === '\r';
    if (keybinding === 'tui.select.cancel') return data === '\x1b';
    return false;
  },
});

const sampleSessions = () => {
  const now = Date.now();
  return [
    {
      id: 'aaaa1111-0000-0000-0000-000000000001',
      cwd: 'D:\\program\\my\\pi-unifan-zh',
      modified: new Date(now - 2 * 60 * 1000),
      firstMessage: '帮我修复登录页的校验逻辑并补充单测',
      allMessagesText: '帮我修复登录页的校验逻辑并补充单测\n好的，我来排查验证规则。',
      path: '/tmp/s1.jsonl',
      messageCount: 8,
    },
    {
      id: 'bbbb2222-0000-0000-0000-000000000002',
      name: '重构数据库迁移脚本',
      cwd: '/Users/dev/workspace/order-service',
      modified: new Date(now - 3 * 3600 * 1000),
      firstMessage: '梳理订单表索引结构',
      allMessagesText: '梳理订单表索引结构\n发现支付流水缺少联合索引，建议在 Redis 缓存失效后加分布式锁避免击穿。',
      path: '/tmp/s2.jsonl',
      messageCount: 16,
    },
    {
      id: 'cccc3333-0000-0000-0000-000000000003',
      cwd: 'D:\\work\\frontend-app',
      modified: new Date(now - 2 * 86400 * 1000),
      firstMessage: '',
      allMessagesText: '',
      path: '/tmp/s3.jsonl',
      messageCount: 0,
    },
  ];
};

test('buildSessionLabel 优先展示名称，其次首条消息概括，最后回退短 ID', () => {
  const sessions = sampleSessions();
  assert.equal(buildSessionLabel(sessions[1]), '重构数据库迁移脚本');
  assert.equal(buildSessionLabel(sessions[0]), '帮我修复登录页的校验逻辑并补充单测');
  assert.equal(buildSessionLabel(sessions[2]), 'cccc3333');
  assert.equal(
    buildSessionLabel({ id: '1234', cwd: '.', modified: new Date(), firstMessage: '第一行\n  第二行', path: '/a' }),
    '第一行 第二行',
  );
});

test('formatShortDirectory 兼容 Windows 与 POSIX 路径并截取末尾两级目录', () => {
  assert.equal(formatShortDirectory('D:\\program\\my\\pi-unifan-zh'), 'my/pi-unifan-zh');
  assert.equal(formatShortDirectory('/Users/dev/workspace/order-service/'), 'workspace/order-service');
  assert.equal(formatShortDirectory('single-dir'), 'single-dir');
  assert.equal(formatShortDirectory(''), '.');
});

test('filterSessionEntries 支持聊天正文全文搜索、多词匹配与摘录提取', () => {
  const entries = buildSessionSearchEntries(sampleSessions());
  const byContent = filterSessionEntries(entries, '分布式锁');
  assert.equal(byContent.length, 1);
  assert.equal(byContent[0].session.id, 'bbbb2222-0000-0000-0000-000000000002');
  assert.equal(byContent[0].matchSource, 'content');
  assert.ok(byContent[0].matchSnippet?.includes('分布式锁'));

  const multiToken = filterSessionEntries(entries, 'redis 击穿');
  assert.equal(multiToken.length, 1);
  assert.equal(multiToken[0].matchSource, 'content');

  const byDir = filterSessionEntries(entries, 'pi-unifan-zh');
  assert.equal(byDir.length, 1);
  assert.equal(byDir[0].matchSource, 'dir');

  const snippet = extractMatchSnippet('前缀'.repeat(30) + '关键命中词在这里' + '后缀'.repeat(30), '关键命中词', 24);
  assert.ok(snippet);
  assert.ok(snippet.includes('关键命中词'));
  assert.ok(snippet.length <= 24);
});

test('computeVisibleCardRange 保持选中卡片在窗口内且边界不越界', () => {
  assert.deepEqual(computeVisibleCardRange(0, 10, 4), { startIndex: 0, endIndex: 4 });
  assert.deepEqual(computeVisibleCardRange(9, 10, 4), { startIndex: 6, endIndex: 10 });
  assert.deepEqual(computeVisibleCardRange(1, 2, 5), { startIndex: 0, endIndex: 2 });
  assert.deepEqual(computeVisibleCardRange(0, 0, 5), { startIndex: 0, endIndex: 0 });
});

test('双栏与单栏渲染展示概括与目录，且全行宽不超终端宽度', async () => {
  const sessions = sampleSessions();
  const tui = { terminal: { columns: 120, rows: 20 }, requestRender() {} };
  const picker = createSessionPickerComponent({
    tui,
    theme: mockTheme,
    kb: createMockKb(),
    done() {},
    sessions,
    maxVisible: 10,
    loadPreview: async (s) => ({
      title: buildSessionLabel(s),
      subtitle: s.cwd,
      blocks: [{ kind: 'assistant', text: '测试预览内容' }],
    }),
  });

  await new Promise((resolve) => setTimeout(resolve, 70));

  for (const width of [72, 100, 140]) {
    tui.terminal.columns = width;
    const lines = picker.render(width);
    assert.ok(lines.length > 0);
    for (const line of lines) {
      assert.ok(
        visibleWidth(line) <= width,
        `width=${width} 行超宽 (${visibleWidth(line)}): ${stripAnsi(line)}`,
      );
    }
    const plain = lines.map(stripAnsi).join('\n');
    assert.ok(plain.includes('帮我修复登录页的校验逻辑'));
    assert.ok(plain.includes('my/pi-unifan-zh'));
    assert.ok(plain.includes('按 / 搜索会话与聊天内容'));
    assert.ok(plain.includes('╭─'));
    assert.ok(plain.includes('╰─'));
    assert.ok(plain.includes('│ '));
  }
});

test('支持按 / 进入搜索模式，支持聊天内容匹配、高亮、Esc 清空与 Enter 确认', async () => {
  const sessions = sampleSessions();
  let selectedResult = undefined;
  let renderCount = 0;
  const tui = {
    terminal: { columns: 120, rows: 20 },
    requestRender() {
      renderCount++;
    },
  };

  const previewLines = Array.from({ length: 18 }, (_, i) => `普通对话行 ${i + 1}`).join('\n');
  const picker = createSessionPickerComponent({
    tui,
    theme: {
      fg: (color, text) => (color === 'warning' ? `<W>${text}</W>` : text),
      bold: (text) => `<B>${text}</B>`,
      italic: (text) => text,
    },
    kb: createMockKb(),
    done: (sel) => {
      selectedResult = sel;
    },
    sessions,
    maxVisible: 10,
    loadPreview: async (s) => ({
      title: buildSessionLabel(s),
      subtitle: s.cwd,
      blocks: [
        { kind: 'user', text: s.firstMessage || '空' },
        { kind: 'assistant', text: `${previewLines}\n这里使用了 Redis 缓存失效后的分布式锁与th防护方案` },
      ],
    }),
  });

  picker.render(120);
  // 按 / 进入搜索模式
  picker.handleInput('/');
  let rendered = picker.render(120).map(stripAnsi).join('\n');
  assert.ok(rendered.includes('/█'));

  // 在搜索模式下输入含 t/h 的字符，不应触发折叠工具/思考开关，而是写入过滤词
  picker.handleInput('t');
  picker.handleInput('h');
  rendered = picker.render(120).map(stripAnsi).join('\n');
  assert.ok(rendered.includes('/th█'));

  // Esc 清空并退出搜索模式，恢复全量列表
  picker.handleInput('\x1b');
  rendered = picker.render(120).map(stripAnsi).join('\n');
  assert.ok(rendered.includes('第 1/3 条'));
  assert.ok(rendered.includes('按 / 搜索会话与聊天内容'));

  // 再次按 / 搜索仅出现在聊天正文中的关键词（含 Kitty CSI-u 与中文输入法词组）
  picker.handleInput('/');
  picker.handleInput('\x1b[114u'); // Kitty 'r'
  for (const ch of 'edis') {
    picker.handleInput(ch);
  }
  rendered = picker.render(120);
  const plainFiltered = rendered.map(stripAnsi).join('\n');
  assert.ok(plainFiltered.includes('第 1/1 条'));
  assert.ok(plainFiltered.includes('重构数据库迁移脚本'));
  assert.ok(plainFiltered.includes('命中:'));

  // 等待防抖预览加载完毕后，验证预览区自动高亮与定位（前面的普通行应已滚走）
  await new Promise((resolve) => setTimeout(resolve, 80));
  const afterPreview = picker.render(120).join('\n');
  assert.ok(afterPreview.includes('<W><B>Redis</B></W>'));
  assert.ok(!stripAnsi(afterPreview).includes('普通对话行 1\n'));

  // 搜索模式下按 Ctrl+U 清空并输入中文 IME 多字词组
  picker.handleInput('\x15');
  picker.handleInput('分布式锁');
  assert.ok(picker.render(120).map(stripAnsi).join('\n').includes('筛选:') === false);
  assert.ok(picker.render(120).map(stripAnsi).join('\n').includes('/分布式锁█'));
  assert.ok(picker.render(120).map(stripAnsi).join('\n').includes('第 1/1 条'));

  // 搜索模式下按 Enter 先确认退出输入模式但不关闭面板
  picker.handleInput('\r');
  assert.equal(selectedResult, undefined);
  assert.ok(picker.render(120).map(stripAnsi).join('\n').includes('筛选: 分布式锁'));

  // 普通模式下再按 Enter 才真正恢复选中会话
  picker.handleInput('\r');
  assert.equal(selectedResult?.id, 'bbbb2222-0000-0000-0000-000000000002');
  assert.ok(renderCount > 0);
});

test('支持鼠标滚轮滚动左右两栏以及单击选中、双击恢复', async () => {
  const sessions = sampleSessions();
  let selectedResult = undefined;
  const tui = { terminal: { columns: 120, rows: 22 }, requestRender() {} };

  const longBlocks = Array.from({ length: 30 }, (_, i) => ({
    kind: 'assistant',
    text: `第 ${i + 1} 段较长的回复内容用于测试鼠标滚轮翻页`,
  }));

  const picker = createSessionPickerComponent({
    tui,
    theme: mockTheme,
    kb: createMockKb(),
    done: (sel) => {
      selectedResult = sel;
    },
    sessions,
    maxVisible: 10,
    loadPreview: async (s) => ({
      title: buildSessionLabel(s),
      subtitle: s.cwd,
      blocks: longBlocks,
    }),
  });

  await new Promise((resolve) => setTimeout(resolve, 70));
  picker.render(120);

  // 1. 左侧区域鼠标滚轮向下滚动 -> 切换到第 2 条会话
  const wheelLeftDown = picker.handleMouse({
    type: 'wheel',
    button: 'none',
    x: 10,
    y: 5,
    screenX: 10,
    screenY: 5,
    width: 120,
    height: 16,
    shift: false,
    alt: false,
    ctrl: false,
    wheelDelta: 1,
  });
  assert.equal(wheelLeftDown?.handled, true);
  assert.equal(wheelLeftDown?.render, true);
  assert.ok(picker.render(120).map(stripAnsi).join('\n').includes('第 2/3 条'));

  // 2. 无需按 Tab，直接在右侧区域滚轮向下滚动 -> 滚动预览内容，右侧显示新内容
  await new Promise((resolve) => setTimeout(resolve, 70));
  const beforeRight = picker.render(120).map(stripAnsi).join('\n');
  assert.ok(beforeRight.includes('第 1 段较长的回复内容'));

  const wheelRightDown = picker.handleMouse({
    type: 'wheel',
    button: 'none',
    x: 80,
    y: 5,
    screenX: 80,
    screenY: 5,
    width: 120,
    height: 16,
    shift: false,
    alt: false,
    ctrl: false,
    wheelDelta: 6,
  });
  assert.equal(wheelRightDown?.handled, true);
  assert.equal(wheelRightDown?.render, true);
  const afterRight = picker.render(120).map(stripAnsi).join('\n');
  assert.ok(!afterRight.includes('第 1 段较长的回复内容'));

  // 2b. 右侧再向上滚动恢复到顶部
  picker.handleMouse({
    type: 'wheel',
    button: 'none',
    x: 80,
    y: 5,
    screenX: 80,
    screenY: 5,
    width: 120,
    height: 16,
    shift: false,
    alt: false,
    ctrl: false,
    wheelDelta: -6,
  });
  assert.ok(picker.render(120).map(stripAnsi).join('\n').includes('第 1 段较长的回复内容'));

  // 2c. 点击搜索栏进入搜索输入模式，Esc 退出搜索输入模式
  picker.handleMouse({
    type: 'press',
    button: 'left',
    x: 10,
    y: 1,
    screenX: 10,
    screenY: 1,
    width: 120,
    height: 16,
    shift: false,
    alt: false,
    ctrl: false,
  });
  assert.ok(picker.render(120).map(stripAnsi).join('\n').includes('/█'));
  picker.handleInput('\x1b');

  // 3. 左侧单击第 3 条卡片 (y = listStartY(3) + 2 * 4 = 11) 选中，双击直接恢复
  picker.handleMouse({
    type: 'press',
    button: 'left',
    x: 10,
    y: 11,
    screenX: 10,
    screenY: 11,
    width: 120,
    height: 22,
    shift: false,
    alt: false,
    ctrl: false,
  });
  assert.ok(picker.render(120).map(stripAnsi).join('\n').includes('第 3/3 条'));
  assert.equal(selectedResult, undefined);

  picker.handleMouse({
    type: 'click',
    button: 'left',
    x: 10,
    y: 11,
    screenX: 10,
    screenY: 11,
    width: 120,
    height: 22,
    shift: false,
    alt: false,
    ctrl: false,
    clickCount: 2,
  });
  assert.equal(selectedResult?.id, 'cccc3333-0000-0000-0000-000000000003');
});

test('支持右侧预览滚动条点击跳转与鼠标拖拽滚动', async () => {
  const sessions = sampleSessions();
  const tui = { terminal: { columns: 120, rows: 22 }, requestRender() {} };
  const longBlocks = Array.from({ length: 30 }, (_, i) => ({
    kind: 'assistant',
    text: `第 ${i + 1} 段较长的回复内容用于测试滚动条拖拽`,
  }));

  const picker = createSessionPickerComponent({
    tui,
    theme: mockTheme,
    kb: createMockKb(),
    done() {},
    sessions,
    maxVisible: 10,
    loadPreview: async (s) => ({
      title: buildSessionLabel(s),
      subtitle: s.cwd,
      blocks: longBlocks,
    }),
  });

  await new Promise((resolve) => setTimeout(resolve, 70));
  const initial = picker.render(120).map(stripAnsi).join('\n');
  assert.ok(initial.includes('第 1 段较长的回复内容'));
  assert.ok(!initial.includes('第 30 段较长的回复内容'));

  // 1. 在右侧滚动条滑块顶部按下 (x = 119, y = 1)，应启用鼠标捕获 (capture: true)
  const pressThumb = picker.handleMouse({
    type: 'press',
    button: 'left',
    x: 119,
    y: 1,
    screenX: 119,
    screenY: 1,
    width: 120,
    height: 22,
    shift: false,
    alt: false,
    ctrl: false,
  });
  assert.equal(pressThumb?.handled, true);
  assert.equal(pressThumb?.capture, true);
  assert.equal(pressThumb?.focus, true);

  // 2. 拖动鼠标到底部 (即使 x 偏移到左栏也应持续跟随拖动)
  const dragBottom = picker.handleMouse({
    type: 'drag',
    button: 'left',
    x: 20,
    y: 20,
    screenX: 20,
    screenY: 20,
    width: 120,
    height: 22,
    shift: false,
    alt: false,
    ctrl: false,
  });
  assert.equal(dragBottom?.handled, true);
  assert.equal(dragBottom?.render, true);
  const atBottom = picker.render(120).map(stripAnsi).join('\n');
  assert.ok(atBottom.includes('第 30 段较长的回复内容'));
  assert.ok(!atBottom.includes('第 1 段较长的回复内容'));

  // 3. 拖回顶部并松开鼠标 (release)
  picker.handleMouse({
    type: 'drag',
    button: 'left',
    x: 119,
    y: 1,
    screenX: 119,
    screenY: 1,
    width: 120,
    height: 22,
    shift: false,
    alt: false,
    ctrl: false,
  });
  assert.ok(picker.render(120).map(stripAnsi).join('\n').includes('第 1 段较长的回复内容'));

  const released = picker.handleMouse({
    type: 'release',
    button: 'left',
    x: 119,
    y: 1,
    screenX: 119,
    screenY: 1,
    width: 120,
    height: 22,
    shift: false,
    alt: false,
    ctrl: false,
  });
  assert.equal(released?.handled, true);

  // 松开后的普通 drag 不应触发滚动
  const strayDrag = picker.handleMouse({
    type: 'drag',
    button: 'left',
    x: 119,
    y: 18,
    screenX: 119,
    screenY: 18,
    width: 120,
    height: 22,
    shift: false,
    alt: false,
    ctrl: false,
  });
  assert.equal(strayDrag, undefined);
  assert.ok(picker.render(120).map(stripAnsi).join('\n').includes('第 1 段较长的回复内容'));

  // 4. 点击滚动条下方轨道空白处 (x = 118, y = 18) 应直接跳转到后半段，再点最底端 (y = 20) 到达第 30 段
  const trackClick = picker.handleMouse({
    type: 'press',
    button: 'left',
    x: 118,
    y: 18,
    screenX: 118,
    screenY: 18,
    width: 120,
    height: 22,
    shift: false,
    alt: false,
    ctrl: false,
  });
  assert.equal(trackClick?.handled, true);
  assert.equal(trackClick?.capture, true);
  const jumped = picker.render(120).map(stripAnsi).join('\n');
  assert.ok(!jumped.includes('第 1 段较长的回复内容'));
  assert.ok(jumped.includes('第 28 段较长的回复内容'));

  picker.handleMouse({
    type: 'release',
    button: 'left',
    x: 118,
    y: 18,
    screenX: 118,
    screenY: 18,
    width: 120,
    height: 22,
    shift: false,
    alt: false,
    ctrl: false,
  });

  picker.handleMouse({
    type: 'press',
    button: 'left',
    x: 119,
    y: 20,
    screenX: 119,
    screenY: 20,
    width: 120,
    height: 22,
    shift: false,
    alt: false,
    ctrl: false,
  });
  const jumpedEnd = picker.render(120).map(stripAnsi).join('\n');
  assert.ok(jumpedEnd.includes('第 30 段较长的回复内容'));
});
