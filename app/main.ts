import OpenAI from "openai";
import { readFile, writeFile } from "node:fs/promises";
import { exec } from "node:child_process";
import { promisify } from "node:util";
import { join, resolve, extname, relative } from "node:path";
import { loadInvokedSkill, getSkills, getSkillMetadata, syncDocument, collectDiagnostics, getNewDiagnostics, appendDiagnosticsToLatestToolResult } from "./utils.ts";
import { tools, lspTool } from "./constants.ts";
import { LSPClient } from "./lsp_client.ts";
import { pathToFileURL, fileURLToPath } from "node:url";
import { Diagnostic, DiagnosticState, PublishDiagnosticsParams, LSPNotification, NotificationsResponse } from "./models.ts";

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
  const documentVersions = new Map<string, number>();

  const diagnosticState: DiagnosticState = {
    cursor: 0,
    current: new Map(),
    shown: new Map(),
  };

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

  const response = await runAgent(
    client,
    lspClient,
    messages,
    documentVersions,
    diagnosticState
  );
  process.stdout.write(response);
}

const execAsync = promisify(exec);

async function runAgent(
  client: OpenAI,
  lspClient: Awaited<ReturnType<typeof LSPClient.fromEnvironment>>,
  messages: OpenAI.Chat.Completions.ChatCompletionMessageParam[],
  documentVersions: Map<string, number>,
  diagnosticState: DiagnosticState) {
  while (true) {
    const availableTools = lspClient
      ? [...tools, lspTool]
      : tools;

    // Collect any new diagnostics before asking the model.
    await collectDiagnostics(
      lspClient,
      documentVersions,
      diagnosticState
    );

    const hasToolResult = messages.some(
      message => message.role === "tool"
    );

    const newDiagnostics = getNewDiagnostics(
      diagnosticState,
      hasToolResult
    );
    appendDiagnosticsToLatestToolResult(
      messages,
      newDiagnostics
    );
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
        try {
          const fileContents = await readFile(args.file_path, "utf-8");
          // Send the tool result back to the LLM
          messages.push({
            role: "tool",
            tool_call_id: toolCall.id,
            content: fileContents,
          });

        } catch (error) {
          messages.push({
            role: "tool",
            tool_call_id: toolCall.id,
            content: `Error reading file: ${(error as Error).message}`,
          });

        }
      } else if (toolCall.function.name === "Write") {
        const absolutePath = resolve(args.file_path);

        // First save the file to disk
        await writeFile(absolutePath, args.content);

        // Then synchronize the saved contents with LSP
        await syncDocument(
          lspClient,
          documentVersions,
          absolutePath,
          args.content
        );

        // Only now return the tool result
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
            subAgentMessages,
            documentVersions,
            diagnosticState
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
        if (!lspClient) {
          throw new Error("LSP client is not configured");
        }

        const { operation, filePath, line, character } = args;

        // Resolve the file path and read its contents
        const absolutePath = resolve(filePath);
        const fileContents = await readFile(absolutePath, "utf-8");
        const uri = pathToFileURL(absolutePath).href;

        // Open the document only if it hasn't been opened before
        if (!documentVersions.has(uri)) {
          await syncDocument(
            lspClient,
            documentVersions,
            absolutePath,
            fileContents
          );
        }
        if (operation === "goToDefinition") {

          // Ask the language server for the definition
          const definition = await lspClient.request(
            "textDocument/definition",
            {
              textDocument: { uri },
              position: {
                line: line - 1,
                character: character - 1,
              },
            }
          ) as {
            uri: string;
            range: {
              start: {
                line: number;
                character: number;
              };
            };
          };

          // Convert the returned URI into a relative file path
          const definitionPath = fileURLToPath(definition.uri);
          const relativePath = relative(process.cwd(), definitionPath);

          // Convert the returned position to one-based indexing
          const result =
            `Defined in ${relativePath}:${definition.range.start.line + 1}:${definition.range.start.character + 1}`;

          messages.push({
            role: "tool",
            tool_call_id: toolCall.id,
            content: result,
          });
        } else if (operation === "findReferences") {
          const references = await lspClient.request(
            "textDocument/references",
            {
              textDocument: { uri },
              position: {
                line: line - 1,
                character: character - 1,
              },
              context: {
                includeDeclaration: true,
              },
            }
          ) as {
            uri: string;
            range: {
              start: {
                line: number;
                character: number;
              };
            };
          }[];

          if (references.length === 0) {
            messages.push({
              role: "tool",
              tool_call_id: toolCall.id,
              content: "No references found.",
            });

            continue;
          }

          const groupedReferences = new Map<string, string[]>();

          for (const reference of references) {
            // Convert URI to absolute filesystem path
            const absoluteReferencePath = fileURLToPath(reference.uri);

            // Convert to path relative to agent's working directory
            const relativePath = relative(
              process.cwd(),
              absoluteReferencePath
            );

            // Convert zero-based position to one-based position
            const line = reference.range.start.line + 1;
            const character = reference.range.start.character + 1;

            // Get existing references for this file
            if (!groupedReferences.has(relativePath)) {
              groupedReferences.set(relativePath, []);
            }

            groupedReferences.get(relativePath)!.push(
              `  Line ${line}:${character}`
            );
          }

          const result = [
            `Found ${references.length} references across ${groupedReferences.size} files:`,
            "",
            ...Array.from(groupedReferences.entries()).flatMap(
              ([file, locations]) => [
                `${file}:`,
                ...locations,
                "",
              ]
            ),
          ].join("\n");
          messages.push({
            role: "tool",
            tool_call_id: toolCall.id,
            content: result,
          });
        }
      }
    }
  }
}
main();