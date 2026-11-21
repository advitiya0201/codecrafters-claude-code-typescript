import OpenAI from "openai";
import { readFile, writeFile, readdir } from "node:fs/promises";
import { exec } from "node:child_process";
import { promisify } from "node:util";
import { parse } from "yaml";
import { join } from "node:path";
import { loadInvokedSkill } from "./utils.ts";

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
      tools: [
        {
          type: "function",
          function: {
            name: "Read",
            description: "Read and return the contents of a file",
            parameters: {
              type: "object",
              properties: {
                file_path: {
                  type: "string",
                  description: "The path to the file to read",
                },
              },
              required: ["file_path"],
            },
          },
        },
        {
          "type": "function",
          "function": {
            "name": "Write",
            "description": "Write content to a file",
            "parameters": {
              "type": "object",
              "required": ["file_path", "content"],
              "properties": {
                "file_path": {
                  "type": "string",
                  "description": "The path of the file to write to"
                },
                "content": {
                  "type": "string",
                  "description": "The content to write to the file"
                }
              }
            }
          }
        },
        {
          "type": "function",
          "function": {
            "name": "Bash",
            "description": "Execute a shell command",
            "parameters": {
              "type": "object",
              "required": ["command"],
              "properties": {
                "command": {
                  "type": "string",
                  "description": "The command to execute"
                }
              }
            }
          }
        },
      ],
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

      if (toolCall.function.name === "Read") {
        const args = JSON.parse(toolCall.function.arguments);
        const fileContents = await readFile(args.file_path, "utf-8");

        // Send the tool result back to the LLM
        messages.push({
          role: "tool",
          tool_call_id: toolCall.id,
          content: fileContents,
        });
      } else if (toolCall.function.name === "Write") {
        const args = JSON.parse(toolCall.function.arguments);
        const fileContents = await writeFile(args.file_path, args.content);
        // Send the tool result back to the LLM
        messages.push({
          role: "tool",
          tool_call_id: toolCall.id,
          content: "File written successfully",
        });
      } else if (toolCall.function.name === "Bash") {
        const args = JSON.parse(toolCall.function.arguments);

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
      }
    }
  }
}

const execAsync = promisify(exec);

async function getSkills() {
  const skillsDirectory = "./.claude/skills";

  let skillFolders: string[];

  try {
    skillFolders = await readdir(skillsDirectory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return [];
    }

    throw error;
  }

  const skills = [];

  for (const folder of skillFolders) {
    const skillFile = join(skillsDirectory, folder, "SKILL.md");

    const content = await readFile(skillFile, "utf-8");

    const frontmatter = content.match(/^---\s*\n([\s\S]*?)\n---/);

    if (!frontmatter) {
      continue;
    }

    const metadata = parse(frontmatter[1]);

    skills.push({
      name: metadata.name,
      description: metadata.description,
    });
  }

  return skills;
}

main();