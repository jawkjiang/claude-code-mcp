#!/usr/bin/env node

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { spawn, ChildProcess } from "child_process";
import { randomUUID } from "crypto";

// Session management
interface Session {
  id: string;
  process: ChildProcess | null;
  status: "idle" | "running" | "interrupted";
  outputBuffer: string[];
  lastActivity: number;
}

const sessions = new Map<string, Session>();
let activeSessionId: string | null = null;

// Clean up old sessions (older than 1 hour)
function cleanupSessions() {
  const now = Date.now();
  for (const [id, session] of sessions) {
    if (now - session.lastActivity > 3600000) {
      if (session.process) {
        session.process.kill();
      }
      sessions.delete(id);
    }
  }
}

// Get or create session
function getOrCreateSession(sessionId?: string): Session {
  cleanupSessions();

  if (sessionId && sessions.has(sessionId)) {
    return sessions.get(sessionId)!;
  }

  const id = sessionId || randomUUID();
  const session: Session = {
    id,
    process: null,
    status: "idle",
    outputBuffer: [],
    lastActivity: Date.now(),
  };
  sessions.set(id, session);
  return session;
}

// Run Claude Code with streaming output
async function runClaudeCodeStreaming(
  session: Session,
  args: string[],
  cwd?: string
): Promise<{ output: string; interrupted: boolean; exitCode: number }> {
  return new Promise((resolve) => {
    // Use stream-json for real-time output
    const fullArgs = [
      "-p",
      "--verbose",
      "--output-format", "stream-json",
      ...args
    ];

    const proc = spawn("claude", fullArgs, {
      cwd: cwd || process.cwd(),
      shell: true,
      env: { ...process.env },
    });

    session.process = proc;
    session.status = "running";
    session.outputBuffer = [];
    session.lastActivity = Date.now();

    let output = "";
    let interrupted = false;

    proc.stdout.on("data", (data) => {
      const chunk = data.toString();
      output += chunk;
      session.outputBuffer.push(chunk);
      session.lastActivity = Date.now();
    });

    proc.stderr.on("data", (data) => {
      const chunk = data.toString();
      output += chunk;
      session.outputBuffer.push(chunk);
    });

    proc.on("close", (code) => {
      session.process = null;
      session.status = interrupted ? "interrupted" : "idle";
      session.lastActivity = Date.now();

      resolve({
        output: parseStreamOutput(output),
        interrupted,
        exitCode: code ?? 1,
      });
    });

    proc.on("error", (err) => {
      session.process = null;
      session.status = "idle";
      resolve({
        output: `Error: ${err.message}`,
        interrupted: false,
        exitCode: 1,
      });
    });

    // Handle interruption
    const originalKill = proc.kill.bind(proc);
    proc.kill = (signal?: NodeJS.Signals) => {
      interrupted = true;
      return originalKill(signal);
    };
  });
}

// Parse stream-json output to readable text
function parseStreamOutput(raw: string): string {
  const lines = raw.split("\n").filter(Boolean);
  const textParts: string[] = [];

  for (const line of lines) {
    try {
      const event = JSON.parse(line);

      if (event.type === "assistant" && event.message?.content) {
        for (const block of event.message.content) {
          if (block.type === "text") {
            textParts.push(block.text);
          } else if (block.type === "tool_use") {
            textParts.push(`[Tool: ${block.name}]`);
          }
        }
      } else if (event.type === "content_block_delta" && event.delta?.text) {
        textParts.push(event.delta.text);
      } else if (event.type === "result") {
        if (event.result) {
          textParts.push(event.result);
        }
      }
    } catch {
      // Not JSON, include as-is if it looks meaningful
      if (line.trim() && !line.startsWith("{")) {
        textParts.push(line);
      }
    }
  }

  return textParts.join("") || raw;
}

// Create MCP server
const server = new McpServer({
  name: "claude-code-mcp",
  version: "1.1.0",
});

// Tool: Start a new conversation or send a message
server.tool(
  "chat",
  `Start a new conversation with Claude Code or continue an existing session.
   - For new conversations: just provide a message
   - To continue: provide the sessionId from a previous response
   - Returns sessionId for future interactions`,
  z.object({
    message: z.string().describe("The message to send to Claude Code"),
    sessionId: z.string().optional().describe("Session ID to continue (omit for new session)"),
    workingDirectory: z.string().optional().describe("Working directory for Claude Code"),
    model: z.string().optional().describe("Model to use (sonnet, opus, haiku)"),
    skipPermissions: z.boolean().optional().describe("Skip permission prompts (use with caution)"),
  }).shape,
  async (params) => {
    const session = getOrCreateSession(params.sessionId);

    // If session is running, wait or return busy status
    if (session.status === "running") {
      return {
        content: [{
          type: "text" as const,
          text: JSON.stringify({
            status: "busy",
            sessionId: session.id,
            message: "Session is currently running. Use 'interrupt' to stop it, or 'get_output' to check progress.",
          }),
        }],
      };
    }

    const args: string[] = [];

    // Continue previous session if we have one
    if (params.sessionId && session.outputBuffer.length > 0) {
      args.push("--continue");
    }

    if (params.model) {
      args.push("--model", params.model);
    }

    if (params.skipPermissions) {
      args.push("--dangerously-skip-permissions");
    }

    args.push(params.message);

    activeSessionId = session.id;

    const result = await runClaudeCodeStreaming(
      session,
      args,
      params.workingDirectory
    );

    return {
      content: [{
        type: "text" as const,
        text: JSON.stringify({
          status: result.interrupted ? "interrupted" : "completed",
          sessionId: session.id,
          output: result.output,
          exitCode: result.exitCode,
        }, null, 2),
      }],
    };
  }
);

