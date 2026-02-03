#!/usr/bin/env node

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { spawn } from "child_process";

// Schema definitions
const ChatSchema = z.object({
  message: z.string().describe("The message to send to Claude Code"),
  workingDirectory: z
    .string()
    .optional()
    .describe("Working directory for Claude Code (defaults to current dir)"),
  model: z
    .string()
    .optional()
    .describe("Model to use (e.g., 'sonnet', 'opus', 'haiku')"),
  allowedTools: z
    .array(z.string())
    .optional()
    .describe("List of allowed tools (e.g., ['Bash', 'Edit', 'Read'])"),
  systemPrompt: z
    .string()
    .optional()
    .describe("Custom system prompt to use"),
});

const ContinueSessionSchema = z.object({
  message: z.string().describe("The message to send"),
  sessionId: z
    .string()
    .optional()
    .describe("Session ID to resume (omit to continue most recent)"),
  workingDirectory: z
    .string()
    .optional()
    .describe("Working directory for Claude Code"),
});

// Helper function to run Claude Code CLI
async function runClaudeCode(
  args: string[],
  cwd?: string
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  return new Promise((resolve) => {
    const proc = spawn("claude", args, {
      cwd: cwd || process.cwd(),
      shell: true,
      env: { ...process.env },
    });

    let stdout = "";
    let stderr = "";

    proc.stdout.on("data", (data) => {
      stdout += data.toString();
    });

    proc.stderr.on("data", (data) => {
      stderr += data.toString();
    });

    proc.on("close", (code) => {
      resolve({
        stdout,
        stderr,
        exitCode: code ?? 1,
      });
    });

    proc.on("error", (err) => {
      resolve({
        stdout: "",
        stderr: err.message,
        exitCode: 1,
      });
    });
  });
}

// Create MCP server
const server = new McpServer({
  name: "claude-code-mcp",
  version: "1.0.0",
});

// Tool: Chat with Claude Code
server.tool(
  "chat",
  "Send a message to Claude Code and get a response. This is a one-shot interaction.",
  ChatSchema.shape,
  async (params) => {
    const args = ["-p", "--output-format", "text"];

    if (params.model) {
      args.push("--model", params.model);
    }

    if (params.allowedTools && params.allowedTools.length > 0) {
      args.push("--allowedTools", params.allowedTools.join(","));
    }

    if (params.systemPrompt) {
      args.push("--system-prompt", params.systemPrompt);
    }

    args.push(params.message);

    const result = await runClaudeCode(args, params.workingDirectory);

    if (result.exitCode !== 0 && result.stderr) {
      return {
        content: [
          {
            type: "text" as const,
            text: `Error (exit code ${result.exitCode}):\n${result.stderr}\n\nOutput:\n${result.stdout}`,
          },
        ],
        isError: true,
      };
    }

    return {
      content: [
        {
          type: "text" as const,
          text: result.stdout || "(No output)",
        },
      ],
    };
  }
);

// Tool: Continue a session
server.tool(
  "continue_session",
  "Continue an existing Claude Code session with a new message.",
  ContinueSessionSchema.shape,
  async (params) => {
    const args = ["-p", "--output-format", "text"];

    if (params.sessionId) {
      args.push("--resume", params.sessionId);
    } else {
      args.push("--continue");
    }

    args.push(params.message);

    const result = await runClaudeCode(args, params.workingDirectory);

    if (result.exitCode !== 0 && result.stderr) {
      return {
        content: [
          {
            type: "text" as const,
            text: `Error (exit code ${result.exitCode}):\n${result.stderr}\n\nOutput:\n${result.stdout}`,
          },
        ],
        isError: true,
      };
    }

    return {
      content: [
        {
          type: "text" as const,
          text: result.stdout || "(No output)",
        },
      ],
    };
  }
);

// Tool: Execute a task with full permissions (for automated workflows)
server.tool(
  "execute_task",
  "Execute a task with Claude Code with optional permission bypass for automated workflows. Use with caution.",
  z.object({
    task: z.string().describe("The task description for Claude Code to execute"),
    workingDirectory: z.string().optional().describe("Working directory"),
    model: z.string().optional().describe("Model to use"),
    skipPermissions: z.boolean().optional().describe("Skip permission prompts (use with caution)"),
    maxBudgetUsd: z.number().optional().describe("Maximum budget in USD"),
  }).shape,
  async (params) => {
    const args = ["-p", "--output-format", "text"];

    if (params.model) {
      args.push("--model", params.model);
    }

    if (params.skipPermissions) {
      args.push("--dangerously-skip-permissions");
    }

    if (params.maxBudgetUsd) {
      args.push("--max-budget-usd", params.maxBudgetUsd.toString());
    }

    args.push(params.task);

    const result = await runClaudeCode(args, params.workingDirectory);

    return {
      content: [
        {
          type: "text" as const,
          text: result.exitCode === 0
            ? result.stdout || "(Task completed with no output)"
            : `Error (exit code ${result.exitCode}):\n${result.stderr}\n\nOutput:\n${result.stdout}`,
        },
      ],
      isError: result.exitCode !== 0,
    };
  }
);

// Tool: Get Claude Code version
server.tool(
  "get_version",
  "Get the installed Claude Code CLI version.",
  z.object({}).shape,
  async () => {
    const result = await runClaudeCode(["--version"]);
    return {
      content: [
        {
          type: "text" as const,
          text: result.stdout.trim() || "Unknown version",
        },
      ],
    };
  }
);

// Start the server
async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("Claude Code MCP server started");
}

main().catch((error) => {
  console.error("Fatal error:", error);
  process.exit(1);
});
