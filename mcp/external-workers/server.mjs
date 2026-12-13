#!/usr/bin/env node
/**
 * Zero-dependency Stdio MCP server for delegating subtasks to external models.
 *
 * Exposes two tools:
 *   1. ask_external_model  - Calls any OpenAI-compatible Chat Completions API
 *                            (OpenAI, OpenRouter, DeepSeek, Ollama, vLLM, etc.).
 *   2. run_opencode_worker - Runs scripts/run-worker.sh in a dedicated git
 *                            worktree against a plan file.
 *
 * Transport: MCP Stdio (newline-delimited JSON-RPC 2.0 on stdin/stdout).
 */

import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../..");
const DEFAULT_RUN_WORKER = path.join(REPO_ROOT, "scripts", "run-worker.sh");

const SERVER_INFO = {
  name: "external-workers",
  version: "0.1.0",
};

const SUPPORTED_PROTOCOL_VERSION = "2024-11-05";

export const DEFAULT_EXTERNAL_MODEL = "opencode/muse-ember-1.1-free";

export const TOOLS = [
  {
    name: "ask_external_model",
    description:
      "Send a focused prompt (with optional system instructions and context) to an external OpenAI-compatible model endpoint (OpenAI, OpenRouter, DeepSeek, Ollama, vLLM, etc.) and return its response. Defaults to 'opencode/muse-ember-1.1-free'.",
    inputSchema: {
      type: "object",
      properties: {
        model: {
          type: "string",
          description:
            "Model identifier expected by the target endpoint (defaults to 'opencode/muse-ember-1.1-free'; e.g., 'gpt-5', 'deepseek-chat', 'qwen2.5-coder:32b').",
        },
        prompt: {
          type: "string",
          description: "The task, question, or review prompt for the external model.",
        },
        system_prompt: {
          type: "string",
          description: "Optional system prompt to set role and output constraints.",
        },
        base_url: {
          type: "string",
          description:
            "OpenAI-compatible base URL (defaults to EXTERNAL_MODEL_BASE_URL env var or https://api.openai.com/v1).",
        },
        api_key_env: {
          type: "string",
          description:
            "Name of the environment variable holding the API key (defaults to EXTERNAL_MODEL_API_KEY, then OPENAI_API_KEY). Not required for local endpoints like Ollama.",
        },
        temperature: {
          type: "number",
          description: "Optional sampling temperature (0.0 to 2.0).",
        },
        max_tokens: {
          type: "integer",
          description: "Optional maximum completion tokens.",
        },
      },
      required: ["prompt"],
    },
  },
  {
    name: "run_opencode_worker",
    description:
      "Run scripts/run-worker.sh to dispatch a bounded plan file to a headless OpenCode worker (defaulting to 'opencode/muse-ember-1.1-free' first in the fallback chain) inside a dedicated git worktree and return the summary and diff stat.",
    inputSchema: {
      type: "object",
      properties: {
        worktree_dir: {
          type: "string",
          description: "Absolute path to an isolated git worktree directory.",
        },
        plan_file: {
          type: "string",
          description: "Path to the markdown plan file to implement.",
        },
        log_name: {
          type: "string",
          description:
            "Short label for the worker log file (no slashes or '..'; e.g., 'auth-fix').",
        },
        model: {
          type: "string",
          description:
            "Optional provider/model override (sets OPENCODE_WORKER_MODEL, disabling the fallback chain that starts with 'opencode/muse-ember-1.1-free').",
        },
      },
      required: ["worktree_dir", "plan_file", "log_name"],
    },
  },
];

function isLocalUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    return (
      u.hostname === "localhost" ||
      u.hostname === "127.0.0.1" ||
      u.hostname === "::1"
    );
  } catch {
    return false;
  }
}