// Tool: Interrupt the current running task
server.tool(
  "interrupt",
  "Interrupt/stop the currently running Claude Code task. Like pressing Ctrl+C.",
  z.object({
    sessionId: z.string().optional().describe("Session ID to interrupt (defaults to active session)"),
  }).shape,
  async (params) => {
    const targetId = params.sessionId || activeSessionId;

    if (!targetId) {
      return {
        content: [{
          type: "text" as const,
          text: JSON.stringify({
            status: "error",
            message: "No active session to interrupt",
          }),
        }],
      };
    }

    const session = sessions.get(targetId);

    if (!session) {
      return {
        content: [{
          type: "text" as const,
          text: JSON.stringify({
            status: "error",
            message: `Session ${targetId} not found`,
          }),
        }],
      };
    }

    if (session.status !== "running" || !session.process) {
      return {
        content: [{
          type: "text" as const,
          text: JSON.stringify({
            status: "not_running",
            sessionId: session.id,
            message: "Session is not currently running",
          }),
        }],
      };
    }

    // Send SIGINT (like Ctrl+C)
    session.process.kill("SIGINT");

    return {
      content: [{
        type: "text" as const,
        text: JSON.stringify({
          status: "interrupted",
          sessionId: session.id,
          message: "Interrupt signal sent. The task will stop shortly.",
          partialOutput: parseStreamOutput(session.outputBuffer.join("")),
        }, null, 2),
      }],
    };
  }
);

// Tool: Get current output/progress
server.tool(
  "get_output",
  "Get the current output buffer from a running or completed session. Useful for checking progress.",
  z.object({
    sessionId: z.string().optional().describe("Session ID (defaults to active session)"),
    clear: z.boolean().optional().describe("Clear the buffer after reading"),
  }).shape,
  async (params) => {
    const targetId = params.sessionId || activeSessionId;

    if (!targetId) {
      return {
        content: [{
          type: "text" as const,
          text: JSON.stringify({
            status: "error",
            message: "No active session",
          }),
        }],
      };
    }

    const session = sessions.get(targetId);

    if (!session) {
      return {
        content: [{
          type: "text" as const,
          text: JSON.stringify({
            status: "error",
            message: `Session ${targetId} not found`,
          }),
        }],
      };
    }

    const output = parseStreamOutput(session.outputBuffer.join(""));

    if (params.clear) {
      session.outputBuffer = [];
    }

    return {
      content: [{
        type: "text" as const,
        text: JSON.stringify({
          status: session.status,
          sessionId: session.id,
          output,
          bufferSize: session.outputBuffer.length,
        }, null, 2),
      }],
    };
  }
);

// Tool: List all sessions
server.tool(
  "list_sessions",
  "List all active sessions and their status.",
  z.object({}).shape,
  async () => {
    const sessionList = Array.from(sessions.values()).map((s) => ({
      id: s.id,
      status: s.status,
      isActive: s.id === activeSessionId,
      lastActivity: new Date(s.lastActivity).toISOString(),
      hasOutput: s.outputBuffer.length > 0,
    }));

    return {
      content: [{
        type: "text" as const,
        text: JSON.stringify({
          sessions: sessionList,
          activeSessionId,
        }, null, 2),
      }],
    };
  }
);

// Tool: Close/cleanup a session
server.tool(
  "close_session",
  "Close and cleanup a session, freeing resources.",
  z.object({
    sessionId: z.string().describe("Session ID to close"),
  }).shape,
  async (params) => {
    const session = sessions.get(params.sessionId);

    if (!session) {
      return {
        content: [{
          type: "text" as const,
          text: JSON.stringify({
            status: "not_found",
            message: `Session ${params.sessionId} not found`,
          }),
        }],
      };
    }

    if (session.process) {
      session.process.kill();
    }

    sessions.delete(params.sessionId);

    if (activeSessionId === params.sessionId) {
      activeSessionId = null;
    }

    return {
      content: [{
        type: "text" as const,
        text: JSON.stringify({
          status: "closed",
          sessionId: params.sessionId,
        }),
      }],
    };
  }
);

// Tool: Get Claude Code version
server.tool(
  "get_version",
  "Get the installed Claude Code CLI version.",
  z.object({}).shape,
  async () => {
    const proc = spawn("claude", ["--version"], { shell: true });
    let output = "";

    proc.stdout.on("data", (data) => {
      output += data.toString();
    });

    return new Promise((resolve) => {
      proc.on("close", () => {
        resolve({
          content: [{
            type: "text" as const,
            text: output.trim() || "Unknown version",
          }],
        });
      });
    });
  }
);

// Start the server
async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("Claude Code MCP server v2.0 started");
}

main().catch((error) => {
  console.error("Fatal error:", error);
  process.exit(1);
});
