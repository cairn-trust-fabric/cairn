/**
 * mcpClient.js
 * ------------
 * Local Gateway Capability Provider Interface.
 * Standardized format for external MCP gateways to register capabilities into ToolRegistry.
 */

export class GatewayClient {
    constructor(name, url) {
        this.name = name;
        this.url = url;
        this.connected = false;
    }

    getTools() {
        return [];
    }

    async checkStatus() {
        return false;
    }

    async callTool(name, args) {
        return `Tool '${name}' is not registered on local gateway.`;
    }
}
