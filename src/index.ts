#!/usr/bin/env node

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { spawn, ChildProcess } from "child_process";
import { randomUUID } from "crypto";

// Session status types
type SessionStatus =
  | "idle"
  | "running"
  | "awaiting_permission"
  | "interrupted"
  | "completed";

// Permission request structure
interface PermissionRequest {
  tool: string;
  action: string;
  description: string;
  rawEvent: any;
}

// Session management
interface Session {
  id: string;
  process: ChildProcess | null;
  status: SessionStatus;
  outputBuffer: string[];
  parsedOutput: string[];
  lastActivity: number;
  workingDirectory?: string;
  pendingPermission: PermissionRequest | null;
  // For stdin communication
  stdinWriter: ((data: string) => void) | null;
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
    parsedOutput: [],
    lastActivity: Date.now(),
    pendingPermission: null,
    stdinWriter: null,
  };
  sessions.set(id, session);
  return session;
}

// Check if an event is a permission request
function isPermissionRequest(event: any): PermissionRequest | null {
  // Claude Code permission request events
  if (event.type === "permission_request" || event.type === "tool_permission") {
    return {
      tool: event.tool || event.name || "unknown",
      action: event.action || event.command || "",
      description: event.description || event.message || "",
      rawEvent: event,
    };
  }

  // Also check for permission prompts in assistant messages
  if (event.type === "assistant" && event.message?.content) {
    for (const block of event.message.content) {
      if (block.type === "tool_use") {
        // Tool use that might need permission
        return {
          tool: block.name,
          action: JSON.stringify(block.input || {}),
          description: `Tool call: ${block.name}`,
          rawEvent: event,
        };
      }
    }
  }

  return null;
}

// Parse stream-json output
function parseStreamEvent(line: string): { text: string; event: any } | null {
  try {
    const event = JSON.parse(line);
    let text = "";

    if (event.type === "assistant" && event.message?.content) {
      for (const block of event.message.content) {
        if (block.type === "text") {
          text += block.text;
        } else if (block.type === "tool_use") {
          text += `\n[Tool: ${block.name}]\n`;
        }
      }
    } else if (event.type === "content_block_delta" && event.delta?.text) {
      text = event.delta.text;
    } else if (event.type === "result" && event.result) {
      text = event.result;
    }

    return { text, event };
  } catch {
    return null;
  }
}