export async function handleAskExternalModel(args, env = process.env, fetchImpl = fetch) {
  const {
    model: modelArg,
    prompt,
    system_prompt: systemPrompt,
    base_url: baseUrlArg,
    api_key_env: apiKeyEnv,
    temperature,
    max_tokens: maxTokens,
  } = args ?? {};

  const model =
    typeof modelArg === "string" && modelArg.trim()
      ? modelArg.trim()
      : DEFAULT_EXTERNAL_MODEL;

  if (!prompt || typeof prompt !== "string") {
    throw new Error("Missing required string argument: prompt");
  }

  const baseUrl = (
    baseUrlArg ||
    env.EXTERNAL_MODEL_BASE_URL ||
    "https://api.openai.com/v1"
  ).replace(/\/+$/, "");

  const keyVarName = apiKeyEnv || (env.EXTERNAL_MODEL_API_KEY ? "EXTERNAL_MODEL_API_KEY" : "OPENAI_API_KEY");
  const apiKey = env[keyVarName] || "";

  if (!apiKey && !isLocalUrl(baseUrl)) {
    throw new Error(
      `Missing API key: set ${keyVarName} in the MCP server environment (or pass api_key_env for a different env var).`,
    );
  }

  const messages = [];
  if (systemPrompt) {
    messages.push({ role: "system", content: systemPrompt });
  }
  messages.push({ role: "user", content: prompt });

  const body = { model, messages };
  if (typeof temperature === "number") body.temperature = temperature;
  if (typeof maxTokens === "number") body.max_tokens = maxTokens;

  const headers = { "Content-Type": "application/json" };
  if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`;
  }

  const endpoint = `${baseUrl}/chat/completions`;
  const res = await fetchImpl(endpoint, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });

  const text = await res.text();
  if (!res.ok) {
    throw new Error(`External model request failed (${res.status} ${res.statusText}): ${text.slice(0, 1000)}`);
  }

  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error(`Invalid JSON response from ${endpoint}: ${text.slice(0, 500)}`);
  }

  const content = data?.choices?.[0]?.message?.content;
  if (typeof content !== "string") {
    throw new Error(`Unexpected response shape from ${endpoint}: missing choices[0].message.content`);
  }

  const usage = data?.usage
    ? `\n\n[model=${data.model || model} prompt_tokens=${data.usage.prompt_tokens ?? "?"} completion_tokens=${data.usage.completion_tokens ?? "?"}]`
    : `\n\n[model=${data?.model || model}]`;

  return {
    content: [{ type: "text", text: `${content}${usage}` }],
  };
}

export async function handleRunOpenCodeWorker(args, env = process.env, execImpl = execFileAsync) {
  const {
    worktree_dir: worktreeDir,
    plan_file: planFile,
    log_name: logName,
    model,
  } = args ?? {};

  if (!worktreeDir || typeof worktreeDir !== "string") {
    throw new Error("Missing required string argument: worktree_dir");
  }
  if (!planFile || typeof planFile !== "string") {
    throw new Error("Missing required string argument: plan_file");
  }
  if (!logName || typeof logName !== "string") {
    throw new Error("Missing required string argument: log_name");
  }

  const scriptPath = env.RUN_WORKER_SCRIPT || DEFAULT_RUN_WORKER;
  if (!existsSync(scriptPath)) {
    throw new Error(`run-worker.sh not found at ${scriptPath}`);
  }

  const childEnv = { ...env };
  if (model) {
    childEnv.OPENCODE_WORKER_MODEL = model;
  }

  let stdout = "";
  let stderr = "";
  let exitCode = 0;
  try {
    const result = await execImpl("bash", [scriptPath, worktreeDir, planFile, logName], {
      env: childEnv,
      maxBuffer: 1024 * 1024,
    });
    stdout = result.stdout ?? "";
    stderr = result.stderr ?? "";
  } catch (err) {
    exitCode = typeof err.code === "number" ? err.code : 1;
    stdout = err.stdout ?? "";
    stderr = err.stderr ?? "";
  }

  let diffStat = "";
  try {
    const gitRes = await execImpl("git", ["-C", worktreeDir, "status", "--short"], {
      env: childEnv,
      maxBuffer: 256 * 1024,
    });
    diffStat = gitRes.stdout?.trim() || "(clean working tree)";
  } catch {
    diffStat = "(unavailable)";
  }

  const summary = [
    stdout.trim() || `worker=${logName} exit=${exitCode}`,
    stderr.trim() ? `stderr: ${stderr.trim()}` : null,
    `git status:\n${diffStat}`,
  ]
    .filter(Boolean)
    .join("\n\n");

  return {
    content: [{ type: "text", text: summary }],
    isError: exitCode !== 0,
  };
}

export async function handleJsonRpcMessage(msg) {
  const { id, method, params } = msg ?? {};

  // Notifications have no id and expect no response.
  if (id === undefined || id === null) {
    return null;
  }

  try {
    switch (method) {
      case "initialize":
        return {
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion: SUPPORTED_PROTOCOL_VERSION,
            capabilities: { tools: {} },
            serverInfo: SERVER_INFO,
          },
        };

      case "ping":
        return { jsonrpc: "2.0", id, result: {} };

      case "tools/list":
        return {
          jsonrpc: "2.0",
          id,
          result: { tools: TOOLS },
        };

      case "tools/call": {
        const toolName = params?.name;
        const toolArgs = params?.arguments ?? {};
        let result;
        if (toolName === "ask_external_model") {
          result = await handleAskExternalModel(toolArgs);
        } else if (toolName === "run_opencode_worker") {
          result = await handleRunOpenCodeWorker(toolArgs);
        } else {
          return {
            jsonrpc: "2.0",
            id,
            error: { code: -32601, message: `Unknown tool: ${toolName}` },
          };
        }
        return { jsonrpc: "2.0", id, result };
      }

      default:
        return {
          jsonrpc: "2.0",
          id,
          error: { code: -32601, message: `Method not found: ${method}` },
        };
    }
  } catch (err) {
    return {
      jsonrpc: "2.0",
      id,
      result: {
        content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }],
        isError: true,
      },
    };
  }
}

function main() {
  const rl = readline.createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
  });

  rl.on("line", async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;

    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch (err) {
      process.stdout.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: null,
          error: { code: -32700, message: `Parse error: ${err.message}` },
        })}\n`,
      );
      return;
    }

    const response = await handleJsonRpcMessage(msg);
    if (response) {
      process.stdout.write(`${JSON.stringify(response)}\n`);
    }
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
