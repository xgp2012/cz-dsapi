import test from 'node:test';
import assert from 'node:assert/strict';

import { buildPrompt } from '../src/prompt/build.mjs';
import { minimumPromptChars, planOverflow } from '../src/prompt/overflow.mjs';
import { SPECIAL_TOKENS_HEADER } from '../src/prompt/special.mjs';

const long = (tag, n) => `${tag}：${'x'.repeat(n)}`;

/**
 * "紧预算"上限：必须比正文骨架（协议提示词 + reserve + note）大。
 *
 * 历史上这里硬编码 6000，而 SPECIAL_TOKENS_HEADER 曾从 2189 字符扩写到 4749，
 * 骨架涨到约 6322 之后 6000 就成了"连空对话都放不下"的值，两个用例因此必红
 * （见 docs/DEVELOPMENT.md §14.3）。改成从提示词实际长度推导，
 * 提示词再变长时这里自动跟着走，不会再出现一次莫名其妙的漂移。
 */
const PROTOCOL_BLOCK_CHARS = SPECIAL_TOKENS_HEADER.trim().length + 13; // '\n## System:\n' + 头尾
const TIGHT_BUDGET = PROTOCOL_BLOCK_CHARS + 1024 /* reserve */ + 525 /* note */ + 1500 /* minDialog */ + 200;

/** 断言预算确实比正文骨架宽裕，否则下面的用例测的就不是"拆分"而是"必错" */
function assertBudgetIsWorkable() {
  assert.ok(
    TIGHT_BUDGET > PROTOCOL_BLOCK_CHARS + 1024 + 525,
    `紧预算 ${TIGHT_BUDGET} 连协议提示词骨架都放不下（骨架约 ${PROTOCOL_BLOCK_CHARS}）`,
  );
}

function multiTurnPrompt(turns = 6, size = 2000) {
  const messages = [];
  for (let i = 0; i < turns; i += 1) {
    messages.push({ role: 'user', content: long(`问题${i}`, size) });
    messages.push({ role: 'assistant', content: long(`回答${i}`, size) });
  }
  messages.push({ role: 'user', content: '最后一个问题：用一句话总结' });
  const { prompt } = buildPrompt({ messages, tools: [{ type: 'function', function: { name: 'exec_shell' } }] });
  return prompt;
}

test('未超限：原样返回，不产生附件', () => {
  const { prompt } = buildPrompt({ messages: [{ role: 'user', content: '你好' }] });
  const plan = planOverflow(prompt, { maxChars: 100_000 });
  assert.equal(plan.prompt, prompt);
  assert.equal(plan.attachment, null);
});

