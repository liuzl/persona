#!/usr/bin/env bun
import { readFile } from "node:fs/promises";
import { validatePilotManifest } from "./private-pilot-lib.mjs";

const manifestPath = process.argv[2];
if (!manifestPath || process.argv.length !== 3) throw new Error("usage: validate-pilot-manifest.mjs MANIFEST.json");
const errors = validatePilotManifest(JSON.parse(await readFile(manifestPath, "utf8")));
process.stdout.write(`${JSON.stringify({ valid: errors.length === 0, errors })}\n`);
if (errors.length) process.exitCode = 1;
