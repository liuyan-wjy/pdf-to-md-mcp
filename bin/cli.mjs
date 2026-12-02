#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import { createInterface } from 'node:readline';

const BASE_URL = (process.env.PDFTOMD_BASE_URL || 'https://pdf-to-md.app').replace(/\/$/, '');
const MCP_URL = `${BASE_URL}/mcp`;
const API_KEY = process.env.PDFTOMD_API_KEY || '';

function authHeaders(extra = {}) {
  const headers = { ...extra };
  if (API_KEY) headers.Authorization = `Bearer ${API_KEY}`;
  return headers;
}

function parseMcpBody(text, contentType) {
  if (!text.trim()) return null;
  if (contentType.includes('text/event-stream') || text.startsWith('event:') || text.startsWith('data:')) {
    const dataLines = text
      .split(/\r?\n/)
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trim())
      .filter(Boolean);
    if (dataLines.length === 0) return null;
    return dataLines.length === 1
      ? JSON.parse(dataLines[0])
      : dataLines.map((line) => JSON.parse(line));
  }
  return JSON.parse(text);
}

async function postMcp(payload) {
  const res = await fetch(MCP_URL, {
    method: 'POST',
    headers: authHeaders({
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    }),
    body: JSON.stringify(payload),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`MCP HTTP ${res.status}: ${text}`);
  }
  return parseMcpBody(text, res.headers.get('content-type') || '');
}

async function runDiscover() {
  const res = await postMcp({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/list',
    params: {},
  });
  console.log(JSON.stringify(res, null, 2));
}

async function runStdioBridge() {
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of rl) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let request;
    try {
      request = JSON.parse(trimmed);
    } catch (error) {
      process.stdout.write(
        `${JSON.stringify({
          jsonrpc: '2.0',
          id: null,
          error: { code: -32700, message: `Parse error: ${error.message}` },
        })}\n`
      );
      continue;
    }
    try {
      const response = await postMcp(request);
      if (response !== null && request.id !== undefined) {
        process.stdout.write(`${JSON.stringify(response)}\n`);
      }
    } catch (error) {
      if (request.id !== undefined) {
        process.stdout.write(
          `${JSON.stringify({
            jsonrpc: '2.0',
            id: request.id,
            error: { code: -32000, message: error.message },
          })}\n`
        );
      }
    }
  }
}

async function runUrl(targetUrl, renderJs) {
  const res = await fetch(`${BASE_URL}/api/v1/url-to-markdown`, {
    method: 'POST',
    headers: authHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({
      url: targetUrl,
      mainOnly: true,
      includeFrontmatter: true,
      renderJs,
    }),
  });
  const data = await res.json();
  if (!res.ok) {
    throw new Error(`URL conversion failed (${res.status}): ${JSON.stringify(data)}`);
  }
  process.stdout.write(data.markdown || JSON.stringify(data, null, 2));
}

async function runConvert(filePath, mode) {
  if (!API_KEY) {
    throw new Error('Missing PDFTOMD_API_KEY. Create one at https://pdf-to-md.app/settings/apikeys');
  }
  const bytes = await readFile(filePath);
  const form = new FormData();
  form.append('file', new Blob([bytes]), basename(filePath));

  const uploadRes = await fetch(`${BASE_URL}/api/v1/uploads`, {
    method: 'POST',
    headers: authHeaders(),
    body: form,
  });
  const upload = await uploadRes.json();
  if (!uploadRes.ok) {
    throw new Error(`Upload failed (${uploadRes.status}): ${JSON.stringify(upload)}`);
  }

  const jobRes = await fetch(`${BASE_URL}/api/v1/conversions`, {
    method: 'POST',
    headers: authHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ uploadId: upload.id, mode }),
  });
  const job = await jobRes.json();
  if (!jobRes.ok) {
    throw new Error(`Create conversion failed (${jobRes.status}): ${JSON.stringify(job)}`);
  }

  let status = job;
  for (let i = 0; i < 90; i++) {
    if (status.status === 'succeeded' || status.status === 'failed' || status.status === 'cancelled') {
      break;
    }
    await new Promise((r) => setTimeout(r, 1500));
    const pollRes = await fetch(`${BASE_URL}/api/v1/conversions/${job.id}`, {
      headers: authHeaders(),
    });
    status = await pollRes.json();
  }
  if (status.status !== 'succeeded') {
    throw new Error(`Conversion ended with status "${status.status}": ${JSON.stringify(status)}`);
  }

  const resultRes = await fetch(`${BASE_URL}/api/v1/conversions/${job.id}/result`, {
    headers: authHeaders(),
  });
  const result = await resultRes.json();
  process.stdout.write(result.markdown || JSON.stringify(result, null, 2));
}

function printHelp() {
  console.log(`pdf-to-md-mcp — Remote MCP client & CLI bridge for https://pdf-to-md.app

Commands:
  discover                              List live tools from https://pdf-to-md.app/mcp (no auth required)
  stdio                                 Bridge stdio JSON-RPC to hosted Streamable HTTP /mcp
  convert <file> [--mode standard|ocr]  Upload a local PDF/image and print Markdown (requires PDFTOMD_API_KEY)
  url <https-url> [--render-js]         Convert a public HTTPS webpage to clean Markdown
`);
}

const [, , command, arg, ...rest] = process.argv;

try {
  if (command === 'discover') {
    await runDiscover();
  } else if (command === 'stdio') {
    await runStdioBridge();
  } else if (command === 'url' && arg) {
    await runUrl(arg, rest.includes('--render-js'));
  } else if (command === 'convert' && arg) {
    const modeIdx = rest.indexOf('--mode');
    const mode = modeIdx >= 0 && rest[modeIdx + 1] ? rest[modeIdx + 1] : 'standard';
    await runConvert(arg, mode);
  } else {
    printHelp();
    process.exit(command ? 1 : 0);
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
