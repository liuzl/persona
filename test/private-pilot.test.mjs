import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildBlindEvaluation, PERSONA_REPOSITORY_ROOT, samplePrivateCorpus, validatePilotManifest } from "../tools/private-pilot-lib.mjs";

const message = (id, chat, timestamp, text, direction = "incoming") => ({
  message_id: id,
  chat_id: chat,
  timestamp,
  kind: "text",
  direction,
  content: { text },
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
    expect(body).not.toContain("通知全文如下");
    expect(body).not.toContain("不应归到目标名下");
    expect(body).not.toContain("群聊中的用户消息");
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
});