// Run Claude Code with interactive support
function runClaudeCodeInteractive(
  session: Session,
  args: string[],
  cwd?: string
): Promise<{ output: string; status: SessionStatus; exitCode: number }> {
  return new Promise((resolve) => {
    // Use stream-json for real-time output with input support
    const fullArgs = [
      "-p",
      "--verbose",
      "--output-format", "stream-json",
      "--input-format", "stream-json",
      ...args
    ];

    const proc = spawn("claude", fullArgs, {
      cwd: cwd || process.cwd(),
      shell: true,
      env: { ...process.env },
      stdio: ["pipe", "pipe", "pipe"],
    });

    session.process = proc;
    session.status = "running";
    session.outputBuffer = [];
    session.parsedOutput = [];
    session.lastActivity = Date.now();
    session.workingDirectory = cwd;
    session.pendingPermission = null;

    // Setup stdin writer
    session.stdinWriter = (data: string) => {
      if (proc.stdin && !proc.stdin.destroyed) {
        proc.stdin.write(data + "\n");
      }
    };

    let finalOutput = "";
    let interrupted = false;
    let awaitingPermission = false;

    proc.stdout.on("data", (data) => {
      const chunk = data.toString();
      session.outputBuffer.push(chunk);
      session.lastActivity = Date.now();

      // Parse each line
      const lines = chunk.split("\n").filter(Boolean);
      for (const line of lines) {
        const parsed = parseStreamEvent(line);
        if (parsed) {
          if (parsed.text) {
            session.parsedOutput.push(parsed.text);
            finalOutput += parsed.text;
          }

          // Check for permission request
          const permReq = isPermissionRequest(parsed.event);
          if (permReq && !session.pendingPermission) {
            session.pendingPermission = permReq;
            session.status = "awaiting_permission";
            awaitingPermission = true;
          }
        }
      }
    });

    proc.stderr.on("data", (data) => {
      const chunk = data.toString();
      session.outputBuffer.push(`[stderr] ${chunk}`);
    });

    proc.on("close", (code) => {
      session.process = null;
      session.stdinWriter = null;

      if (interrupted) {
        session.status = "interrupted";
      } else if (awaitingPermission) {
        session.status = "awaiting_permission";
      } else {
        session.status = "completed";
      }

      session.lastActivity = Date.now();

      resolve({
        output: finalOutput || session.parsedOutput.join(""),
        status: session.status,
        exitCode: code ?? 0,
      });
    });

    proc.on("error", (err) => {
      session.process = null;
      session.stdinWriter = null;
      session.status = "idle";
      resolve({
        output: `Error: ${err.message}`,
        status: "idle",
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

// Create MCP server
const server = new McpServer({
  name: "claude-code-mcp",
  version: "1.2.0",
});

// Tool: Start a new conversation or send a message
server.tool(
  "chat",
  `Start a new conversation with Claude Code or continue an existing session.
   Returns sessionId for future interactions.
   If permission is required, status will be "awaiting_permission" - use "respond" to approve/deny/redirect.`,
  z.object({
    message: z.string().describe("The message to send to Claude Code"),
    sessionId: z.string().optional().describe("Session ID to continue (omit for new session)"),
    workingDirectory: z.string().optional().describe("Working directory for Claude Code"),
    model: z.string().optional().describe("Model to use (sonnet, opus, haiku)"),
  }).shape,
  async (params) => {
    const session = getOrCreateSession(params.sessionId);

    // If session is awaiting permission, remind to use respond
    if (session.status === "awaiting_permission") {
      return {
        content: [{
          type: "text" as const,
          text: JSON.stringify({
            status: "awaiting_permission",
            sessionId: session.id,
            pendingPermission: session.pendingPermission,
            message: "Session is waiting for permission response. Use 'respond' tool to approve, deny, or redirect.",
            currentOutput: session.parsedOutput.join(""),
          }, null, 2),
        }],
      };
    }

    // If session is running, return busy status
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
    if (params.sessionId && session.parsedOutput.length > 0) {
      args.push("--continue");
    }

    if (params.model) {
      args.push("--model", params.model);
    }

    args.push(params.message);

    activeSessionId = session.id;

    const result = await runClaudeCodeInteractive(
      session,
      args,
      params.workingDirectory
    );

    // Check if we're awaiting permission
    if (result.status === "awaiting_permission" && session.pendingPermission) {
      return {
        content: [{
          type: "text" as const,
          text: JSON.stringify({
            status: "awaiting_permission",
            sessionId: session.id,
            pendingPermission: session.pendingPermission,
            currentOutput: result.output,
            message: "Claude Code needs permission to proceed. Use 'respond' tool with one of: approve, deny, or redirect with new instructions.",
          }, null, 2),
        }],
      };
    }

    return {
      content: [{
        type: "text" as const,
        text: JSON.stringify({
          status: result.status,
          sessionId: session.id,
          output: result.output,
          exitCode: result.exitCode,
        }, null, 2),
      }],
    };
  }
);

// Tool: Respond to permission request or redirect
server.tool(
  "respond",
  `Respond to a permission request or send new instructions to Claude Code.
   Actions:
   - "approve": Allow the pending operation
   - "approve_all": Allow this and similar future operations
   - "deny": Reject the pending operation
   - "redirect": Stop current operation and provide new instructions instead`,
  z.object({
    sessionId: z.string().optional().describe("Session ID (defaults to active session)"),
    action: z.enum(["approve", "approve_all", "deny", "redirect"]).describe("How to respond"),
    message: z.string().optional().describe("New instructions (required for 'redirect', optional feedback for others)"),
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

    // Handle redirect - interrupt and start new task
    if (params.action === "redirect") {
      if (!params.message) {
        return {
          content: [{
            type: "text" as const,
            text: JSON.stringify({
              status: "error",
              message: "Redirect action requires a message with new instructions",
            }),
          }],
        };
      }

      // Interrupt current process if running
      if (session.process) {
        session.process.kill("SIGINT");
        // Wait a bit for process to terminate
        await new Promise(resolve => setTimeout(resolve, 500));
      }

      // Clear pending permission
      session.pendingPermission = null;
      session.status = "idle";

      // Start new task with redirect message
      const result = await runClaudeCodeInteractive(
        session,
        ["--continue", params.message],
        session.workingDirectory
      );

      return {
        content: [{
          type: "text" as const,
          text: JSON.stringify({
            status: result.status,
            sessionId: session.id,
            action: "redirected",
            output: result.output,
            exitCode: result.exitCode,
          }, null, 2),
        }],
      };
    }

    // For approve/deny, we need stdin access
    if (!session.stdinWriter && !session.process) {
      // Process already ended, need to continue with response
      const responseMessage = params.action === "approve" || params.action === "approve_all"
        ? "yes"
        : "no";

      session.pendingPermission = null;
      session.status = "idle";

      // Continue the session with the response
      const result = await runClaudeCodeInteractive(
        session,
        ["--continue", responseMessage + (params.message ? ` ${params.message}` : "")],
        session.workingDirectory
      );

      return {
        content: [{
          type: "text" as const,
          text: JSON.stringify({
            status: result.status,
            sessionId: session.id,
            action: params.action,
            output: result.output,
            exitCode: result.exitCode,
          }, null, 2),
        }],
      };
    }

    // Send response via stdin if process is still running
    if (session.stdinWriter) {
      const response = params.action === "approve" ? "y"
        : params.action === "approve_all" ? "a"
        : "n";

      session.stdinWriter(JSON.stringify({
        type: "permission_response",
        response,
        message: params.message,
      }));

      session.pendingPermission = null;

      return {
        content: [{
          type: "text" as const,
          text: JSON.stringify({
            status: "response_sent",
            sessionId: session.id,
            action: params.action,
            message: `Permission ${params.action} sent to Claude Code`,
          }),
        }],
      };
    }

    return {
      content: [{
        type: "text" as const,
        text: JSON.stringify({
          status: "error",
          message: "Unable to send response - session in unexpected state",
          sessionStatus: session.status,
        }),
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

    if (!session.process) {
      return {
        content: [{
          type: "text" as const,
          text: JSON.stringify({
            status: "not_running",
            sessionId: session.id,
            currentStatus: session.status,
            message: "Session has no running process",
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
          partialOutput: session.parsedOutput.join(""),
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

    return {
      content: [{
        type: "text" as const,
        text: JSON.stringify({
          status: session.status,
          sessionId: session.id,
          output: session.parsedOutput.join(""),
          pendingPermission: session.pendingPermission,
          hasRunningProcess: !!session.process,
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
      hasOutput: s.parsedOutput.length > 0,
      hasPendingPermission: !!s.pendingPermission,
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
  console.error("Claude Code MCP server v1.2.0 started");
}

main().catch((error) => {
  console.error("Fatal error:", error);
  process.exit(1);
});
