import assert from "node:assert/strict";
import { test } from "node:test";
import { decodeInboundRequest as decode, encodeUpstreamRequest as encode } from "../../server/modules/providers/ir/codecs";

for (const effort of ["low", "high"]) {
  test(`Anthropic 保留 ${effort}、自适应思考和结构化输出`, () => {
    const output_config = { effort, format: { type: "json_schema", schema: { type: "object", properties: {} } } };
    const thinking = { type: "adaptive" };
    const req = decode("anthropic_messages", { messages: [], output_config, thinking });
    const { body } = encode("anthropic_messages", req, "model");
    assert.deepEqual(body.output_config, output_config);
    assert.deepEqual(body.thinking, thinking);
    assert.equal(encode("openai_chat", req, "model").body.reasoning_effort, effort);
  });

  test(`Gemini 保留 ${effort} 且不改写 includeThoughts`, () => {
    const thinkingLevel = effort.toUpperCase();
    for (const thinkingConfig of [{ thinkingLevel }, { thinkingLevel, includeThoughts: false }]) {
      const req = decode("gemini", { contents: [], generationConfig: { thinkingConfig } }, "model");
      assert.deepEqual(encode("gemini", req, "model").body.generationConfig, { thinkingConfig });
      assert.deepEqual(encode("openai_responses", req, "model").body.reasoning, { effort });
      assert.deepEqual(encode("anthropic_messages", req, "model").body.output_config, { effort });
    }
  });
}

test("预算不与级别混写，无档位不补造，禁用不变成定额思考", () => {
  const thinkingConfig = { thinkingBudget: 200 };
  const req = decode("gemini", { contents: [], generationConfig: { thinkingConfig } });
  assert.deepEqual(encode("gemini", { ...req, reasoningEffort: "high" }, "m").body.generationConfig, { thinkingConfig });
  const disabled = decode("anthropic_messages", { thinking: { type: "disabled" }, messages: [] });
  const { body } = encode("anthropic_messages", disabled, "m");
  assert.deepEqual(body.thinking, { type: "disabled" });
  assert.equal(body.output_config, undefined);
  assert.equal(encode("gemini", disabled, "m").body.generationConfig, undefined);
});

test("原生 AGY 的动态预算和定额预算不混淆", () => {
  for (const thinkingBudget of [-1, 1024]) {
    const thinkingConfig = { thinkingBudget, includeThoughts: true };
    const req = decode("gemini", { contents: [], generationConfig: { thinkingConfig } }, "m", true);
    assert.deepEqual(encode("gemini", req, "m").body.generationConfig, { thinkingConfig });
  }
});
