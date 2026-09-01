#!/usr/bin/env bun
import { readFile } from "node:fs/promises";
import { buildBlindEvaluation } from "./private-pilot-lib.mjs";

const configPath = process.argv[2];
if (!configPath || process.argv.length !== 3) throw new Error("usage: build-blind-eval.mjs CONFIG.json");
const result = await buildBlindEvaluation(JSON.parse(await readFile(configPath, "utf8")));
process.stdout.write(`${JSON.stringify(result)}\n`);
