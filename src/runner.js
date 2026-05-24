import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { parseInspection } from "./parser.js";

const DIAGNOSTIC_FLAGS = [
  "--allow-natives-syntax",
  "--trace-opt",
  "--trace-deopt",
  "--print-opt-code"
];

const BYTECODE_FLAGS = [
  "--allow-natives-syntax",
  "--print-bytecode"
];

const TIMEOUT_MS = 5000;
const OUTPUT_LIMIT = 2 * 1024 * 1024;

export async function inspectJavaScript(source) {
  validateSource(source);

  const dir = await mkdtemp(join(tmpdir(), "v8-bytecode-inspector-"));
  const file = join(dir, "input.js");
  const wrapped = buildRunnableSource(source);

  await writeFile(file, wrapped, "utf8");

  try {
    const execution = await runNode(file, DIAGNOSTIC_FLAGS);
    const bytecodeExecutions = await runBytecodePasses(file, source);
    const rawLog = [
      execution.stderr,
      execution.stdout,
      ...bytecodeExecutions.map((item) => item.stderr),
      ...bytecodeExecutions.map((item) => item.stdout)
    ].filter(Boolean).join("\n");
    return parseInspection(rawLog, execution.stdout, execution.stderr, execution.exitCode, execution.timedOut);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function validateSource(source) {
  if (typeof source !== "string") {
    throw new Error("source must be a string");
  }
  if (source.length > 100_000) {
    throw new Error("source is too large for the MVP runner");
  }

  const forbidden = [
    /\brequire\s*\(/,
    /\bimport\s*\(/,
    /\bprocess\b/,
    /\bchild_process\b/,
    /\bfs\b/,
    /\bnet\b/,
    /\bhttp\b/,
    /\bhttps\b/,
    /\bworker_threads\b/,
    /\beval\s*\(/,
    /\bFunction\s*\(/
  ];

  if (forbidden.some((pattern) => pattern.test(source))) {
    throw new Error("source uses APIs blocked by the MVP safety policy");
  }
}

function buildRunnableSource(source) {
  return `"use strict";
globalThis.require = undefined;
globalThis.process = undefined;
globalThis.Buffer = undefined;
globalThis.setInterval = undefined;
globalThis.setTimeout = undefined;
globalThis.fetch = undefined;

${source}
`;
}

async function runBytecodePasses(file, source) {
  const names = extractFunctionNames(source).slice(0, 12);
  const filters = names.length > 0 ? names : ["*"];
  const results = [];

  for (const name of filters) {
    results.push(await runNode(file, [...BYTECODE_FLAGS, `--print-bytecode-filter=${name}`]));
  }

  return results;
}

function extractFunctionNames(source) {
  const names = new Set();
  const patterns = [
    /\bfunction\s+([A-Za-z_$][\w$]*)\s*\(/g,
    /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:function\b|\([^)]*\)\s*=>|[A-Za-z_$][\w$]*\s*=>)/g
  ];

  for (const pattern of patterns) {
    for (const match of source.matchAll(pattern)) {
      names.add(match[1]);
    }
  }

  return [...names];
}

function runNode(file, flags) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [...flags, file], {
      cwd: tmpdir(),
      env: {
        PATH: process.env.PATH ?? "",
        NODE_DISABLE_COLORS: "1"
      },
      stdio: ["ignore", "pipe", "pipe"]
    });

    let stdout = "";
    let stderr = "";
    let size = 0;
    let timedOut = false;
    let truncated = false;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, TIMEOUT_MS);

    const collect = (chunk, target) => {
      const text = chunk.toString("utf8");
      size += Buffer.byteLength(text);
      if (size > OUTPUT_LIMIT) {
        truncated = true;
        child.kill("SIGKILL");
        return target;
      }
      return target + text;
    };

    child.stdout.on("data", (chunk) => {
      stdout = collect(chunk, stdout);
    });
    child.stderr.on("data", (chunk) => {
      stderr = collect(chunk, stderr);
    });

    child.on("close", (code) => {
      clearTimeout(timer);
      if (timedOut) stderr += "\n[runner] Execution timed out.";
      if (truncated) stderr += "\n[runner] Output exceeded the 2 MiB limit.";
      resolve({
        stdout,
        stderr,
        exitCode: code,
        timedOut
      });
    });
  });
}
