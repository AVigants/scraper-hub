//========== IMPORTS ==========
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createMcpServer, hubApi } from './tools.js';

//========== VARIABLES ==========
const HUB_URL = (process.env.HUB_URL || 'http://127.0.0.1:3060').replace(/\/+$/, '');
const CLIENT_KEY = process.env.CLIENT_KEY || '';

//========== MAIN ==========
// stdout is the MCP channel: nothing else prints there (logs go to stderr). A thin client of a running hub; it never boots one.
if (!CLIENT_KEY) {
  console.error('mcp: CLIENT_KEY is required (npm run key -- client <name>)');
  process.exit(1);
}
await createMcpServer(hubApi(HUB_URL, CLIENT_KEY)).connect(new StdioServerTransport());
console.error(`mcp: stdio ready, hub ${HUB_URL}`);
