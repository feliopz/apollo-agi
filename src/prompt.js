import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROMPTS_DIR = path.join(__dirname, "..", "prompts");
const TOOLS_REGISTRY = path.join(__dirname, "..", "tools", "registry.json");
const SKILLS_REGISTRY = path.join(__dirname, "..", "skills", "registry.json");

function readFileSafe(p) {
  try {
    return fs.readFileSync(p, "utf8");
  } catch {
    return "";
  }
}

function readJsonSafe(p) {
  try {
    return JSON.parse(fs.readFileSync(p, "utf8"));
  } catch {
    return null;
  }
}

/**
 * Builds the TOOLS section of the prompt dynamically from the registry.
 * Single source of truth: bridge/tools/registry.json.
 */
function buildToolsSection() {
  const reg = readJsonSafe(TOOLS_REGISTRY);
  if (!reg || !Array.isArray(reg.tools)) return "";

  const mcpName = process.env.BRIDGE_MCP_NAME || "whatsapp-bridge";
  const groups = reg.groups || {};
  const byGroup = new Map();
  for (const t of reg.tools) {
    if (!byGroup.has(t.group)) byGroup.set(t.group, []);
    byGroup.get(t.group).push(t);
  }

  const lines = [`AVAILABLE TOOLS (native MCP '${mcpName}' — call DIRECTLY, no curl/bash):`];
  for (const [group, tools] of byGroup) {
    const label = groups[group] || group;
    lines.push(`• ${label}:`);
    for (const t of tools) {
      lines.push(`  - ${t.name}: ${t.summary || t.description || ""}`);
    }
  }
  return lines.join("\n");
}

/**
 * Builds the SKILLS section from the task -> skill mapping.
 */
function buildSkillsSection() {
  const reg = readJsonSafe(SKILLS_REGISTRY);
  if (!reg || !Array.isArray(reg.mappings) || reg.mappings.length === 0) return "";

  const lines = [
    "REQUIRED SKILLS (before producing the artifact, READ the mapped SKILL.md using the `skill` tool):",
  ];
  for (const m of reg.mappings) {
    lines.push(`  - ${m.task} → skill \`${m.skill}\``);
  }
  lines.push(
    "Rule: if the task falls into one of these types, reading the skill is the FIRST step, before generating any code/file.",
  );
  return lines.join("\n");
}

/**
 * Reads and concatenates prompt fragments in the defined order.
 * Files may contain {{TOOLS}}, {{SKILLS}}, {OWNER_NAME} and {AGENT_NAME}
 * placeholders which are replaced dynamically.
 */
function composeFromFiles() {
  const order = [
    "00-base.md",
    "10-whatsapp-format.md",
    "20-notify-policy.md",
    "30-permissions.md",
    "40-tools.md",
    "50-skills.md",
    "60-modes.md",
  ];
  const parts = [];
  for (const name of order) {
    const content = readFileSafe(path.join(PROMPTS_DIR, name));
    if (content.trim()) parts.push(content.trim());
  }
  let text = parts.join("\n\n");

  // Dynamic sections
  text = text.replace(/\{\{TOOLS\}\}/g, buildToolsSection());
  text = text.replace(/\{\{SKILLS\}\}/g, buildSkillsSection());

  // Identity variables from env
  const ownerName = process.env.OWNER_NAME || "Owner";
  const agentName = process.env.AGENT_NAME || "Bridge";
  text = text.replace(/\{OWNER_NAME\}/g, ownerName);
  text = text.replace(/\{AGENT_NAME\}/g, agentName);

  return text.trim();
}

/**
 * Final system prompt. Override entirely with WHATSAPP_SYSTEM_PROMPT env var.
 * Re-read on every call (cheap) to allow editing .md files without rebuilding.
 * @returns {string}
 */
export function buildSystemPrompt() {
  const override = process.env.WHATSAPP_SYSTEM_PROMPT;
  if (override && override.trim()) return override.trim();
  return composeFromFiles();
}

export default { buildSystemPrompt };
