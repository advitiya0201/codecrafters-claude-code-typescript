import { readFile, writeFile, readdir } from "node:fs/promises";
import { join } from "node:path";

export async function loadInvokedSkill(prompt: string): Promise<string> {
  // If the prompt doesn't start with "/", it's not a skill invocation
  if (!prompt.startsWith("/")) {
    return prompt;
  }

  // Extract the skill name and arguments
  const parts = prompt.slice(1).split(/\s+/);
  const skillName = parts[0];
  const args = parts.slice(1);
  const fullArguments = args.join(" ");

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
  const match = content.match(/^---\s*\n[\s\S]*?\n---\s*\n?([\s\S]*)$/);

  if (!match) {
    throw new Error(`Invalid skill file: ${skillFile}`);
  }

  let skillBody = match[1].trim();

  // Replace $ARGUMENTS with all passed arguments
  skillBody = skillBody.replace(/\$ARGUMENTS/g, fullArguments);

  // Replace positional arguments ($0, $1, $2, etc.)
  skillBody = skillBody.replace(/\$(\d+)/g, (_, index) => {
    return args[Number(index)] ?? "";
  });

  return skillBody;
}