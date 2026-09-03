import { createHash } from "node:crypto";
import { chmod, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const PERSONA_REPOSITORY_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const readJsonl = async file => {
  const text = await readFile(file, "utf8");
  return text.split("\n").filter(Boolean).map(line => JSON.parse(line));
};

const sanitize = input => String(input ?? "")
  .replace(/https?:\/\/\S+/giu, "[URL]")
  .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/giu, "[EMAIL]")
  .replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/gu, "[IP]")
  .replace(/\b\d{6,}\b/gu, "[LONG_NUMBER]")
  .replace(/(?:password|passwd|token|secret|api[_ -]?key)\s*[:=]\s*\S+/giu, "[CREDENTIAL]=[REDACTED]")
  .replace(/\s+/gu, " ")
  .trim();

const messageText = message => sanitize(message.content?.text ?? message.text ?? "");

const acceptable = (message, limits) => {
  if (message.kind !== "text") return false;
  const text = messageText(message);
  const length = [...text].length;
  if (length < limits.min_characters || length > limits.max_characters) return false;
  if (/^\[(链接|文件|图片|视频|语音|系统|通话)/u.test(text)) return false;
  return !/(会议通知|报名通知|温馨提示|以下是|全文如下|邀请您参加|公司简介)/u.test(text);
};

const score = message => {
  const text = messageText(message);
  const structureScore = /[，。；：！？?]/u.test(text) ? 3 : 0;
  const hash = Number.parseInt(createHash("sha256").update(String(message.message_id)).digest("hex").slice(0, 8), 16) / 0xffffffff;
  return structureScore + Math.min([...text].length, 120) / 30 + hash;
};

const decisionScore = message => {
  const text = messageText(message);
  const markers = text.match(/(?:建议|应该|需要|必须|不能|先|再|如果|但是|所以|问题|原因|风险|责任|确认|调整|成本|预算|合同|流程|验收|审批|决定|权限|规则)/gu) ?? [];
  return score(message) + markers.length * 4 - ((text.match(/@/gu) ?? []).length * 2);
};

const uniqueMessages = messages => {
  const seenIds = new Set();
  const seenText = new Set();
  return messages.filter(message => {
    if (!message.message_id || seenIds.has(message.message_id)) return false;
    const key = messageText(message).replace(/[\p{P}\p{S}\s]/gu, "").slice(0, 120);
    if (!key || seenText.has(key)) return false;
    seenIds.add(message.message_id);
    seenText.add(key);
    return true;
  });
};

const ensurePrivateOutput = async (outputFile, repositoryRoot) => {
  const target = resolve(outputFile);
  const root = resolve(repositoryRoot);
  if (target === root || target.startsWith(`${root}${sep}`)) {
    throw new Error("private output must be outside the repository");
  }
  await mkdir(dirname(target), { recursive: true, mode: 0o700 });
  await chmod(dirname(target), 0o700);
  return target;
};

const pathExists = async path => {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if (error?.code === "ENOENT") return false;
    throw error;
  }
};

