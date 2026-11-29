import { readFile, readdir } from "node:fs/promises";
import { join, extname, relative  } from "node:path";
import { parse } from "yaml";
import { pathToFileURL, fileURLToPath } from "node:url";
import { Diagnostic, DiagnosticState, PublishDiagnosticsParams, LSPNotification, NotificationsResponse } from "./models.ts";

export async function getSkills() {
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

export async function loadInvokedSkill(prompt: string): Promise<string> {
    // If the prompt doesn't start with "/", it's not a skill invocation
    if (!prompt.startsWith("/")) {
        return prompt;
    }

    // Split the prompt into tokens
    const parts = prompt.split(/\s+/);

    // Extract all consecutive skill names at the beginning
    const skillNames: string[] = [];
    let index = 0;

    while (index < parts.length && parts[index].startsWith("/")) {
        skillNames.push(parts[index].slice(1));
        index++;
    }

    // Extract the remaining arguments
    const args = parts.slice(index);
    const fullArguments = args.join(" ");

    // Load and process each skill
    const skillBodies: string[] = [];

    for (const skillName of skillNames) {
        // Construct the path to the skill file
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

        let skillBody = match[1].trim();

        // Replace $ARGUMENTS with all passed arguments
        skillBody = skillBody.replace(/\$ARGUMENTS/g, fullArguments);

        // Replace positional arguments ($0, $1, $2, etc.)
        skillBody = skillBody.replace(/\$(\d+)/g, (_match: string, index: string) => {
            return args[Number(index)] ?? "";
        });

        skillBodies.push(skillBody);
    }

    // Combine all skill bodies
    return skillBodies.join("\n\n");
}

export async function getSkillMetadata(skillName: string) {
  const skillFile = join(".claude", "skills", skillName, "SKILL.md");

  const content = await readFile(skillFile, "utf-8");

  const match = content.match(
    /^---\s*\n([\s\S]*?)\n---\s*\n?([\s\S]*)$/
  );

  if (!match) {
    throw new Error(`Invalid skill file: ${skillFile}`);
  }

  return parse(match[1]);
}

export async function syncDocument(
  lspClient: LSPClient | null,
  documentVersions: Map<string, number>,
  absolutePath: string,
  content: string
) {
  if (!lspClient) return;

  const extension = extname(absolutePath);
  const languageId = lspClient.extensionToLanguage[extension];

  // Ignore files not supported by the language server
  if (!languageId) return;

  const uri = pathToFileURL(absolutePath).href;
  const currentVersion = documentVersions.get(uri);

  if (currentVersion === undefined) {
    // Document hasn't been opened yet
    await lspClient.notify("textDocument/didOpen", {
      textDocument: {
        uri,
        languageId,
        version: 1,
        text: content,
      },
    });
    // Record state only after successful notification
    documentVersions.set(uri, 1);
  } else {
    // Document is already open; send the complete updated content
    const newVersion = currentVersion + 1;

    await lspClient.notify("textDocument/didChange", {
      textDocument: {
        uri,
        version: newVersion,
      },
      contentChanges: [
        {
          text: content,
        },
      ],
    });

    // Advance version only after successful notification
    documentVersions.set(uri, newVersion);
  }
}

export async function collectDiagnostics(
  lspClient: LSPClient | null,
  documentVersions: Map<string, number>,
  state: DiagnosticState
): Promise<void> {
  if (!lspClient) return;

  const response = await lspClient.notifications(
    state.cursor,
    100000
  ) as NotificationsResponse;

  // Advance cursor even if there are no relevant notifications.
  state.cursor = response.cursor;

  for (const notification of response.notifications) {
    // We only care about diagnostic reports.
    if (notification.method !== "textDocument/publishDiagnostics") {
      continue;
    }

    const { uri, version, diagnostics } = notification.params;

    // If a version is supplied, it must match our latest sent version.
    if (
      version !== undefined &&
      documentVersions.get(uri) !== version
    ) {
      continue;
    }

    // Replace the previous report for this file.
    state.current.set(uri, diagnostics);
  }
}

export function getDiagnosticKey(diagnostic: Diagnostic): string {
  return JSON.stringify({
    start: diagnostic.range.start,
    end: diagnostic.range.end,
    message: diagnostic.message,
    severity: diagnostic.severity,
    source: diagnostic.source,
    code: diagnostic.code,
  });
}

export function getNewDiagnostics(state: DiagnosticState): string {
  const newReports: string[] = [];

  for (const [uri, diagnostics] of state.current.entries()) {
    const previousShown = state.shown.get(uri) ?? new Set<string>();

    const currentKeys = new Set<string>();
    const newIssues: string[] = [];

    for (const diagnostic of diagnostics) {
      const key = getDiagnosticKey(diagnostic);
      currentKeys.add(key);

      if (!previousShown.has(key)) {
        const line = diagnostic.range.start.line + 1;
        const character = diagnostic.range.start.character + 1;

        newIssues.push(
          `  [Line ${line}:${character}] ${diagnostic.message}`
        );
      }
    }

    // Remember the current report for the next comparison.
    // This also clears previously shown issues that have disappeared.
    state.shown.set(uri, currentKeys);

    if (newIssues.length > 0) {
      const filePath = relative(process.cwd(), fileURLToPath(uri));

      newReports.push(
        `${filePath}:\n${newIssues.join("\n")}`
      );
    }
  }

  if (newReports.length === 0) {
    return "";
  }

  return [
    "<new-diagnostics>",
    "The following new diagnostic issues were detected:",
    "",
    ...newReports,
    "</new-diagnostics>",
  ].join("\n");
}

export function appendDiagnosticsToLatestToolResult(
  messages: OpenAI.Chat.Completions.ChatCompletionMessageParam[],
  diagnostics: string
) {
  if (!diagnostics) return;

  // Find the latest tool result.
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];

    if (message.role === "tool") {
      message.content = `${message.content}\n\n${diagnostics}`;
      return;
    }
  }
}