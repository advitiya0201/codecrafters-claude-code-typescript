import OpenAI from "openai";
import { readFile, writeFile } from "node:fs/promises";
import { exec } from "node:child_process";
import { promisify } from "node:util";
import { join } from "node:path";
import { loadInvokedSkill, getSkills, getSkillMetadata } from "./utils.ts";
import { tools, lspTool } from "./constants.ts";
import { LSPClient } from "./lsp_client.ts";

async function main() {
  const [, , flag, prompt] = process.argv;
  const apiKey = process.env.OPENROUTER_API_KEY;
  const baseURL =
    process.env.OPENROUTER_BASE_URL ?? "https://openrouter.ai/api/v1";

  if (!apiKey) {
    throw new Error("OPENROUTER_API_KEY is not set");
  }
  if (flag !== "-p" || !prompt) {
    throw new Error("error: -p flag is required");
  }

  const client = new OpenAI({
    apiKey: apiKey,
    baseURL: baseURL,
  });

  const lspClient = await LSPClient.fromEnvironment();

  const skills = await getSkills();

  const skillsPrompt = skills
    .map((skill) => `- ${skill.name}: ${skill.description}`)
    .join("\n");

  const userPrompt = await loadInvokedSkill(prompt);

  const messages: OpenAI.Chat.Completions.ChatCompletionMessageParam[] = [
    {
      role: "user",
      content: userPrompt,
    },
    {
      role: "system",
      content: `You have access to the following skills: ${skillsPrompt}`,
    },
  ];

  const response = await runAgent(client, lspClient, messages);
  process.stdout.write(response);
}

const execAsync = promisify(exec);

async function runAgent(
  client: OpenAI,
  lspClient: Awaited<ReturnType<typeof LSPClient.fromEnvironment>>,
  messages: OpenAI.Chat.Completions.ChatCompletionMessageParam[]) {
  while (true) {
    const availableTools = lspClient
      ? [...tools, lspTool]
      : tools;
    const response = await client.chat.completions.create({
      model: "anthropic/claude-haiku-4.5",
      messages: messages,
      tools: availableTools,
    });

    const message = response.choices[0].message;

    // Save the assistant's response to conversation history
    messages.push(message);

    // If the LLM has finished, print its final answer and exit
    if (!message.tool_calls || message.tool_calls.length === 0) {
      return message.content ?? "";
    }

    // Execute requested tools
    for (const toolCall of message.tool_calls) {
      if (toolCall.type !== "function") {
        continue;
      }
      const args = JSON.parse(toolCall.function.arguments);

      if (toolCall.function.name === "Read") {
        const fileContents = await readFile(args.file_path, "utf-8");
        // Send the tool result back to the LLM
        messages.push({
          role: "tool",
          tool_call_id: toolCall.id,
          content: fileContents,
        });
      } else if (toolCall.function.name === "Write") {
        const fileContents = await writeFile(args.file_path, args.content);
        // Send the tool result back to the LLM
        messages.push({
          role: "tool",
          tool_call_id: toolCall.id,
          content: "File written successfully",
        });
      } else if (toolCall.function.name === "Bash") {

        let commandOutput = "";

        try {
          const { stdout, stderr } = await execAsync(args.command);
          commandOutput = stdout + stderr;
        } catch (error) {
          const execError = error as {
            stdout?: string;
            stderr?: string;
            message?: string;
          };

          commandOutput =
            (execError.stdout ?? "") +
            (execError.stderr ?? "") +
            (execError.message ?? "");
        }

        messages.push({
          role: "tool",
          tool_call_id: toolCall.id,
          content: commandOutput,
        });
      } else if (toolCall.function.name === "Skill") {
        const args = JSON.parse(toolCall.function.arguments);

        const skillName = args.name;
        const skillArgs = args.args ?? "";

        const skillPrompt = `/${skillName} ${skillArgs}`;

        const skillContent = await loadInvokedSkill(skillPrompt);

        const metadata = await getSkillMetadata(skillName);

        let result: string;

        if (metadata.context === "fork") {
          const subAgentMessages: OpenAI.Chat.Completions.ChatCompletionMessageParam[] = [
            {
              role: "user",
              content: skillContent,
            },
          ];

          const subAgentResponse = await runAgent(
            client,
            lspClient,
            subAgentMessages
          );
          result = `Skill ${skillName} ran in a separate context and returned: ${subAgentResponse}`;
        } else {
          result = skillContent;
        }

        messages.push({
          role: "tool",
          tool_call_id: toolCall.id,
          content: result,
        });
      } else if (toolCall.function.name === "LSP") {
        messages.push({
          role: "tool",
          tool_call_id: toolCall.id,
          content: "LSP is not implemented yet",
        });
      }
    }
  }
}
main();