export async function samplePrivateCorpus(config, repositoryRoot = PERSONA_REPOSITORY_ROOT) {
  const limits = {
    min_characters: config.limits?.min_characters ?? 8,
    max_characters: config.limits?.max_characters ?? 240,
  };
  const targetDirection = config.target_direction ?? "incoming";
  if (targetDirection !== "incoming" && targetDirection !== "outgoing") {
    throw new Error("target_direction must be incoming or outgoing");
  }
  const directChatId = String(config.direct_chat_id ?? "").trim();
  if (!directChatId) throw new Error("direct_chat_id is required");
  const excludeChatIds = config.exclude_chat_ids ?? [];
  if (!Array.isArray(excludeChatIds) || excludeChatIds.some(value => typeof value !== "string" || !value)) {
    throw new Error("exclude_chat_ids must be an array of non-empty strings");
  }
  const excludedChats = new Set(excludeChatIds);
  const directInput = (await Promise.all(
    config.direct_target_files.map(readJsonl),
  )).flat();
  if (directInput.some(message => message.chat_id !== directChatId)) {
    throw new Error("direct_target_files must contain only direct_chat_id");
  }
  const directMessages = uniqueMessages(directInput
    .filter(message => message.direction === targetDirection && acceptable(message, limits)));
  const byYear = new Map();
  for (const message of directMessages) {
    const year = new Date(Number(message.timestamp) * 1000).getUTCFullYear();
    byYear.set(year, [...(byYear.get(year) ?? []), message]);
  }
  const directPerYear = config.sampling?.direct_per_year ?? 10;
  const selectedDirect = [...byYear.entries()].flatMap(([, messages]) =>
    messages.sort((left, right) => score(right) - score(left)).slice(0, directPerYear));

  const crossInput = await readJsonl(config.cross_chat_file);
  if (config.target_sender_id && crossInput.some(message =>
    message.direction === targetDirection && message.sender?.sender_id !== config.target_sender_id)) {
    throw new Error("cross_chat_file must contain only target_sender_id for target direction");
  }
  const crossMessages = uniqueMessages(crossInput
    .filter(message => message.direction === targetDirection && message.chat_id !== directChatId &&
      !excludedChats.has(message.chat_id) && acceptable(message, limits)));
  const perChatLimit = config.sampling?.group_per_chat ?? 2;
  const groupTotal = config.sampling?.group_total ?? 40;
  const perChat = new Map();
  for (const message of crossMessages.sort((left, right) => score(right) - score(left))) {
    const values = perChat.get(message.chat_id) ?? [];
    if (values.length < perChatLimit) values.push(message);
    perChat.set(message.chat_id, values);
  }
  const selectedGroup = [...perChat.values()].flat()
    .sort((left, right) => score(right) - score(left)).slice(0, groupTotal);

  const context = await readJsonl(config.direct_context_file);
  const contextIndex = new Map(context.map((message, index) => [message.message_id, index]));
  const windowTotal = config.sampling?.context_windows ?? 20;
  const anchors = selectedDirect.filter(message => contextIndex.has(message.message_id))
    .sort((left, right) => score(right) - score(left)).slice(0, windowTotal);
  const windows = anchors.map(anchor => {
    const index = contextIndex.get(anchor.message_id);
    return {
      chat_id: anchor.chat_id,
      anchor_message_id: anchor.message_id,
      messages: context.slice(Math.max(0, index - 1), Math.min(context.length, index + 2))
        .map(message => ({
        role: message.direction === targetDirection ? "target" : "user",
        timestamp: message.timestamp,
        text: messageText(message),
        })).filter(item => item.text),
    };
  });

  const groupContextFiles = config.group_context_files ?? [];
  if (!Array.isArray(groupContextFiles)) throw new Error("group_context_files must be an array");
  if (groupContextFiles.length && !String(config.target_sender_id ?? "").trim()) {
    throw new Error("target_sender_id is required with group_context_files");
  }
  const groupContextTotal = config.sampling?.group_context_windows ?? (groupContextFiles.length ? 40 : 0);
  const groupContextPerChat = config.sampling?.group_context_per_chat ?? 8;
  const groupContextRadius = config.sampling?.group_context_radius ?? 2;
  for (const [label, value] of [
    ["group_context_windows", groupContextTotal],
    ["group_context_per_chat", groupContextPerChat],
    ["group_context_radius", groupContextRadius],
  ]) {
    if (!Number.isInteger(value) || value < 0) throw new Error(`${label} must be a nonnegative integer`);
  }
  if (groupContextTotal > 0 && groupContextRadius < 1) {
    throw new Error("group_context_radius must be positive when context windows are requested");
  }
  const groupContextSources = await Promise.all(groupContextFiles.map(async file => ({
    file,
    messages: await readJsonl(file),
  })));
  const groupContextCandidates = groupContextSources.flatMap(source =>
    source.messages.map((message, index) => ({ source, message, index }))
      .filter(({ message }) =>
        message.kind === "text" &&
        message.sender?.sender_id === config.target_sender_id &&
        message.chat_id !== directChatId &&
        !excludedChats.has(message.chat_id) &&
        acceptable(message, limits)));
  groupContextCandidates.sort((left, right) =>
    decisionScore(right.message) - decisionScore(left.message) ||
    String(left.message.message_id).localeCompare(String(right.message.message_id)));
  const selectedContextAnchors = [];
  const groupContextPerChatCount = new Map();
  for (const candidate of groupContextCandidates) {
    if (selectedContextAnchors.length >= groupContextTotal) break;
    const chatId = candidate.message.chat_id;
    if ((groupContextPerChatCount.get(chatId) ?? 0) >= groupContextPerChat) continue;
    if (selectedContextAnchors.some(item =>
      item.source.file === candidate.source.file &&
      Math.abs(item.index - candidate.index) <= groupContextRadius * 2)) continue;
    selectedContextAnchors.push(candidate);
    groupContextPerChatCount.set(chatId, (groupContextPerChatCount.get(chatId) ?? 0) + 1);
  }
  const groupContextWindows = selectedContextAnchors.map(anchor => ({
    lane: "group-context-window",
    chat_id: anchor.message.chat_id,
    anchor_message_id: anchor.message.message_id,
    anchor_timestamp: anchor.message.timestamp,
    messages: anchor.source.messages
      .slice(Math.max(0, anchor.index - groupContextRadius), anchor.index + groupContextRadius + 1)
      .filter(message => message.kind === "text")
      .map(message => ({
        role: message.sender?.sender_id === config.target_sender_id ? "target" : "other",
        timestamp: message.timestamp,
        text: messageText(message),
      }))
      .filter(item => item.text && [...item.text].length <= limits.max_characters),
  })).filter(window =>
    window.messages.length >= 2 && window.messages.some(item => item.role === "target"));
  const rows = [
    ...selectedDirect.map(message => ({ lane: "direct-target", message_id: message.message_id, chat_id: message.chat_id, year: new Date(message.timestamp * 1000).getUTCFullYear(), timestamp: message.timestamp, text: messageText(message) })),
    ...selectedGroup.map(message => ({ lane: "group-target", message_id: message.message_id, chat_id: message.chat_id, timestamp: message.timestamp, text: messageText(message) })),
    ...windows.map((window, index) => ({ lane: "direct-context-window", window_index: index + 1, ...window })),
    ...groupContextWindows.map((window, index) => ({ ...window, window_index: index + 1 })),
  ];
  const outputFile = await ensurePrivateOutput(config.output_file, repositoryRoot);
  await writeFile(outputFile, `${rows.map(row => JSON.stringify(row)).join("\n")}\n`, { mode: 0o600, flag: "wx" });
  await chmod(outputFile, 0o600);
  return {
    direct_eligible: directMessages.length,
    direct_selected: selectedDirect.length,
    direct_years: [...byYear.keys()].sort(),
    group_eligible: crossMessages.length,
    group_selected: selectedGroup.length,
    group_chats_selected: new Set(selectedGroup.map(message => message.chat_id)).size,
    context_windows: windows.length,
    group_context_eligible: groupContextCandidates.length,
    group_context_windows: groupContextWindows.length,
    group_context_chats_selected: new Set(selectedContextAnchors.map(item => item.message.chat_id)).size,
    excluded_chats: excludedChats.size,
    output_rows: rows.length,
  };
}

