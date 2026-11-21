import { readFile, writeFile, readdir } from "node:fs/promises";
import { join } from "node:path";

export async function loadInvokedSkill(prompt: string): Promise<string> {
  // If the prompt doesn't start with "/", it's not a skill invocation
  if (!prompt.startsWith("/")) {
    return prompt;
  }

  // Extract the skill name from the prompt
  const skillName = prompt.slice(1).split(/\s+/)[0];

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

  return match[1].trim();
}