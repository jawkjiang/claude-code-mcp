# Claude Code MCP

An MCP (Model Context Protocol) server that wraps the Claude Code CLI, enabling other AI agents to interact with Claude Code programmatically.

## Features

- **Session Management**: Start, continue, and manage multiple conversation sessions
- **Streaming Output**: Real-time output from Claude Code tasks
- **Interrupt Support**: Stop running tasks at any time (like Ctrl+C)
- **Progress Monitoring**: Check task progress and get partial outputs

## Installation

```bash
git clone https://github.com/jawkjiang/claude-code-mcp.git
cd claude-code-mcp
npm install
npm run build
```

## Prerequisites

- Node.js 18+
- [Claude Code CLI](https://claude.ai/claude-code) installed and authenticated

## Configuration

Add to your `~/.mcp.json`:

```json
{
  "mcpServers": {
    "claude-code": {
      "command": "node",
      "args": ["/path/to/claude-code-mcp/dist/index.js"]
    }
  }
}
```

## Available Tools

| Tool | Description |
|------|-------------|
| `chat` | Start a new conversation or continue an existing session |
| `interrupt` | Stop a running task (like Ctrl+C) |
| `get_output` | Get current output/progress from a session |
| `list_sessions` | List all active sessions |
| `close_session` | Close and cleanup a session |
| `get_version` | Get Claude Code CLI version |

## Usage Examples

### Basic Chat

```json
{
  "tool": "chat",
  "params": {
    "message": "Create a hello world Python script",
    "workingDirectory": "/path/to/project"
  }
}
```

Response:
```json
{
  "status": "completed",
  "sessionId": "abc-123",
  "output": "I've created hello.py with a simple hello world program.",
  "exitCode": 0
}
```

### Continue a Session

```json
{
  "tool": "chat",
  "params": {
    "sessionId": "abc-123",
    "message": "Now add command line argument support"
  }
}
```

### Monitor Progress

```json
{
  "tool": "get_output",
  "params": {
    "sessionId": "abc-123"
  }
}
```

### Interrupt a Task

```json
{
  "tool": "interrupt",
  "params": {
    "sessionId": "abc-123"
  }
}
```

## Architecture

```
Outer Agent                    claude-code-mcp                Claude Code CLI
    │                              │                              │
    │── chat(message) ────────────>│                              │
    │                              │──── spawn process ──────────>│
    │                              │                              │
    │── get_output() ─────────────>│      (streaming output)      │
    │<── partial output ──────────│<─────────────────────────────│
    │                              │                              │
    │── interrupt() ──────────────>│──── SIGINT ─────────────────>│
    │<── interrupted ─────────────│                              │
    │                              │                              │
    │── chat(sessionId, message) ─>│      (continue session)      │
    │<── response ────────────────│<─────────────────────────────│
```

## License

MIT

## Author

Created with Claude Code
