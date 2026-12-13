import assert from "node:assert/strict";
import test from "node:test";
import {
  handleAskExternalModel,
  handleJsonRpcMessage,
  handleRunOpenCodeWorker,
  TOOLS,
} from "../mcp/external-workers/server.mjs";

test("MCP initialize and tools/list expose both external worker tools", async () => {
  const initRes = await handleJsonRpcMessage({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {},
  });
  assert.equal(initRes.result.serverInfo.name, "external-workers");

  const listRes = await handleJsonRpcMessage({
    jsonrpc: "2.0",
    id: 2,
    method: "tools/list",
  });
  assert.deepEqual(
    listRes.result.tools.map((t) => t.name),
    TOOLS.map((t) => t.name),
  );
});

test("ask_external_model requires API key for non-local URLs", async () => {
  await assert.rejects(
    () =>
      handleAskExternalModel(
        { model: "gpt-5", prompt: "hello" },
        {},
        async () => {
          throw new Error("should not fetch");
        },
      ),
    /Missing API key/,
  );
});

test("ask_external_model allows localhost without API key and formats response", async () => {
  let capturedUrl = "";
  let capturedBody = null;
  const mockFetch = async (url, init) => {
    capturedUrl = url;
    capturedBody = JSON.parse(init.body);
    return {
      ok: true,
      status: 200,
      statusText: "OK",
      text: async () =>
        JSON.stringify({
          model: "qwen2.5-coder:32b",
          choices: [{ message: { content: "Looks clean." } }],
          usage: { prompt_tokens: 10, completion_tokens: 3 },
        }),
    };
  };

  const res = await handleAskExternalModel(
    {
      model: "qwen2.5-coder:32b",
      prompt: "Review this",
      system_prompt: "Be concise.",
      base_url: "http://127.0.0.1:11434/v1/",
    },
    {},
    mockFetch,
  );

  assert.equal(capturedUrl, "http://127.0.0.1:11434/v1/chat/completions");
  assert.equal(capturedBody.messages.length, 2);
  assert.match(res.content[0].text, /Looks clean\./);
  assert.match(res.content[0].text, /prompt_tokens=10/);
});

test("ask_external_model defaults model to opencode/muse-ember-1.1-free when omitted", async () => {
  let capturedModel = "";
  const mockFetch = async (_url, init) => {
    capturedModel = JSON.parse(init.body).model;
    return {
      ok: true,
      status: 200,
      statusText: "OK",
      text: async () =>
        JSON.stringify({
          choices: [{ message: { content: "ok" } }],
        }),
    };
  };

  const res = await handleAskExternalModel(
    { prompt: "Ping", base_url: "http://127.0.0.1:11434/v1" },
    {},
    mockFetch,
  );
  assert.equal(capturedModel, "opencode/muse-ember-1.1-free");
  assert.match(res.content[0].text, /\[model=opencode\/muse-ember-1\.1-free\]/);
});

test("run_opencode_worker invokes run-worker.sh and returns summary", async () => {
  const calls = [];
  const mockExec = async (cmd, args) => {
    calls.push([cmd, args]);
    if (cmd === "bash") {
      return {
        stdout: "worker=demo exit=0 model=deepseek/deepseek-flash log=/tmp/opencode-demo.log\n",
        stderr: "",
      };
    }
    return { stdout: "", stderr: "" };
  };

  const res = await handleRunOpenCodeWorker(
    {
      worktree_dir: "/tmp/wt-demo",
      plan_file: "/tmp/plan.md",
      log_name: "demo",
      model: "deepseek/deepseek-flash",
    },
    { ...process.env },
    mockExec,
  );

  assert.equal(res.isError, false);
  assert.equal(calls[0][0], "bash");
  assert.match(res.content[0].text, /worker=demo exit=0/);
});