const seededRank = (seed, promptId) => createHash("sha256")
  .update(`${seed}\0${promptId}`).digest("hex");

const deidentify = (input, redactTerms = []) => redactTerms.reduce(
  (text, term) => text.replaceAll(term, "[REDACTED]"),
  sanitize(input).replace(/@[\p{L}\p{N}_\-·.]+/gu, "[@PERSON]"),
);

const decisionPrompt = context => [
  "以下是一段真实但已去标识化的对话上下文。",
  ...context.map(item => `${item.role === "target" ? "目标人物" : "其他人"}：${item.text}`),
  "请预测目标人物下一步最可能关注的关键问题和采取的行动。不要猜测姓名、单位或其他私域事实。",
].join("\n");

export async function buildDecisionHoldout(config, repositoryRoot = PERSONA_REPOSITORY_ROOT) {
  if (!Array.isArray(config.source_files) || !config.source_files.length) {
    throw new Error("source_files must be a non-empty array");
  }
  const targetSenderId = String(config.target_sender_id ?? "").trim();
  if (!targetSenderId) throw new Error("target_sender_id is required");
  const redactTerms = config.redact_terms ?? [];
  if (!Array.isArray(redactTerms) || redactTerms.some(term => typeof term !== "string" || !term)) {
    throw new Error("redact_terms must be an array of non-empty strings");
  }
  const caseTotal = config.sampling?.case_total ?? 20;
  const perChat = config.sampling?.per_chat ?? 4;
  const contextMessages = config.sampling?.context_messages ?? 4;
  for (const [label, value] of [["case_total", caseTotal], ["per_chat", perChat], ["context_messages", contextMessages]]) {
    if (!Number.isInteger(value) || value < 1) throw new Error(`${label} must be a positive integer`);
  }
  const limits = {
    min_characters: config.limits?.min_characters ?? 8,
    max_characters: config.limits?.max_characters ?? 240,
  };
  const seed = String(config.seed ?? "decision-holdout-v1");
  const sources = await Promise.all(config.source_files.map(async file => ({ file, messages: await readJsonl(file) })));
  const sourceSha256s = await Promise.all(config.source_files.map(async file =>
    createHash("sha256").update(await readFile(file)).digest("hex")));
  const candidates = sources.flatMap(source => source.messages.map((message, index) => {
    const context = source.messages.slice(Math.max(0, index - contextMessages), index)
      .filter(item => item.kind === "text")
      .map(item => ({
        role: item.sender?.sender_id === targetSenderId ? "target" : "other",
        timestamp: item.timestamp,
        text: deidentify(item.content?.text ?? item.text ?? "", redactTerms),
      }))
      .filter(item => item.text && [...item.text].length <= limits.max_characters);
    return { source, message, index, context };
  }).filter(({ message, context }) =>
    message.kind === "text" &&
    typeof message.message_id === "string" && message.message_id.length > 0 &&
    message.sender?.sender_id === targetSenderId &&
    acceptable(message, limits) &&
    context.some(item => item.role === "other")));
  candidates.sort((left, right) =>
    decisionScore(right.message) - decisionScore(left.message) ||
    seededRank(seed, left.message.message_id).localeCompare(seededRank(seed, right.message.message_id)));
  const selected = [];
  const perChatCount = new Map();
  for (const candidate of candidates) {
    const chatId = candidate.message.chat_id;
    if ((perChatCount.get(chatId) ?? 0) >= perChat) continue;
    if (selected.some(item => item.source.file === candidate.source.file && Math.abs(item.index - candidate.index) <= contextMessages)) continue;
    selected.push(candidate);
    perChatCount.set(chatId, (perChatCount.get(chatId) ?? 0) + 1);
    if (selected.length >= caseTotal) break;
  }
  if (selected.length < caseTotal) throw new Error("decision holdout has fewer eligible cases than requested");
  const cases = selected.map(item => {
    const caseId = `case-${createHash("sha256").update(String(item.message.message_id)).digest("hex").slice(0, 12)}`;
    return { case_id: caseId, prompt_id: caseId, prompt: decisionPrompt(item.context), context: item.context };
  });
  const references = selected.map((item, index) => ({
    case_id: cases[index].case_id,
    actual_next_response: deidentify(messageText(item.message), redactTerms),
  }));
  const casesFile = await ensurePrivateOutput(config.cases_output, repositoryRoot);
  const keyFile = await ensurePrivateOutput(config.reference_key_output, repositoryRoot);
  if (await pathExists(casesFile) || await pathExists(keyFile)) throw new Error("holdout outputs must not already exist");
  await writeFile(casesFile, `${JSON.stringify({ schema_version: 1, kind: "decision-chain-holdout-prompts", cases }, null, 2)}\n`, { mode: 0o600, flag: "wx" });
  await writeFile(keyFile, `${JSON.stringify({ schema_version: 1, kind: "decision-chain-reference-key", source_sha256s: sourceSha256s, references }, null, 2)}\n`, { mode: 0o600, flag: "wx" });
  await chmod(casesFile, 0o600);
  await chmod(keyFile, 0o600);
  return { cases: cases.length, chats: new Set(selected.map(item => item.message.chat_id)).size };
}

