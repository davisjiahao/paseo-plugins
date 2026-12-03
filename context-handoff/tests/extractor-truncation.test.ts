import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildExtractedContext,
  buildHandoffPrompt,
  findUnclosedCodeFence,
  truncate,
  truncateUtf8Bytes,
  unwrapInitialInstruction,
  type ContextExtractionInput,
  type TimelineEntryLike,
} from "../server/extractor";

function makeInput(overrides: Partial<ContextExtractionInput> = {}): ContextExtractionInput {
  return {
    agentId: "agent-cur",
    role: "subagent",
    parentAgentId: "agent-parent",
    provider: "codex",
    model: "gpt-5.4",
    workspaceId: "ws-1",
    cwd: "/Users/didi/paseo-plugins",
    title: "[rd] 测试任务",
    usedTokens: 205000,
    now: new Date("2026-12-03T11:30:00.000Z"),
    ...overrides,
  };
}

describe("extractor code fence auto-closure & multi-hop unwrap", () => {
  it("detects unclosed ``` and ~~~ fences per CommonMark rules", () => {
    assert.equal(findUnclosedCodeFence("plain text\nno fence"), null);
    assert.equal(findUnclosedCodeFence("```ts\nconst x = 1;\n```"), null);
    assert.equal(findUnclosedCodeFence("   ```ui\n{\"type\":\"card\"}"), "```");
    assert.equal(findUnclosedCodeFence("~~~~markdown\ninner ```\nstill open"), "~~~~");
    assert.equal(findUnclosedCodeFence("````\n```\n````"), null);
    // CommonMark: backtick info string containing backtick is inline code, not a fenced block
    assert.equal(findUnclosedCodeFence("```foo`bar`\nnext line"), null);
  });

  it("auto-closes unclosed ```ui and ~~~ fences in truncate without altering normal or already-closed text", () => {
    const closed = "前言\n```ui\n{\"ok\":true}\n```\n后续文本";
    assert.equal(truncate(closed, 500), closed);

    const longUi = `前置说明\n\`\`\`ui\n${"{\"item\":\"long-payload\"},\n".repeat(40)}\`\`\``;
    const outUi = truncate(longUi, 120);
    assert.ok(outUi.endsWith("\n```\n…(truncated)"), `unexpected tail: ${outUi.slice(-40)}`);
    assert.equal(findUnclosedCodeFence(outUi), null);
    assert.ok(outUi.length <= 120, `length ${outUi.length} > 120`);

    const longTilde = `前置说明\n~~~\n${"line-of-text\n".repeat(30)}~~~`;
    const outTilde = truncate(longTilde, 100);
    assert.ok(outTilde.endsWith("\n~~~\n…(truncated)"));
    assert.equal(findUnclosedCodeFence(outTilde), null);
    assert.ok(outTilde.length <= 100);
  });

  it("auto-closes fences in truncateUtf8Bytes while strictly honoring maxBytes on multibyte Chinese/Emoji text", () => {
    const unclosedMixed = `前缀中文内容🚀\n\`\`\`ui\n${"中文载荷😀12345\n".repeat(30)}\`\`\``;
    for (const maxBytes of [48, 64, 96, 128]) {
      const out = truncateUtf8Bytes(unclosedMixed, maxBytes);
      assert.ok(
        Buffer.byteLength(out, "utf8") <= maxBytes,
        `maxBytes=${maxBytes} exceeded: ${Buffer.byteLength(out, "utf8")}`,
      );
      assert.equal(findUnclosedCodeFence(out), null);
      assert.ok(!out.includes("\uFFFD"), "must not produce replacement character");
    }

    // 使用 "..."/"…" 等非换行开头后缀时，闭合围栏独占一行且总字节严格 <= maxBytes
    const outEllipsis = truncateUtf8Bytes(unclosedMixed, 80, "…");
    assert.ok(Buffer.byteLength(outEllipsis, "utf8") <= 80);
    assert.equal(findUnclosedCodeFence(outEllipsis), null);
    assert.ok(outEllipsis.includes("\n```\n…"));

    // 已闭合且未超限保持原样
    const shortClosed = "```ui\n{\"k\":\"中文\"}\n```";
    assert.equal(truncateUtf8Bytes(shortClosed, 256), shortClosed);
  });

  it("prevents unclosed ```ui in recentMessages from swallowing ## 接力指令 in buildHandoffPrompt", () => {
    const oversizedUiReply = `结果如下：\n\`\`\`ui\n{\n  "type": "table",\n  "rows": [\n${'    {"name": "row-value-long-text"},\n'.repeat(40)}  ]\n}\n\`\`\``;
    const entries: TimelineEntryLike[] = [
      {
        seqStart: 1,
        timestamp: "2026-12-03T11:00:00.000Z",
        item: { type: "user_message", text: "[rd] 请核查系统状态\n\n[PASEO-EFFICIENCY-GUARD] 保持简洁" },
      },
      {
        seqStart: 2,
        timestamp: "2026-12-03T11:20:00.000Z",
        item: { type: "assistant_message", text: oversizedUiReply },
      },
    ];

    const extracted = buildExtractedContext(makeInput(), entries);
    const prompt = buildHandoffPrompt(makeInput(), extracted, "/tmp/handoff.md");

    const relayIdx = prompt.indexOf("## 接力指令");
    assert.ok(relayIdx > 0, "expected ## 接力指令 section");
    const beforeRelay = prompt.slice(0, relayIdx);
    assert.equal(
      findUnclosedCodeFence(beforeRelay),
      null,
      "unclosed fence before ## 接力指令 would swallow remaining sections",
    );
    assert.equal(findUnclosedCodeFence(prompt), null);
    assert.ok(prompt.includes("[PASEO-EFFICIENCY-GUARD] 保持简洁"));
  });

  it("unwraps 3-hop nested handoff prompts down to the true original task goal", () => {
    const trueGoal = [
      "修复 context-handoff 在 0.19.0 的加载崩溃，并验证热重载。",
      "",
      "```markdown",
      "## 代码块内的示例标题不应提前截断",
      "```",
      "",
      "补充说明：保留完整约束。",
    ].join("\n");

    const wrapHop = (hop: number, innerGoal: string, rolePrefix = "[rd]") =>
      [
        `${rolePrefix} 接力任务（自动 Context Handoff）`,
        "",
        `原会话 \`agent-hop-${hop}\`（子 Agent）上下文用量已达 205,000 tokens，已自动切换至本新会话继续推进。`,
        `- 原会话标题: \`[Handoff] ${rolePrefix} 测试任务\``,
        `- 工作目录: \`/Users/didi/paseo-plugins\``,
        `- 完整脱敏上下文归档: \`/tmp/hop-${hop}.md\`（如需回溯历史细节请按需分段读取该文件，无需从头重复探索）`,
        "",
        "## 原始任务目标",
        innerGoal,
        "",
        "## 当前进度（Todo）",
        `- [x] hop-${hop} step`,
        "",
        "## 接力指令",
        `请基于以上进度与归档记录 \`/tmp/hop-${hop}.md\` 直接继续完成尚未收尾的工作。`,
        "",
        "[PASEO-EFFICIENCY-GUARD] 仅限分配范围，禁二次派发。",
      ].join("\n");

    const hop1 = wrapHop(1, trueGoal, "[Handoff] [rd]");
    const hop2 = wrapHop(2, hop1, "[rd]");
    const hop3 = wrapHop(3, hop2, "[rd]");

    assert.equal(unwrapInitialInstruction(hop3), trueGoal);

    // 非接力 Prompt 与不含 ## 原始任务目标 的文本保持原样
    const plain = "  普通用户指令：请检查单测  ";
    assert.equal(unwrapInitialInstruction(plain), plain);
    const missingSection = "[rd] 接力任务（自动 Context Handoff）\n\n## 当前进度（Todo）\n- [ ] a";
    assert.equal(unwrapInitialInstruction(missingSection), missingSection);

    // 经 buildExtractedContext & buildHandoffPrompt 后仅保留真实原始目标，不出现多层嵌套
    const headEntries: TimelineEntryLike[] = [
      {
        seqStart: 1,
        timestamp: "2026-12-03T11:25:00.000Z",
        item: { type: "user_message", text: hop3 },
      },
    ];
    const tailEntries: TimelineEntryLike[] = [
      {
        seqStart: 50,
        timestamp: "2026-12-03T11:28:00.000Z",
        item: { type: "user_message", text: "请继续执行验证" },
      },
      {
        seqStart: 51,
        timestamp: "2026-12-03T11:29:00.000Z",
        item: { type: "assistant_message", text: "正在运行回归测试。" },
      },
    ];
    const extracted = buildExtractedContext(makeInput({ title: "[Handoff] [rd] 测试任务" }), tailEntries, headEntries);
    assert.equal(extracted.initialInstruction, trueGoal);
    assert.equal(extracted.rolePrefix, "[rd]");
    assert.equal(extracted.efficiencyGuardBlock, "[PASEO-EFFICIENCY-GUARD] 仅限分配范围，禁二次派发。");

    const prompt = buildHandoffPrompt(makeInput(), extracted, "/tmp/hop-4.md");
    const headerMatches = prompt.match(/接力任务（自动 Context Handoff）/g) ?? [];
    assert.equal(headerMatches.length, 1, "must only contain a single top-level handoff header");
    assert.ok(prompt.includes(trueGoal));
    const goalSectionMatch = prompt.match(/## 原始任务目标\n([\s\S]*?)\n\n## /);
    assert.ok(goalSectionMatch && !goalSectionMatch[1]!.includes("接力任务（自动 Context Handoff）"));
  });
});
