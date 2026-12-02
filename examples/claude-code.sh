#!/usr/bin/env bash
set -euo pipefail

# Register PDF to MD hosted Streamable HTTP MCP server in Claude Code
claude mcp add --transport http pdf-to-md https://pdf-to-md.app/mcp \
  --header "Authorization: Bearer ${PDFTOMD_API_KEY:?Set PDFTOMD_API_KEY first}"
