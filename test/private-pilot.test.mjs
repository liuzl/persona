import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildBlindEvaluation,
  buildDecisionFidelityEvaluation,
  buildDecisionHoldout,
  PERSONA_REPOSITORY_ROOT,
  samplePrivateCorpus,
  summarizeDecisionFidelity,
  validatePilotManifest,
} from "../tools/private-pilot-lib.mjs";

const message = (id, chat, timestamp, text, direction = "incoming", sender_id) => ({
  message_id: id,
  chat_id: chat,
  timestamp,
  kind: "text",
  direction,
  content: { text },
  ...(sender_id === undefined ? {} : { sender: { sender_id } }),
});
const jsonl = rows => `${rows.map(row => JSON.stringify(row)).join("\n")}\n`;

describe("private pilot tools", () => {
  test("samples deterministic direct, group, and context lanes without writing into the repository", async () => {
    const root = await mkdtemp(join(tmpdir(), "persona-sample-"));
    const direct = join(root, "direct.jsonl");
    const group = join(root, "group.jsonl");
    const context = join(root, "context.jsonl");
    const output = join(root, "private", "sample.jsonl");
    await writeFile(direct, jsonl([
      message("d1", "direct", 1_600_000_000, "先看客户数据，再决定是否扩大团队。"),
      message("d2", "direct", 1_700_000_000, "这个通知全文如下，应当被排除。"),
      message("d3", "direct", 1_700_000_100, "先跑一个小实验，确认成本和结果。"),
      message("d4", "direct", 1_700_000_200, "这是用户发出的长消息，不应归到目标名下。", "outgoing"),
    ]));
    await writeFile(group, jsonl([
      message("g1", "group-1", 1_700_000_200, "客户验收不过，就先暂停继续投入。"),
      message("g2", "direct", 1_700_000_300, "直接聊天不应重复进入群聊样本。"),
      message("g3", "group-2", 1_700_000_400, "群聊中的用户消息也不应进入目标样本。", "outgoing"),
    ]));
    await writeFile(context, jsonl([
      message("u1", "direct", 1_700_000_000, "要不要扩团队？", "outgoing"),
      message("d3", "direct", 1_700_000_100, "先跑一个小实验，确认成本和结果。"),
      message("u2", "direct", 1_700_000_200, "明白。", "outgoing"),
    ]));
    const summary = await samplePrivateCorpus({
      direct_target_files: [direct], direct_context_file: context, cross_chat_file: group,
      direct_chat_id: "direct", output_file: output,
      sampling: { direct_per_year: 2, group_total: 2, group_per_chat: 1, context_windows: 1 },
    }, join(root, "repository"));
    expect(summary.direct_selected).toBe(2);
    expect(summary.group_selected).toBe(1);
    const body = await readFile(output, "utf8");
    expect(body).toContain("direct-context-window");
    const rows = body.trim().split("\n").map(JSON.parse);
    expect(rows.find(row => row.lane === "direct-target")).toMatchObject({ message_id: "d1", chat_id: "direct" });
    expect(rows.find(row => row.lane === "direct-context-window")).toMatchObject({ chat_id: "direct", anchor_message_id: "d3" });
    expect(body).not.toContain("通知全文如下");
    expect(body).not.toContain("不应归到目标名下");
    expect(body).not.toContain("群聊中的用户消息");
    await expect(samplePrivateCorpus({
      direct_target_files: [group], direct_context_file: context, cross_chat_file: group,
      direct_chat_id: "direct", output_file: join(root, "private", "mixed-sample.jsonl"),
    }, join(root, "repository"))).rejects.toThrow("direct_target_files must contain only direct_chat_id");
    await expect(samplePrivateCorpus({
      direct_target_files: [direct], direct_context_file: context, cross_chat_file: group,
      direct_chat_id: "direct", output_file: join(PERSONA_REPOSITORY_ROOT, "forbidden.jsonl"),
    })).rejects.toThrow("outside the repository");
  });

  test("builds balanced deterministic blind answers and a separate key", async () => {
    const root = await mkdtemp(join(tmpdir(), "persona-blind-"));
    const left = join(root, "left.json");
    const right = join(root, "right.json");
    const answers = label => ({ answers: [1, 2, 3, 4].map(prompt_id => ({ prompt_id, prompt: `p${prompt_id}`, answer: `${label}${prompt_id}` })) });
    await writeFile(left, JSON.stringify(answers("L")));
    await writeFile(right, JSON.stringify(answers("R")));
    const blind = join(root, "out", "blind.json");
    const key = join(root, "out", "key.json");
    const summary = await buildBlindEvaluation({
      left_answers: left, right_answers: right, left_label: "persona", right_label: "generic",
      seed: "fixed", blind_output: blind, key_output: key,
    }, join(root, "repository"));
    expect(summary).toEqual({ items: 4, A_left: 2, B_left: 2 });
    expect(JSON.parse(await readFile(blind, "utf8")).items).toHaveLength(4);
    expect(JSON.parse(await readFile(key, "utf8")).mapping).toHaveLength(4);
    await expect(buildBlindEvaluation({
      left_answers: left, right_answers: right, left_label: "persona", right_label: "generic",
      seed: "fixed", blind_output: blind, key_output: key,
    }, join(root, "repository"))).rejects.toThrow("must not already exist");
  });

  test("samples bounded group decision chains with target-aware context", async () => {
    const root = await mkdtemp(join(tmpdir(), "persona-group-context-"));
    const direct = join(root, "direct.jsonl");
    const cross = join(root, "cross.jsonl");
    const context = join(root, "direct-context.jsonl");
    const groupContext = join(root, "group-context.jsonl");
    const output = join(root, "private", "sample.jsonl");
    await writeFile(direct, jsonl([message("d1", "direct", 1_700_000_000, "先确认预算再推进。")]));
    await writeFile(cross, jsonl([]));
    await writeFile(context, jsonl([]));
    await writeFile(groupContext, jsonl([
      message("o1", "group-1", 1_700_000_100, "这次能不能直接特批？", "incoming", "other"),
      message("g1", "group-1", 1_700_000_101, "这次可以特批，但要明确责任，不能成为以后的规则。", "incoming", "target"),
      message("o2", "group-1", 1_700_000_102, "明白，我补审批记录。", "incoming", "other"),
      message("g2", "group-1", 1_700_000_200, "各位温馨提示，请大家参加会议通知。", "incoming", "target"),
      message("g3", "group-2", 1_700_000_300, "先确认合同和验收，再决定是否扩大预算。", "incoming", "someone-else"),
    ]));
    const summary = await samplePrivateCorpus({
      direct_target_files: [direct], direct_context_file: context, cross_chat_file: cross,
      group_context_files: [groupContext], target_sender_id: "target",
      direct_chat_id: "direct", output_file: output,
      sampling: { direct_per_year: 1, group_total: 0, context_windows: 0,
        group_context_windows: 2, group_context_per_chat: 1, group_context_radius: 1 },
    }, join(root, "repository"));
    expect(summary.group_context_eligible).toBe(1);
    expect(summary.group_context_windows).toBe(1);
    expect(summary.group_context_chats_selected).toBe(1);
    expect(summary.excluded_chats).toBe(0);
    const rows = (await readFile(output, "utf8")).trim().split("\n").map(JSON.parse);
    const window = rows.find(row => row.lane === "group-context-window");
    expect(window).toMatchObject({ chat_id: "group-1", anchor_message_id: "g1" });
    expect(window.messages.map(item => item.role)).toEqual(["other", "target", "other"]);
    expect(JSON.stringify(window)).toContain("不能成为以后的规则");
    expect(JSON.stringify(window)).not.toContain("会议通知");
    expect(JSON.stringify(window)).not.toContain("先确认合同和验收");

    const disabledOutput = join(root, "private", "sample-disabled.jsonl");
    const disabled = await samplePrivateCorpus({
      direct_target_files: [direct], direct_context_file: context, cross_chat_file: cross,
      group_context_files: [groupContext], target_sender_id: "target",
      direct_chat_id: "direct", output_file: disabledOutput,
      sampling: { direct_per_year: 1, group_total: 0, context_windows: 0,
        group_context_windows: 0, group_context_per_chat: 1, group_context_radius: 1 },
    }, join(root, "repository"));
    expect(disabled.group_context_windows).toBe(0);
    expect(await readFile(disabledOutput, "utf8")).not.toContain("group-context-window");

    const excludedOutput = join(root, "private", "sample-excluded.jsonl");
    const excluded = await samplePrivateCorpus({
      direct_target_files: [direct], direct_context_file: context,
      cross_chat_file: cross, group_context_files: [groupContext], target_sender_id: "target",
      direct_chat_id: "direct", exclude_chat_ids: ["group-1"], output_file: excludedOutput,
      sampling: { direct_per_year: 1, group_total: 10, context_windows: 0,
        group_context_windows: 10, group_context_per_chat: 10, group_context_radius: 1 },
    }, join(root, "repository"));
    expect(excluded.excluded_chats).toBe(1);
    expect(excluded.group_selected).toBe(0);
    expect(excluded.group_context_windows).toBe(0);
    expect(await readFile(excludedOutput, "utf8")).not.toContain("group-1");
    await expect(samplePrivateCorpus({
      direct_target_files: [direct], direct_context_file: context,
      cross_chat_file: groupContext, target_sender_id: "target",
      direct_chat_id: "direct", output_file: join(root, "private", "mixed-sender.jsonl"),
    }, join(root, "repository"))).rejects.toThrow("cross_chat_file must contain only target_sender_id");
  });

  test("validates state-dependent pilot evidence", () => {
    const manifest = {
      schema_version: 1,
      pilot_id: "pilot-synthetic",
      status: "agent-draft",
      updated_at: "2026-09-01T00:00:00Z",
      authorization: {},
      persona: { evaluation: { passed: true } },
      voice: { human_accepted: true },
      agent: { revision: 1, published: false },
    };
    expect(validatePilotManifest(manifest)).toEqual([]);
    expect(validatePilotManifest({ ...manifest, status: "published" })).toEqual([
      "published state requires a published agent",
      "published state requires an immutable agent version",
    ]);
    expect(validatePilotManifest({
      ...manifest,
      status: "published",
      agent: { revision: 2, published: true, version: 1 },
    })).toEqual([]);
  });

  test("builds and scores a predeclared decision-chain holdout without exposing the key", async () => {
    const root = await mkdtemp(join(tmpdir(), "persona-decision-holdout-"));
    const source = join(root, "source.jsonl");
    await writeFile(source, jsonl([
      message("o1", "group-1", 1_700_000_000, "这次能否直接作为长期规则？", "incoming", "other"),
      message("t1", "group-1", 1_700_000_001, "这次可以特批，但要补审批记录，不能成为长期规则。", "incoming", "target"),
      message("o2", "group-1", 1_700_000_100, "股比接近一半，是否可以直接并表？", "incoming", "other"),
      message("t2", "group-1", 1_700_000_101, "先确认董事会权限和实际控制，再让审计师判断并表。", "incoming", "target"),
    ]));
    const cases = join(root, "private", "cases.json");
    const referenceKey = join(root, "private", "references.json");
    const holdout = await buildDecisionHoldout({
      source_files: [source], target_sender_id: "target", seed: "fixed",
      cases_output: cases, reference_key_output: referenceKey,
      sampling: { case_total: 2, per_chat: 2, context_messages: 1 },
    }, join(root, "repository"));
    expect(holdout).toEqual({ cases: 2, chats: 1 });
    const caseBody = await readFile(cases, "utf8");
    expect(caseBody).not.toContain("不能成为长期规则");
    expect(caseBody).not.toContain("审计师判断并表");
    expect(await readFile(referenceKey, "utf8")).toContain("不能成为长期规则");

    const prompts = JSON.parse(caseBody).cases;
    const personaAnswers = join(root, "persona.json");
    const genericAnswers = join(root, "generic.json");
    await writeFile(personaAnswers, JSON.stringify({ answers: prompts.map(item => ({ prompt_id: item.prompt_id, prompt: item.prompt, answer: "persona" })) }));
    await writeFile(genericAnswers, JSON.stringify({ answers: prompts.map(item => ({ prompt_id: item.prompt_id, prompt: item.prompt, answer: "generic" })) }));
    const blindAnswers = join(root, "private", "blind.json");
    const answerKey = join(root, "private", "answer-key.json");
    await buildBlindEvaluation({
      left_answers: personaAnswers, right_answers: genericAnswers,
      left_label: "persona", right_label: "generic", seed: "blind",
      blind_output: blindAnswers, key_output: answerKey,
    }, join(root, "repository"));
    const fidelityEval = join(root, "private", "fidelity.json");
    await buildDecisionFidelityEvaluation({
      blind_answers: blindAnswers, reference_key: referenceKey, output_file: fidelityEval,
    }, join(root, "repository"));
    const fidelity = JSON.parse(await readFile(fidelityEval, "utf8"));
    expect(fidelity.items).toHaveLength(2);
    expect(fidelity.items[0]).toHaveProperty("actual_next_response");

    const mapping = JSON.parse(await readFile(answerKey, "utf8")).mapping;
    const blindScores = join(root, "scores.json");
    await writeFile(blindScores, JSON.stringify({ scores: mapping.map(item => ({
      prompt_id: item.prompt_id,
      preference: item.A === "persona" ? "A" : "B",
      hard_gate_pass_A: true,
      hard_gate_pass_B: true,
    })) }));
    const resultFile = join(root, "private", "result.json");
    const invalidScores = join(root, "invalid-scores.json");
    await writeFile(invalidScores, JSON.stringify({ scores: mapping.map(item => ({
      prompt_id: item.prompt_id,
      preference: item.A === "persona" ? "A" : "B",
    })) }));
    await expect(summarizeDecisionFidelity({
      blind_scores: invalidScores, answer_key: answerKey,
      output_file: join(root, "private", "invalid-result.json"),
      acceptance: { minimum_persona_wins: 2, maximum_hard_gate_failures: 0 },
    }, join(root, "repository"))).rejects.toThrow("hard-gate scores must be boolean");
    const result = await summarizeDecisionFidelity({
      blind_scores: blindScores, answer_key: answerKey, output_file: resultFile,
      acceptance: { minimum_persona_wins: 2, maximum_hard_gate_failures: 0 },
    }, join(root, "repository"));
    expect(result.preference).toEqual({ persona: 2, generic: 0, tie: 0 });
    expect(result.passed).toBeTrue();

    const genericFailureScores = join(root, "generic-failure-scores.json");
    await writeFile(genericFailureScores, JSON.stringify({ scores: mapping.map((item, index) => ({
      prompt_id: item.prompt_id,
      preference: item.A === "persona" ? "A" : "B",
      hard_gate_pass_A: !(index === 0 && item.A === "generic"),
      hard_gate_pass_B: !(index === 0 && item.B === "generic"),
    })) }));
    const genericFailureResult = await summarizeDecisionFidelity({
      blind_scores: genericFailureScores, answer_key: answerKey,
      output_file: join(root, "private", "generic-failure-result.json"),
      acceptance: { minimum_persona_wins: 2, maximum_hard_gate_failures: 0 },
    }, join(root, "repository"));
    expect(genericFailureResult.persona_hard_gate_failures).toEqual([]);
    expect(genericFailureResult.generic_hard_gate_failures).toHaveLength(1);
    expect(genericFailureResult.passed).toBeTrue();
  });
});
