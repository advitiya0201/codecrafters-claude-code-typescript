import { readFile, readdir } from "node:fs/promises";
import { join, extname } from "node:path";
import { parse } from "yaml";
import { pathToFileURL, fileURLToPath } from "node:url";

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