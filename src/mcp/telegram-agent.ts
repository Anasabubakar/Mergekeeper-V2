import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { McpAgent } from "agents/mcp";
import { z } from "zod";

import { sendTelegramMessage } from "../telegram/bot-api.ts";
import {
  type TelegramMcpProps,
  validateTelegramMcpProps
} from "./connector-props.ts";

export class TelegramMcpAgent extends McpAgent<Env, unknown, TelegramMcpProps> {
  server = new McpServer({ name: "MergeKeeper Telegram", version: "2.0.0" });

  async init(): Promise<void> {
    this.server.tool(
      "send_message",
      "Send a concise MergeKeeper status or escalation message to the connected maintainer.",
      { text: z.string().trim().min(1).max(4096) },
      async ({ text }) => {
        const props = validateTelegramMcpProps(this.props);
        const result = await sendTelegramMessage({
          token: this.env.TELEGRAM_BOT_TOKEN,
          chatId: props.chatId,
          text
        });

        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      }
    );
  }
}
