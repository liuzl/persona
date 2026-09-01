#!/usr/bin/env bun
import { readFile } from "node:fs/promises";
import { buildDecisionHoldout } from "./private-pilot-lib.mjs";

const configPath = process.argv[2];
if (!configPath || process.argv.length !== 3) throw new Error("usage: build-decision-holdout.mjs CONFIG.json");
const result = await buildDecisionHoldout(JSON.parse(await readFile(configPath, "utf8")));
process.stdout.write(`${JSON.stringify(result)}\n`);
