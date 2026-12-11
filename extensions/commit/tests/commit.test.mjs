import assert from 'node:assert/strict';
import { test, after } from 'node:test';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';
import ts from 'typescript';
import { stream, streamSimple } from '@earendil-works/pi-ai/api/openai-responses';

// 在临时目录编译并运行真实命令，不访问开发仓库的提交记录。
// 放在 node_modules 下，保证编译产物能解析 @earendil-works/pi-ai 等裸包名。
const root = await mkdtemp(join(import.meta.dirname, '../../../node_modules/.tmp-commit-test-'));
after(() => rm(root, { recursive: true, force: true }));
await mkdir(join(root, 'src'));
await writeFile(join(root, 'package.json'), '{"type":"module"}');
for (const name of ['index', 'src/git', 'src/prompt']) {
  const source = await readFile(new URL(`../${name}.ts`, import.meta.url), 'utf8');
  const output = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }).outputText;
  await writeFile(join(root, `${name}.js`), output);
}
const { default: register, generateCommitMessage } = await import(pathToFileURL(join(root, 'index.js')));
const { getStagedFiles, pushCurrentBranch } = await import(pathToFileURL(join(root, 'src/git.js')));
const model = { id: '当前模型', provider: '当前提供方' };
function context(complete) {
  const provider = { streamSimple: (...args) => ({ result: () => complete(...args) }) };
  return {
    model,
    thinkingLevel: 'high',
    modelRegistry: {
      getProvider: () => provider,
      getProviderAuth: async () => ({ auth: { apiKey: '测试凭据' } }),
    },
  };
}
function response(text, stopReason = 'stop') { return { content: [{ type: 'text', text }], stopReason }; }

test('通过宿主统一接口继承当前模型并返回业务日志', async () => {
  const ctx = context(async (actualModel, prompt, options) => {
    assert.equal(actualModel, model);
    // normalizeContext 会把提交规范折成首条 system 消息，提供方接口才能收到约束。
    assert.equal(prompt.messages[0].role, 'system');
    assert.match(prompt.messages[0].content, /Conventional Commits/);
    assert.match(prompt.messages[1].content[0].text, /修复冲线残留/);
    assert.equal(prompt.systemPrompt, undefined);
    assert.equal(options.maxTokens, 4096);
    assert.equal(options.reasoning, 'high');
    return response('```text\nfix(racing): 清理冲线特效残留\n```');
  });
  assert.equal(await generateCommitMessage(ctx, '+ 清理特效', ['角色.cs'], '修复冲线残留'), 'fix(racing): 清理冲线特效残留');
});

test('继承全部会话思考档位及宿主认证、代理与环境，不修改原模型', async () => {
  for (const level of ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']) {
    const signal = new AbortController().signal;
    const auth = { apiKey: '测试凭据', baseUrl: 'https://proxy.example.invalid/v1', headers: { 'x-test': '测试头' } };
    const env = { TEST_PROVIDER_REGION: '测试区域' };
    const ctx = context(async (actualModel, _prompt, options) => {
      assert.equal(actualModel.id, model.id);
      assert.equal(actualModel.baseUrl, auth.baseUrl);
      assert.equal(model.baseUrl, undefined);
      assert.equal(options.reasoning, level === 'off' ? undefined : level);
      assert.equal(options.apiKey, auth.apiKey);
      assert.equal(options.headers, auth.headers);
      assert.equal(options.env, env);
      assert.equal(options.signal, signal);
      return response('fix: 修复思考档位继承');
    });
    ctx.thinkingLevel = level;
    ctx.signal = signal;
    ctx.modelRegistry.getProviderAuth = async () => ({ auth, env });
    await generateCommitMessage(ctx, 'diff', ['index.ts']);
  }
});

test('真实 OpenAI 适配器复现默认 none，并验证会话档位写入请求体', async () => {
  const actualModel = {
    ...model, id: 'gpt-6-astra', api: 'openai-responses', baseUrl: 'https://example.invalid/v1',
    reasoning: true, input: ['text'], contextWindow: 128000, maxTokens: 16384,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    thinkingLevelMap: { xhigh: 'xhigh', max: 'max' },
  };
  let payload;
  const onPayload = value => { payload = value; throw new Error('已捕获请求，禁止联网'); };
  const oldResponse = await stream(actualModel, { messages: [] }, { apiKey: '测试凭据', onPayload }).result();
  assert.match(oldResponse.errorMessage, /已捕获请求/);
  assert.equal(payload.reasoning.effort, 'none');
  for (const thinking of ['low', 'medium', 'high', 'xhigh', 'max']) {
    const ctx = context();
    ctx.model = actualModel;
    ctx.thinkingLevel = thinking;
    ctx.modelRegistry.getProvider = () => ({
      streamSimple: (requestModel, prompt, options) => streamSimple(requestModel, prompt, { ...options, onPayload }),
    });
    await assert.rejects(generateCommitMessage(ctx, 'diff', ['index.ts']), /已捕获请求/);
    assert.equal(payload.reasoning.effort, thinking);
  }
});