test('超限：较早对话进附件，正文保留最新段落并在预算内', () => {
  const prompt = multiTurnPrompt();
  assert.ok(prompt.length > 10_000);

  const plan = planOverflow(prompt, { maxChars: 10_000 });
  const text = plan.attachment.buffer.toString('utf8');

  assert.ok(plan.prompt.length <= 10_000, `正文应该压到上限内: ${plan.prompt.length}`);
  assert.match(plan.prompt, /## CONTEXT_ATTACHMENT:/);
  assert.match(plan.prompt, /最后一个问题：用一句话总结/);
  // 自带协议提示词永远留在正文
  assert.ok(plan.prompt.includes(SPECIAL_TOKENS_HEADER.trim()));
  assert.ok(!plan.prompt.includes('问题0：'), '最早的问题应该离开正文');
  assert.match(text, /问题0：/);
  assert.match(text, /## User:/);
  assert.match(text, /## Assistant:/);
  assert.match(plan.attachment.name, /^context-[0-9a-f]{8}\.txt$/);
  assert.equal(plan.attachment.mime, 'text/plain');
  assert.ok(plan.attachment.sections > 0);
  assert.equal(plan.attachment.chars, text.length);
});

test('超限：客户端 system 过大时移进附件，协议提示词和最新对话留在正文', () => {
  const { prompt } = buildPrompt({
    messages: [
      { role: 'system', content: 'SYSSTART-' + 's'.repeat(30_000) + '-SYSEND' },
      { role: 'user', content: '你好' },
    ],
    tools: [{ type: 'function', function: { name: 'exec_shell' } }],
  });

  assertBudgetIsWorkable();
  const plan = planOverflow(prompt, { maxChars: TIGHT_BUDGET });
  const text = plan.attachment.buffer.toString('utf8');

  assert.ok(plan.prompt.length <= TIGHT_BUDGET, `正文超限: ${plan.prompt.length} > ${TIGHT_BUDGET}`);
  assert.ok(plan.prompt.includes(SPECIAL_TOKENS_HEADER.trim()), '协议提示词必须留在正文');
  assert.match(plan.prompt, /## CONTEXT_ATTACHMENT:/);
  assert.match(plan.prompt, /## User:\n你好/);
  assert.ok(!plan.prompt.includes('SYSSTART'), '客户端 system 应该进附件');
  assert.match(text, /SYSSTART/);
});

/*
 * 工具声明**永远不挪进附件**。
 *
 * 旧行为是把放不下的工具声明挪进附件（这个用例以前就是这么断言的）。
 * 但那会让模型在正文里看不到 `## Tool_functions:`，只能凭猜拼参数 ——
 * 实测表现为缺必填字段 / 把工具声明当参数，折腾几轮后干脆只回一句正文停摆。
 * 现在改为：放不下就明确报错，让调用方去压缩工具声明。
 */
test('超限：工具声明过大时**不**移进附件，而是明确报错', () => {
  const bigSchema = {
    type: 'function',
    function: {
      name: 'exec_shell',
      description: 'BIGTOOLS-' + 'd'.repeat(30_000) + '-BIGTOOLS',
      parameters: { type: 'object', properties: { command: { type: 'string' } } },
    },
  };
  const { prompt } = buildPrompt({
    messages: [{ role: 'user', content: '你好' }],
    tools: [bigSchema],
  });

  assertBudgetIsWorkable();
  assert.throws(
    () => planOverflow(prompt, { maxChars: TIGHT_BUDGET }),
    (err) => {
      assert.equal(err.status, 413);
      // 报错必须给出可执行的下一步，否则用户只知道"太长了"却不知道怎么办
      assert.match(err.message, /工具声明/);
      assert.match(err.message, /不会被挪进附件/);
      return true;
    },
  );
});

test('超限：放得下的工具声明必须留在正文里（不能既不在正文也不在附件）', () => {
  // 这是历史 bug 的形状：budgetNow() 把 headBlocks 当"留在正文"扣了预算，
  // 但组装 inline 时只拼了 header + 协议提示词，没被挪走的 head 块直接蒸发。
  //
  // 注意：对话必须真的超过 TIGHT_BUDGET，否则 planOverflow 会原样返回，
  // 用例就变成"什么都没测"却照样绿（这个坑实际踩过一次）。
  const toolSchema = {
    type: 'function',
    function: {
      name: 'exec_shell',
      description: 'TOOLMARK-' + 'e'.repeat(500) + '-TOOLMARK',
      parameters: { type: 'object', properties: { command: { type: 'string' } } },
    },
  };
  const messages = [];
  for (let i = 0; i < 6; i += 1) {
    messages.push({ role: 'user', content: long(`问题${i}`, 2000) });
    messages.push({ role: 'assistant', content: long(`回答${i}`, 2000) });
  }
  messages.push({ role: 'user', content: '跑个命令' });

  const { prompt } = buildPrompt({ messages, tools: [toolSchema] });
  assert.ok(prompt.length > TIGHT_BUDGET, `这个用例必须真的触发拆分（prompt ${prompt.length} ≤ ${TIGHT_BUDGET}）`);

  const plan = planOverflow(prompt, { maxChars: TIGHT_BUDGET });
  assert.ok(plan.attachment, '超限后应该产生附件');

  // 工具声明在正文里 —— 模型必须看得到 schema 才能正确调用
  assert.match(plan.prompt, /## Tool_functions:/, '正文里必须有 ## Tool_functions 段');
  assert.ok(plan.prompt.includes('TOOLMARK'), '工具声明的具体内容必须留在正文');

  // 也不该偷偷挪进附件（那样模型读不到 schema）
  const attachmentText = plan.attachment.buffer.toString('utf8');
  assert.ok(!attachmentText.includes('TOOLMARK'), '工具声明不应出现在附件里');

  // 诊断信息要能看出挪走了哪些段
  assert.ok(Array.isArray(plan.attachment.moved), 'attachment.moved 应给出挪走的段');
  assert.ok(
    !plan.attachment.moved.some((m) => m.kind === 'Tool_functions'),
    '挪走清单里绝不能出现 Tool_functions',
  );

  assert.ok(plan.prompt.length <= TIGHT_BUDGET, `正文超限: ${plan.prompt.length} > ${TIGHT_BUDGET}`);
});

test('最后一段自己就超长：保留尾部，前面进附件', () => {
  const { prompt } = buildPrompt({
    messages: [
      { role: 'user', content: '读一个大文件' },
      {
        role: 'assistant',
        content: '',
        tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read_file', arguments: '{}' } }],
      },
      { role: 'tool', tool_call_id: 'c1', name: 'read_file', content: `BIGSTART-${'y'.repeat(30_000)}-BIGEND` },
    ],
    tools: [{ type: 'function', function: { name: 'read_file' } }],
  });

  const plan = planOverflow(prompt, { maxChars: 8000 });
  const text = plan.attachment.buffer.toString('utf8');

  assert.ok(plan.prompt.length <= 8000, `正文超限: ${plan.prompt.length}`);
  assert.ok(!plan.prompt.includes('BIGSTART'), '开头应该在附件里');
  assert.match(plan.prompt, /BIGEND/);
  assert.match(text, /BIGSTART/);
  assert.match(plan.prompt, /continued below/);
});

test('附件超过上限时报错', () => {
  const prompt = multiTurnPrompt(6, 5000);
  assert.throws(() => planOverflow(prompt, { maxChars: 8000, maxAttachmentChars: 5000 }), /MAX_ATTACHMENT_CHARS|超过上限/);
});

test('连协议提示词都放不下时报错', () => {
  const { prompt } = buildPrompt({
    messages: [{ role: 'user', content: 'x'.repeat(20_000) }],
  });
  assert.throws(() => planOverflow(prompt, { maxChars: 1500 }), /无法保留任何对话内容|超过上限/);
});

/*
 * `MAX_PROMPT_CHARS` 的隐性下界（技术债 T2 的残留）。
 *
 * 预算要先扣掉「协议提示词 + reserve + 附件说明」，扣完就没有对话空间了。
 * 以前这个下界只写在文档里：改提示词长度会把它悄悄推高，而把 MAX_PROMPT_CHARS
 * 调到下界以下的表现是「所有请求都 413」，看起来却像是用户自己的上下文太长。
 * 现在由 minimumPromptChars() 派生，index.mjs 启动时比一次并告警。
 */
test('minimumPromptChars：由协议提示词 + reserve + 附件说明派生，不是硬编码', () => {
  const floor = minimumPromptChars();
  assert.ok(
    floor > SPECIAL_TOKENS_HEADER.length + 1024,
    `下界 ${floor} 应大于「协议提示词 + reserve」，否则推导漏了附件说明`,
  );
  // 提示词变长，下界必须跟着变长 —— 写死 6312 就会在下次改提示词时失准
  assert.equal(minimumPromptChars({ protocolChars: SPECIAL_TOKENS_HEADER.length + 100 }), floor + 100);
});

test('低于下界时任何输入都必然 413（这正是启动告警要挡住的情况）', () => {
  const floor = minimumPromptChars();
  const { prompt } = buildPrompt({ messages: [{ role: 'user', content: 'x'.repeat(3000) }] });
  assert.ok(prompt.length > floor, '用例前提：prompt 必须超过下界，否则根本进不了拆分逻辑');
  assert.throws(
    () => planOverflow(prompt, { maxChars: floor - 1 }),
    (err) => {
      assert.equal(err.status, 413);
      return true;
    },
  );
});

test('略高于下界时能正常工作（下界没有被高估）', () => {
  const floor = minimumPromptChars();
  const { prompt } = buildPrompt({ messages: [{ role: 'user', content: 'x'.repeat(6000) }] });
  const plan = planOverflow(prompt, { maxChars: floor + 3000 });
  assert.ok(plan.attachment, '应该正常拆出附件，而不是报错');
  assert.ok(plan.prompt.length <= floor + 3000, `正文超限: ${plan.prompt.length}`);
});
