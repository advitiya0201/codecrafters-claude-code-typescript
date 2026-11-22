import { readFile } from "node:fs/promises";
import { join } from "node:path";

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