test('提供方或认证缺失时停止生成', async () => {
  const ctx = context(() => { assert.fail('不应请求模型'); });
  ctx.modelRegistry.getProviderAuth = async () => undefined;
  await assert.rejects(generateCommitMessage(ctx, 'diff', []), /认证未配置/);
  ctx.modelRegistry.getProvider = () => undefined;
  await assert.rejects(generateCommitMessage(ctx, 'diff', []), /提供方不可用/);
});

test('规范化模型返回的全角提交格式', async () => {
  const result = await generateCommitMessage(
    context(async () => response('fix（character）：修复角色Renderer收集遗漏')),
    'diff',
    ['角色.cs'],
  );
  assert.equal(result, 'fix(character): 修复角色Renderer收集遗漏');
});

test('拒绝空结果、异常完成、截断、非法格式和通用文案', async () => {
  for (const result of [response(''), response('fix: 修复残留', 'error'), response('fix: 修复残留', 'length'), response('说明文字'), response('chore(GameClient): 更新代码与相关配置')]) {
    await assert.rejects(generateCommitMessage(context(async () => result), 'diff', ['角色.cs']));
  }
  await assert.rejects(generateCommitMessage(context(async () => { throw new Error('认证失败'); }), 'diff', []), /认证失败/);
  await assert.rejects(generateCommitMessage({ modelRegistry: {} }, 'diff', []), /未选择模型/);
});

test('仅去除首行完整包装，保留正文', async () => {
  for (const title of ['**fix(角色): 恢复原速播放**', '`fix(角色): 恢复原速播放`']) {
    let calls = 0;
    const result = await generateCommitMessage(context(async () => {
      calls++;
      return response(title + '\n\n保留原始动画节奏');
    }), 'diff', ['角色.cs']);
    assert.equal(result, 'fix(角色): 恢复原速播放\n\n保留原始动画节奏');
    assert.equal(calls, 1);
  }
});

test('首行说明触发一次纠正，不直接猜测后面的候选标题', async () => {
  let calls = 0;
  const ctx = context(async (_model, prompt) => {
    calls++;
    if (calls === 1) return response('建议的提交信息：\nfix: 错误候选');
    assert.match(prompt.messages[1].content[0].text, /上一次输出的首行不符合/);
    return response('fix(角色): 恢复原速播放');
  });
  assert.equal(await generateCommitMessage(ctx, 'diff', ['角色.cs']), 'fix(角色): 恢复原速播放');
  assert.equal(calls, 2);
});

test('纠正失败提供有界首行诊断，绝不无限重试', async () => {
  let calls = 0;
  await assert.rejects(generateCommitMessage(context(async () => {
    calls++;
    return response('说明文字' + '长'.repeat(300));
  }), 'diff', ['角色.cs']), error => {
    assert.match(error.message, /自动纠正一次后仍失败/);
    assert.match(error.message, /实际首行/);
    assert.ok(!error.message.includes('长'.repeat(161)));
    return true;
  });
  assert.equal(calls, 2);
});

test('异常完成不会进入格式纠正重试', async () => {
  let calls = 0;
  await assert.rejects(generateCommitMessage(context(async () => {
    calls++;
    return response('fix: 修复问题', 'error');
  }), 'diff', []), /未正常完成生成/);
  assert.equal(calls, 1);
});

test('生成失败不提交或推送，文件清单仅包含暂存区', async () => {
  const repo = join(root, 'repo');
  await mkdir(repo);
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
  git('init', '-q');
  git('config', 'user.name', '测试');
  git('config', 'user.email', 'test@example.invalid');
  await writeFile(join(repo, '角色 文件.cs'), '初始内容');
  await writeFile(join(repo, '未暂存.cs'), '初始内容');
  git('add', '.');
  git('commit', '-qm', 'test: 初始化');
  const head = git('rev-parse', 'HEAD');
  await writeFile(join(repo, '角色 文件.cs'), '修改内容');
  await writeFile(join(repo, '未暂存.cs'), '不应包含在提交中');
  git('add', '--', '角色 文件.cs');
  assert.deepEqual(await getStagedFiles(repo), ['角色 文件.cs']);
  const commands = new Map();
  const messages = [];
  register({
    registerCommand: (name, command) => commands.set(name, command),
    sendMessage: message => messages.push(message),
    getThinkingLevel: () => 'max',
  });
  const ctx = { ...context(async () => response('无法生成规范标题')), cwd: repo, hasUI: true, ui: { notify() {} } };
  await commands.get('commit-push').handler('', ctx);
  assert.equal(git('rev-parse', 'HEAD'), head);
  assert.match(messages.at(-1).content, /未执行提交或推送/);
  assert.match(messages.at(-1).content, /自动纠正一次后仍失败/);
  assert.deepEqual(await getStagedFiles(repo), ['角色 文件.cs']);
  // 兼容尚未提供 ctx.thinkingLevel 的宿主，从公开会话接口获取实际档位。
  delete ctx.thinkingLevel;
  ctx.modelRegistry = context(async (_model, _prompt, options) => {
    assert.equal(options.reasoning, 'max');
    return response('fix: 修复角色表现');
  }).modelRegistry;
  await commands.get('commit').handler('', ctx);
  assert.equal(git('log', '-1', '--format=%B'), 'fix: 修复角色表现');
  assert.notEqual(git('rev-parse', 'HEAD'), head);
  assert.ok(git('diff', '--name-only', '-z').includes('未暂存.cs'));
});

