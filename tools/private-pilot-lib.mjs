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
  const directMessages = uniqueMessages((await Promise.all(
    config.direct_target_files.map(readJsonl),
  )).flat().filter(message => message.direction === targetDirection && acceptable(message, limits)));
  const byYear = new Map();
  for (const message of directMessages) {
    const year = new Date(Number(message.timestamp) * 1000).getUTCFullYear();
    byYear.set(year, [...(byYear.get(year) ?? []), message]);
  }
  const directPerYear = config.sampling?.direct_per_year ?? 10;
  const selectedDirect = [...byYear.entries()].flatMap(([, messages]) =>
    messages.sort((left, right) => score(right) - score(left)).slice(0, directPerYear));

  const crossMessages = uniqueMessages((await readJsonl(config.cross_chat_file))
    .filter(message => message.direction === targetDirection && message.chat_id !== config.direct_chat_id && acceptable(message, limits)));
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
    return context.slice(Math.max(0, index - 1), Math.min(context.length, index + 2))
      .map(message => ({
        role: message.direction === targetDirection ? "target" : "user",
        timestamp: message.timestamp,
        text: messageText(message),
      })).filter(item => item.text);
  });
  const rows = [
    ...selectedDirect.map(message => ({ lane: "direct-target", year: new Date(message.timestamp * 1000).getUTCFullYear(), timestamp: message.timestamp, text: messageText(message) })),
    ...selectedGroup.map(message => ({ lane: "group-target", timestamp: message.timestamp, text: messageText(message) })),
    ...windows.map((messages, index) => ({ lane: "direct-context-window", window_index: index + 1, messages })),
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
    output_rows: rows.length,
  };
}

const seededRank = (seed, promptId) => createHash("sha256")
  .update(`${seed}\0${promptId}`).digest("hex");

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
