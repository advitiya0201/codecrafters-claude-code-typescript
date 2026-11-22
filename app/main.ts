import OpenAI from "openai";
import { readFile } from "node:fs/promises";
import { exec } from "node:child_process";
import { promisify } from "node:util";
import { join } from "node:path";
import { loadInvokedSkill, getSkills } from "./utils.ts";
import { tools } from "./constants.ts";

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

  while (true) {
    const response = await client.chat.completions.create({
      model: "anthropic/claude-haiku-4.5",
      messages: messages,
      tools: tools,
    });

    const message = response.choices[0].message;

    // Save the assistant's response to conversation history
    messages.push(message);

    // If the LLM has finished, print its final answer and exit
    if (!message.tool_calls || message.tool_calls.length === 0) {
      process.stdout.write(message.content ?? "");
      break;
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
        const skillName = args.skill_name;

        const skillFile = join(
          ".claude",
          "skills",
          skillName,
          "SKILL.md"
        );

        // Read the skill file
        const content = await readFile(skillFile, "utf-8");

        // Extract everything after the YAML frontmatter
        const match = content.match(
          /^---\s*\n[\s\S]*?\n---\s*\n?([\s\S]*)$/
        );

        if (!match) {
          throw new Error(`Invalid skill file: ${skillFile}`);
        }

        const skillBody = match[1].trim();

        // Send the skill instructions back to the LLM
        messages.push({
          role: "tool",
          tool_call_id: toolCall.id,
          content: skillBody,
        });
      }
    }
  }
}

const execAsync = promisify(exec);


main();