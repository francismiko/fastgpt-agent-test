import { MCPClient } from "@mastra/mcp";

// Configure MCPClient to connect to your server(s)
export const mcp = new MCPClient({
  id: "test-mcp-client",
  servers: {
    "amap-maps": {
      url: new URL(
        `https://mcp.amap.com/mcp?key=65e6cd7d82866af5f21707a7e5bc68f0`,
      ),
    },
  },
});