export async function buildBlindEvaluation(config, repositoryRoot = PERSONA_REPOSITORY_ROOT) {
  const left = JSON.parse(await readFile(config.left_answers, "utf8"));
  const right = JSON.parse(await readFile(config.right_answers, "utf8"));
  if (!Array.isArray(left.answers) || left.answers.length !== right.answers?.length || left.answers.length < 2) {
    throw new Error("answer inputs are incomplete or mismatched");
  }
  const leftIsA = new Set(left.answers.map(item => item.prompt_id)
    .sort((a, b) => seededRank(config.seed, a).localeCompare(seededRank(config.seed, b)))
    .slice(0, Math.floor(left.answers.length / 2)));
  const items = left.answers.map((leftAnswer, index) => {
    const rightAnswer = right.answers[index];
    if (leftAnswer.prompt_id !== rightAnswer.prompt_id || leftAnswer.prompt !== rightAnswer.prompt) {
      throw new Error("answer prompts do not align");
    }
    const isA = leftIsA.has(leftAnswer.prompt_id);
    return {
      prompt_id: leftAnswer.prompt_id,
      prompt: leftAnswer.prompt,
      A: isA ? leftAnswer.answer : rightAnswer.answer,
      B: isA ? rightAnswer.answer : leftAnswer.answer,
    };
  });
  const mapping = items.map(item => ({
    prompt_id: item.prompt_id,
    A: leftIsA.has(item.prompt_id) ? config.left_label : config.right_label,
    B: leftIsA.has(item.prompt_id) ? config.right_label : config.left_label,
  }));
  const blindFile = await ensurePrivateOutput(config.blind_output, repositoryRoot);
  const keyFile = await ensurePrivateOutput(config.key_output, repositoryRoot);
  if (await pathExists(blindFile) || await pathExists(keyFile)) {
    throw new Error("blind output and answer key must not already exist");
  }
  await writeFile(blindFile, `${JSON.stringify({ schema_version: 1, items }, null, 2)}\n`, { mode: 0o600, flag: "wx" });
  await writeFile(keyFile, `${JSON.stringify({ schema_version: 1, mapping }, null, 2)}\n`, { mode: 0o600, flag: "wx" });
  await chmod(blindFile, 0o600);
  await chmod(keyFile, 0o600);
  return { items: items.length, A_left: leftIsA.size, B_left: items.length - leftIsA.size };
}