test('未暂存改动阻止变基时，报告工作区未提交而不是代码冲突', async () => {
  const base = join(root, 'push-case');
  const remote = join(base, 'remote.git');
  const repo = join(base, 'repo');
  const other = join(base, 'other');
  await mkdir(base);
  const gitAt = cwd => (...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const rootGit = gitAt(base);
  rootGit('init', '--bare', '-q', remote);
  rootGit('init', '-q', '-b', 'main', repo);
  const local = gitAt(repo);
  local('checkout', '-B', 'main');
  local('config', 'user.name', '测试');
  local('config', 'user.email', 'test@example.invalid');
  await writeFile(join(repo, 'a.cs'), '1');
  local('add', '.');
  local('commit', '-qm', 'test: 初始化');
  local('remote', 'add', 'origin', remote);
  local('push', '-q', '-u', 'origin', 'main');
  rootGit('clone', '-q', remote, other);
  const peer = gitAt(other);
  peer('checkout', '-B', 'main', 'origin/main');
  peer('config', 'user.name', '他人');
  peer('config', 'user.email', 'other@example.invalid');
  await writeFile(join(other, 'b.cs'), '1');
  peer('add', '.');
  peer('commit', '-qm', 'test: 远端推进');
  peer('push', '-q', 'origin', 'main');
  // 本地提交暂存内容，同时保留另一处未暂存改动，git 会拒绝 pull --rebase。
  await writeFile(join(repo, 'a.cs'), '2');
  local('add', 'a.cs');
  local('commit', '-qm', 'test: 本地提交');
  await writeFile(join(repo, 'a.cs'), '3');
  const result = await pushCurrentBranch(repo);
  assert.equal(result.ok, false);
  assert.equal(result.blockedByDirtyWorktree, true);
  assert.equal(result.hasConflict, undefined);
  assert.match(result.output, /未暂存改动/);
});

test('通过 pi.appendUsage 上报提交信息生成及纠正重试的模型用量', async () => {
  const repo = join(root, 'usage-repo');
  await mkdir(repo);
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
  git('init', '-q');
  git('config', 'user.name', '测试');
  git('config', 'user.email', 'test@example.invalid');
  await writeFile(join(repo, 'demo.ts'), 'export const a = 1;\n');
  git('add', '.');
  git('commit', '-qm', 'test: 初始化');
  await writeFile(join(repo, 'demo.ts'), 'export const a = 2;\n');
  git('add', '.');

  const commands = new Map();
  const usages = [];
  register({
    registerCommand: (name, command) => commands.set(name, command),
    sendMessage: () => {},
    getThinkingLevel: () => 'medium',
    appendUsage: record => usages.push(record),
  });

  const usage1 = { input: 100, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 120, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.001 } };
  const usage2 = { input: 150, output: 15, cacheRead: 0, cacheWrite: 0, totalTokens: 165, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.002 } };
  let calls = 0;
  const ctx = {
    ...context(async () => {
      calls++;
      if (calls === 1) return { ...response('非法首行说明'), usage: usage1 };
      return { ...response('fix(demo): 修复示例常量值'), usage: usage2 };
    }),
    cwd: repo,
    hasUI: true,
    ui: { notify() {} },
  };

  await commands.get('commit').handler('', ctx);
  assert.equal(calls, 2);
  assert.equal(usages.length, 2);
  assert.deepEqual(usages[0], {
    kind: 'commit',
    provider: model.provider,
    model: model.id,
    usage: usage1,
    note: undefined,
  });
  assert.deepEqual(usages[1], {
    kind: 'commit',
    provider: model.provider,
    model: model.id,
    usage: usage2,
    note: 'commit 格式纠正重试',
  });
});