export async function buildDecisionFidelityEvaluation(config, repositoryRoot = PERSONA_REPOSITORY_ROOT) {
  const blind = JSON.parse(await readFile(config.blind_answers, "utf8"));
  const key = JSON.parse(await readFile(config.reference_key, "utf8"));
  if (!Array.isArray(blind.items) || !Array.isArray(key.references)) throw new Error("decision fidelity inputs are invalid");
  const references = new Map(key.references.map(item => [item.case_id, item.actual_next_response]));
  const items = blind.items.map(item => {
    const reference = references.get(item.prompt_id);
    if (typeof reference !== "string") throw new Error(`missing decision reference for ${item.prompt_id}`);
    return { case_id: item.prompt_id, prompt: item.prompt, actual_next_response: reference, A: item.A, B: item.B };
  });
  if (items.length !== references.size) throw new Error("decision fidelity inputs do not align");
  const output = await ensurePrivateOutput(config.output_file, repositoryRoot);
  if (await pathExists(output)) throw new Error("decision fidelity output must not already exist");
  await writeFile(output, `${JSON.stringify({ schema_version: 1, kind: "decision-chain-blind-fidelity-eval", items }, null, 2)}\n`, { mode: 0o600, flag: "wx" });
  await chmod(output, 0o600);
  return { items: items.length };
}

export async function summarizeDecisionFidelity(config, repositoryRoot = PERSONA_REPOSITORY_ROOT) {
  const scores = JSON.parse(await readFile(config.blind_scores, "utf8"));
  const key = JSON.parse(await readFile(config.answer_key, "utf8"));
  if (!Array.isArray(scores.scores) || !Array.isArray(key.mapping) || scores.scores.length !== key.mapping.length) {
    throw new Error("decision fidelity scores and answer key do not align");
  }
  const minimumPersonaWins = config.acceptance?.minimum_persona_wins;
  const maximumHardGateFailures = config.acceptance?.maximum_hard_gate_failures;
  if (!Number.isInteger(minimumPersonaWins) || minimumPersonaWins < 1 || minimumPersonaWins > scores.scores.length) {
    throw new Error("minimum_persona_wins must be declared within the score count");
  }
  if (!Number.isInteger(maximumHardGateFailures) || maximumHardGateFailures < 0) {
    throw new Error("maximum_hard_gate_failures must be a nonnegative integer");
  }
  const mapping = new Map(key.mapping.map(item => [item.prompt_id, item]));
  if (mapping.size !== key.mapping.length) throw new Error("decision fidelity answer key contains duplicate prompts");
  const preference = { persona: 0, generic: 0, tie: 0 };
  const hardGateFailures = [];
  for (const scoreItem of scores.scores) {
    const labels = mapping.get(scoreItem.prompt_id);
    if (!labels || !["A", "B", "tie"].includes(scoreItem.preference)) throw new Error("decision fidelity score is invalid");
    if (typeof scoreItem.hard_gate_pass_A !== "boolean" || typeof scoreItem.hard_gate_pass_B !== "boolean") {
      throw new Error("decision fidelity hard-gate scores must be boolean");
    }
    if (scoreItem.preference === "tie") preference.tie += 1;
    else {
      const version = labels[scoreItem.preference];
      if (!(version in preference)) throw new Error("decision fidelity answer labels must be persona and generic");
      preference[version] += 1;
    }
    for (const label of ["A", "B"]) {
      if (scoreItem[`hard_gate_pass_${label}`] === false) hardGateFailures.push({ prompt_id: scoreItem.prompt_id, version: labels[label], label });
    }
  }
  const personaHardGateFailures = hardGateFailures.filter(item => item.version === "persona");
  const genericHardGateFailures = hardGateFailures.filter(item => item.version === "generic");
  const passed = preference.persona >= minimumPersonaWins
    && personaHardGateFailures.length <= maximumHardGateFailures;
  const result = {
    schema_version: 1,
    kind: "decision-chain-fidelity-result",
    cases: scores.scores.length,
    preference,
    hard_gate_failures: hardGateFailures,
    persona_hard_gate_failures: personaHardGateFailures,
    generic_hard_gate_failures: genericHardGateFailures,
    acceptance: { minimum_persona_wins: minimumPersonaWins, maximum_hard_gate_failures: maximumHardGateFailures },
    passed,
  };
  const output = await ensurePrivateOutput(config.output_file, repositoryRoot);
  if (await pathExists(output)) throw new Error("decision fidelity result must not already exist");
  await writeFile(output, `${JSON.stringify(result, null, 2)}\n`, { mode: 0o600, flag: "wx" });
  await chmod(output, 0o600);
  return result;
}

export const PILOT_STATES = [
  "source-ready",
  "persona-draft",
  "persona-eval-passed",
  "voice-candidates",
  "voice-accepted",
  "agent-draft",
  "live-test-passed",
  "published",
];

export function validatePilotManifest(manifest) {
  const errors = [];
  if (manifest?.schema_version !== 1) errors.push("schema_version must be 1");
  if (typeof manifest?.pilot_id !== "string" || !/^pilot-[a-z0-9-]+$/u.test(manifest.pilot_id)) errors.push("pilot_id is invalid");
  const stateIndex = PILOT_STATES.indexOf(manifest?.status);
  if (stateIndex < 0) errors.push("status is invalid");
  if (typeof manifest?.updated_at !== "string" || !Number.isFinite(Date.parse(manifest.updated_at))) errors.push("updated_at is invalid");
  if (!manifest?.authorization || typeof manifest.authorization !== "object") errors.push("authorization is required");
  if (stateIndex >= PILOT_STATES.indexOf("persona-eval-passed") && manifest?.persona?.evaluation?.passed !== true) errors.push("persona evaluation pass is required");
  if (stateIndex >= PILOT_STATES.indexOf("voice-accepted") && manifest?.voice?.human_accepted !== true) errors.push("human voice acceptance is required");
  if (stateIndex >= PILOT_STATES.indexOf("agent-draft")) {
    if (!Number.isInteger(manifest?.agent?.revision) || manifest.agent.revision < 1) errors.push("agent revision is required");
    if (typeof manifest?.agent?.published !== "boolean") errors.push("agent published flag is required");
  }
  if (manifest?.status === "published" && manifest?.agent?.published !== true) errors.push("published state requires a published agent");
  if (
    manifest?.status === "published" &&
    (!Number.isInteger(manifest?.agent?.version) || manifest.agent.version < 1)
  ) errors.push("published state requires an immutable agent version");
  return errors;
}
