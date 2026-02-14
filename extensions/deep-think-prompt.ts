/**
 * Deep Think Prompt Builder
 *
 * Scans a codebase, gathers key files (PRDs, schemas, specs, configs,
 * memory, progress logs), and assembles them into a single .md file
 * designed as a comprehensive prompt for deep-research models
 * (Gemini Deep Think, GPT-5.2 Pro Extended/Deep Research, Claude with extended thinking, etc.).
 *
 * Usage:
 *   /deep-think-prompt                         — interactive wizard
 *   /deep-think-prompt /path/to/codebase       — scan specific directory
 *   /deep-think-prompt --preset full            — include everything
 *   /deep-think-prompt --preset lean            — key files only
 *   /deep-think-prompt --preset focused         — minimal context, max depth
 *   /deep-think-prompt --preset debug           — failure-driven (include tests + source)
 *
 * The LLM can also call the `deep_think_prompt` tool directly.
 *
 * ## Prompting Best Practices (from 19 rounds of Gemini Deep Think)
 *
 * 1. LEAD WITH FAILURE — concrete data > aspirations
 * 2. FOCUSED CONTEXT — 20-90KB beats 1MB+. Include only files that change decisions.
 * 3. UNCONSTRAINED SOLUTIONS — don't prescribe output structure
 * 4. SOURCE CODE > DESCRIPTIONS — pipe real files, never summarize
 * 5. ONE OBJECTIVE PER PROMPT — multiple goals = all mediocre
 * 6. EMPIRICAL CONSTRAINTS — measured test results eliminate wasted reasoning
 */

import type { ExtensionAPI, ExtensionContext } from "@mariozechner/pi-coding-agent";
import { Type } from "@sinclair/typebox";
import * as fs from "node:fs";
import * as path from "node:path";
import * as child_process from "node:child_process";

// ── Types ──────────────────────────────────────────────────────────

interface FileEntry {
  relPath: string;
  absPath: string;
  category: string;
  sizeBytes: number;
}

interface CategoryBucket {
  tag: string;
  label: string;
  files: FileEntry[];
  totalBytes: number;
}

interface ScanResult {
  root: string;
  categories: CategoryBucket[];
  totalFiles: number;
  totalBytes: number;
}

interface PromptConfig {
  root: string;
  outputPath: string;
  mission: string;
  questions: string[];
  categories: Record<string, boolean>;
  maxFileSizeKB: number;
  excludePatterns: string[];
}

// ── Mission templates (based on 19 rounds of Gemini Deep Think) ────
//
// These encode the prompting patterns that produced the best output:
// - Lead with failure data, not aspirations
// - Narrow the problem, leave the solution open
// - One objective per prompt

const MISSION_TEMPLATES: Record<string, { label: string; mission: string }> = {
  review: {
    label: "Architecture Review (find what's wrong)",
    mission:
      "Review this codebase with maximum depth. Do not summarize what it does — I know what it does.\n\n" +
      "Find:\n" +
      "- Architectural mistakes that will hurt at scale\n" +
      "- Over-engineering that should be deleted\n" +
      "- Missing capabilities that competitors have\n" +
      "- Security vulnerabilities\n" +
      "- Performance traps\n\n" +
      "For each finding: cite the exact file path, explain why it's wrong, and design the fix. Write code for the fix.",
  },
  debug: {
    label: "Debug a Specific Failure (root-cause + fix)",
    mission:
      "Something is broken. I'm giving you the relevant source files and the failure data.\n\n" +
      "[DESCRIBE THE FAILURE HERE — include error messages, test output, reproduction steps]\n\n" +
      "[DESCRIBE WHAT YOU'VE ALREADY TRIED AND WHY IT DIDN'T WORK]\n\n" +
      "Deliverables: complete, production-ready replacement files. Not pseudocode. " +
      "Not \"exercise for the reader.\" Every edge case handled.",
  },
  design: {
    label: "Design Something New (unconstrained architecture)",
    mission:
      "I need you to design something that doesn't exist yet.\n\n" +
      "[DESCRIBE THE PROBLEM — what's broken or missing in the current system]\n\n" +
      "[DESCRIBE THE CONSTRAINTS — what can't change, what must work with what]\n\n" +
      "Go as deep as you can. Don't ask what approach I prefer — pick the best one and commit to it. " +
      "Write the code. Write the schemas. Write whatever you need to make this real.\n\n" +
      "I have unlimited engineering capacity to implement whatever you design.",
  },
  redteam: {
    label: "Red Team / Security Audit (attack + fix)",
    mission:
      "You designed this system. Now destroy it. Be the attacker. Be the well-funded competitor.\n\n" +
      "For each attack vector:\n" +
      "1. Describe the attack in detail\n" +
      "2. Estimate difficulty (trivial / moderate / hard / theoretical)\n" +
      "3. Estimate impact (low / medium / high / catastrophic)\n" +
      "4. Design the fix\n" +
      "5. Write the code for the fix\n\n" +
      "If you find fewer than 5 real attack vectors, you're not going deep enough.",
  },
  implement: {
    label: "Implement from Spec (constrained code generation)",
    mission:
      "I need production-ready implementation files.\n\n" +
      "[PASTE THE SPEC / INTERFACE / API CONTRACT HERE]\n\n" +
      "Constraints:\n" +
      "[LIST PLATFORM, LANGUAGE, PERFORMANCE, SECURITY CONSTRAINTS]\n\n" +
      "Deliverables: complete source files, ready to drop into the codebase. " +
      "Include error handling, edge cases, and comments explaining non-obvious decisions.",
  },
  custom: {
    label: "Custom mission (write your own)",
    mission: "",
  },
};

// ── File categories and their discovery patterns ───────────────────

const CATEGORY_DEFS: Array<{
  tag: string;
  label: string;
  patterns: string[];
  globs: string[];
  description: string;
}> = [
  {
    tag: "prds",
    label: "Product Requirement Documents",
    patterns: ["**/prds/*.md", "**/prd.md", "**/PRD.md", "**/PRD_*.md"],
    globs: ["prds"],
    description: "Product requirements, feature specs, user stories",
  },
  {
    tag: "prd_trackers",
    label: "PRD Trackers (prd.json)",
    patterns: ["**/prd.json"],
    globs: ["prd.json"],
    description: "Story-level acceptance trackers with pass/fail status",
  },
  {
    tag: "progress",
    label: "Progress Logs",
    patterns: ["**/progress.txt", "**/progress.md", "**/CHANGELOG.md"],
    globs: ["progress"],
    description: "Execution logs, deployment evidence, change history",
  },
  {
    tag: "specs",
    label: "Specifications",
    patterns: ["**/specs/**/*.md", "**/spec.md", "**/SPEC_*.md", "**/*_SPEC_*.md", "**/*_v*.md"],
    globs: ["specs"],
    description: "Technical specifications, protocol definitions, API contracts",
  },
  {
    tag: "schemas",
    label: "JSON Schemas",
    patterns: ["**/schema/**/*.json", "**/schemas/**/*.json", "**/*.schema.json"],
    globs: ["schema", "schemas"],
    description: "Data models, validation schemas, API shapes",
  },
  {
    tag: "roadmaps",
    label: "Roadmaps",
    patterns: ["**/roadmaps/**/*.md", "**/roadmap.md", "**/ROADMAP*.md"],
    globs: ["roadmaps"],
    description: "Execution plans, phase definitions, milestone tracking",
  },
  {
    tag: "architecture",
    label: "Architecture Docs",
    patterns: [
      "**/ARCHITECTURE.md", "**/DESIGN*.md", "**/INTERCONNECTION.md",
      "**/foundations/**/*.md", "**/architecture/**/*.md",
    ],
    globs: ["foundations", "architecture"],
    description: "System architecture, service dependencies, design decisions",
  },
  {
    tag: "configs",
    label: "Service Configs",
    patterns: [
      "**/wrangler.toml", "**/package.json", "**/tsconfig.json",
      "**/.env.example", "**/Dockerfile", "**/docker-compose*.yml",
    ],
    globs: [],
    description: "Deployment configs, dependencies, infrastructure definitions",
  },
  {
    tag: "readmes",
    label: "READMEs",
    patterns: ["**/README.md", "**/readme.md"],
    globs: [],
    description: "Service/package descriptions and setup instructions",
  },
  {
    tag: "memory",
    label: "Memory / Context Files",
    patterns: [
      "**/MEMORY.md", "**/memory/*.md", "**/AGENTS.md",
      "**/SOUL.md", "**/USER.md", "**/STRATEGIC_PLAN.md",
      "**/CONTRIBUTING.md",
    ],
    globs: ["memory"],
    description: "Agent memory, workspace context, strategic plans",
  },
  {
    tag: "source_key",
    label: "Key Source Files (index/entry points)",
    patterns: [
      "**/src/index.ts", "**/src/index.js", "**/src/main.ts",
      "**/src/app.ts", "**/src/server.ts",
    ],
    globs: [],
    description: "Service entry points and main source files",
  },
  {
    tag: "tests",
    label: "Test Files",
    patterns: ["**/test/**/*.ts", "**/test/**/*.js", "**/*.test.ts", "**/*.spec.ts"],
    globs: ["test"],
    description: "Test suites showing expected behavior and edge cases",
  },
  {
    tag: "migrations",
    label: "Database Migrations",
    patterns: ["**/migrations/*.sql", "**/migrations/*.ts"],
    globs: ["migrations"],
    description: "Schema evolution, data model history",
  },
  {
    tag: "ci_cd",
    label: "CI/CD Workflows",
    patterns: [
      "**/.github/workflows/*.yml", "**/.github/workflows/*.yaml",
      "**/.gitlab-ci.yml", "**/Jenkinsfile",
    ],
    globs: [".github/workflows"],
    description: "Build, test, and deployment pipelines",
  },
  {
    tag: "scripts",
    label: "Scripts & Tooling",
    patterns: ["**/scripts/**/*.ts", "**/scripts/**/*.mjs", "**/scripts/**/*.sh"],
    globs: ["scripts"],
    description: "Build scripts, smoke tests, automation tooling",
  },
];

// ── Core logic ─────────────────────────────────────────────────────

function execSync(cmd: string, cwd: string): string {
  try {
    return child_process.execSync(cmd, {
      cwd,
      encoding: "utf-8",
      timeout: 30_000,
      maxBuffer: 10 * 1024 * 1024,
    }).trim();
  } catch {
    return "";
  }
}

function scanCodebase(root: string, config: PromptConfig): ScanResult {
  const seenPaths = new Set<string>();
  const categories: CategoryBucket[] = [];

  for (const def of CATEGORY_DEFS) {
    if (config.categories[def.tag] === false) continue;

    const bucket: CategoryBucket = {
      tag: def.tag,
      label: def.label,
      files: [],
      totalBytes: 0,
    };

    // Use find to discover files matching patterns
    for (const pattern of def.patterns) {
      const files = findFiles(root, pattern, config);
      for (const absPath of files) {
        if (seenPaths.has(absPath)) continue;
        seenPaths.add(absPath);

        try {
          const stat = fs.statSync(absPath);
          if (stat.size > config.maxFileSizeKB * 1024) continue;
          if (stat.size === 0) continue;

          const relPath = path.relative(root, absPath);
          if (shouldExclude(relPath, config.excludePatterns)) continue;

          bucket.files.push({
            relPath,
            absPath,
            category: def.tag,
            sizeBytes: stat.size,
          });
          bucket.totalBytes += stat.size;
        } catch {
          // Skip files we can't stat
        }
      }
    }

    // Sort files within bucket for deterministic output
    bucket.files.sort((a, b) => a.relPath.localeCompare(b.relPath));
    if (bucket.files.length > 0) {
      categories.push(bucket);
    }
  }

  const totalFiles = categories.reduce((s, c) => s + c.files.length, 0);
  const totalBytes = categories.reduce((s, c) => s + c.totalBytes, 0);

  return { root, categories, totalFiles, totalBytes };
}

function findFiles(root: string, pattern: string, config: PromptConfig): string[] {
  // Convert glob pattern to find command
  const excludes = [
    "node_modules", ".git", "dist", "build", ".next", ".turbo",
    "__pycache__", ".venv", "vendor", "target", ".cache",
    "coverage", ".nyc_output",
  ];

  const excludeArgs = excludes.map(d => `-not -path '*/${d}/*'`).join(" ");

  // Convert glob to -name / -path patterns
  let findPattern: string;
  if (pattern.startsWith("**/")) {
    const rest = pattern.slice(3);
    if (rest.includes("/")) {
      // e.g., **/prds/*.md → -path '*/prds/*.md'
      findPattern = `-path '*/${rest}'`;
    } else {
      // e.g., **/prd.json → -name 'prd.json'
      findPattern = `-name '${rest}'`;
    }
  } else {
    findPattern = `-path '${pattern}'`;
  }

  const cmd = `find "${root}" -type f ${findPattern} ${excludeArgs} 2>/dev/null`;
  const output = execSync(cmd, root);
  return output ? output.split("\n").filter(Boolean) : [];
}

function shouldExclude(relPath: string, patterns: string[]): boolean {
  for (const pattern of patterns) {
    if (relPath.includes(pattern)) return true;
  }
  return false;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function fenceForFile(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  const map: Record<string, string> = {
    ".ts": "typescript", ".tsx": "typescript", ".js": "javascript",
    ".jsx": "javascript", ".json": "json", ".md": "markdown",
    ".sql": "sql", ".sh": "bash", ".yml": "yaml", ".yaml": "yaml",
    ".toml": "toml", ".py": "python", ".rs": "rust", ".go": "go",
    ".css": "css", ".html": "html", ".dockerfile": "dockerfile",
    ".mjs": "javascript",
  };
  return map[ext] || "";
}

function buildPromptFile(scan: ScanResult, config: PromptConfig): string {
  const lines: string[] = [];

  // ── Header ──
  lines.push(`# Deep Think Prompt — ${path.basename(config.root)}`);
  lines.push("");
  lines.push(`> Generated ${new Date().toISOString()}`);
  lines.push(`> Root: \`${config.root}\``);
  lines.push(`> Files: ${scan.totalFiles} | Size: ${formatBytes(scan.totalBytes)}`);
  lines.push("");

  // ── Mission ──
  lines.push("## Mission");
  lines.push("");
  lines.push(config.mission);
  lines.push("");

  // ── Questions ──
  if (config.questions.length > 0) {
    lines.push("## Key Questions");
    lines.push("");
    for (const q of config.questions) {
      lines.push(`- ${q}`);
    }
    lines.push("");
  }

  // ── Table of Contents ──
  lines.push("## Contents");
  lines.push("");
  lines.push("| Section | Files | Size |");
  lines.push("|---------|------:|-----:|");
  for (const cat of scan.categories) {
    lines.push(`| ${cat.label} | ${cat.files.length} | ${formatBytes(cat.totalBytes)} |`);
  }
  lines.push(`| **Total** | **${scan.totalFiles}** | **${formatBytes(scan.totalBytes)}** |`);
  lines.push("");

  // ── File index ──
  lines.push("## File Index");
  lines.push("");
  for (const cat of scan.categories) {
    lines.push(`### ${cat.label} (${cat.files.length} files, ${formatBytes(cat.totalBytes)})`);
    lines.push("");
    for (const f of cat.files) {
      lines.push(`- \`${f.relPath}\` (${formatBytes(f.sizeBytes)})`);
    }
    lines.push("");
  }

  // ── Full file contents in XML-tagged sections ──
  lines.push("---");
  lines.push("");
  lines.push("## Full File Contents");
  lines.push("");
  lines.push("All files below are included **in full**, unedited. Read them completely before forming your analysis.");
  lines.push("");

  for (const cat of scan.categories) {
    lines.push(`<${cat.tag}>`);
    lines.push("");

    for (const f of cat.files) {
      lines.push(`### ${f.relPath}`);
      const fence = fenceForFile(f.relPath);
      lines.push("```" + fence);
      try {
        const content = fs.readFileSync(f.absPath, "utf-8");
        lines.push(content.replace(/\n$/, ""));  // Trim trailing newline
      } catch (e: any) {
        lines.push(`[Error reading file: ${e.message}]`);
      }
      lines.push("```");
      lines.push("");
    }

    lines.push(`</${cat.tag}>`);
    lines.push("");
  }

  // ── Closing instructions (optimized from 19 rounds of Deep Think) ──
  lines.push("---");
  lines.push("");
  lines.push("## Instructions");
  lines.push("");
  lines.push("You have been given the **complete source of truth** for this project.");
  lines.push("Every relevant file is included above in full. Do not assume or hallucinate content beyond what is provided.");
  lines.push("");
  lines.push("Think as deeply as you can. Take your time. Challenge everything.");
  lines.push("");
  lines.push("**Ground rules:**");
  lines.push("- Cite exact file paths when making claims about the code.");
  lines.push("- If you find a bug or flaw, write the fix — not just a description of the fix.");
  lines.push("- Do not hedge. Make definitive architectural choices and commit to them.");
  lines.push("- Do not prescribe your own output structure. Let the answer take whatever shape it needs.");
  lines.push("- If you write code, write complete production-ready files. No pseudocode, no stubs, no TODOs.");
  lines.push("");

  return lines.join("\n");
}

// ── Extension ──────────────────────────────────────────────────────

export default function deepThinkPromptExtension(pi: ExtensionAPI) {
  // ── Shared builder logic (used by both command and tool) ──

  async function runInteractive(
    ctx: ExtensionContext,
    initialRoot?: string,
    preset?: string,
  ): Promise<string | null> {
    // 1. Determine root directory
    let root = initialRoot || ctx.cwd;
    if (!fs.existsSync(root)) {
      ctx.ui.notify(`Directory not found: ${root}`, "error");
      return null;
    }
    root = path.resolve(root);

    ctx.ui.setStatus("deep-think", ctx.ui.theme.fg("accent", "scanning..."));

    // 2. Initial scan with all categories enabled
    const defaultConfig: PromptConfig = {
      root,
      outputPath: path.join(root, "deep-think-prompt.md"),
      mission: "",
      questions: [],
      categories: Object.fromEntries(CATEGORY_DEFS.map(d => [d.tag, true])),
      maxFileSizeKB: 512,
      excludePatterns: [
        "node_modules", ".git", "dist", "build",
        "package-lock.json", "yarn.lock", "pnpm-lock.yaml",
        ".DS_Store", "fixtures/", "sample-output/",
      ],
    };

    // Apply preset
    if (preset === "lean") {
      // Only key architecture files
      const leanCategories = [
        "prds", "specs", "schemas", "architecture", "readmes", "roadmaps",
      ];
      for (const key of Object.keys(defaultConfig.categories)) {
        defaultConfig.categories[key] = leanCategories.includes(key);
      }
    } else if (preset === "focused") {
      // Minimal context for maximum depth — only entry points + specs
      // Based on finding: 21KB focused prompt >> 1.3MB dump
      const focusedCategories = ["source_key", "specs", "schemas"];
      for (const key of Object.keys(defaultConfig.categories)) {
        defaultConfig.categories[key] = focusedCategories.includes(key);
      }
    } else if (preset === "debug") {
      // Failure-driven: source code + tests + configs (no docs/roadmaps)
      const debugCategories = [
        "source_key", "tests", "configs", "schemas",
      ];
      for (const key of Object.keys(defaultConfig.categories)) {
        defaultConfig.categories[key] = debugCategories.includes(key);
      }
    }
    // "full" preset keeps all defaults (everything enabled)

    const scan = scanCodebase(root, defaultConfig);

    if (scan.totalFiles === 0) {
      ctx.ui.notify("No files found. Check the root directory.", "error");
      ctx.ui.setStatus("deep-think", undefined);
      return null;
    }

    // 3. Show scan results and let user configure
    const summaryLines = scan.categories.map(
      c => `  ${c.files.length.toString().padStart(4)} files  ${formatBytes(c.totalBytes).padStart(8)}  ${c.label}`
    );

    ctx.ui.notify(
      `Scanned ${root}\n` +
      `Found ${scan.totalFiles} files (${formatBytes(scan.totalBytes)})\n\n` +
      summaryLines.join("\n"),
      "info",
    );

    // 4. Select mission template (based on 19 rounds of Gemini Deep Think learnings)
    const templateKeys = Object.keys(MISSION_TEMPLATES);
    const templateLabels = templateKeys.map(k => MISSION_TEMPLATES[k].label);
    const selectedTemplate = await ctx.ui.select(
      "Mission type (what kind of Deep Think prompt?)",
      templateLabels,
    );

    const templateKey = selectedTemplate
      ? templateKeys[templateLabels.indexOf(selectedTemplate)] || "custom"
      : "custom";
    const templateMission = MISSION_TEMPLATES[templateKey]?.mission || "";

    const mission = await ctx.ui.editor(
      "Mission / Instructions",
      templateMission ||
      "Perform a comprehensive architectural review of this codebase.\n\n" +
      "Identify:\n" +
      "- Architectural strengths and weaknesses\n" +
      "- Redundancies and over-engineering\n" +
      "- Missing capabilities\n" +
      "- Recommendations for improvement\n\n" +
      "Be specific, cite file paths, and challenge assumptions.",
    );

    if (!mission?.trim()) {
      ctx.ui.notify("Cancelled — no mission provided.", "info");
      ctx.ui.setStatus("deep-think", undefined);
      return null;
    }
    defaultConfig.mission = mission.trim();

    // 5. Ask for questions
    const questionsText = await ctx.ui.editor(
      "Key Questions (one per line, or leave empty)",
      "",
    );

    if (questionsText?.trim()) {
      defaultConfig.questions = questionsText
        .split("\n")
        .map(l => l.trim())
        .filter(l => l.length > 0 && !l.startsWith("#"));
    }

    // 6. Let user toggle categories if not preset
    if (!preset) {
      const toggleChoice = await ctx.ui.select(
        `Include all ${scan.categories.length} categories? (${formatBytes(scan.totalBytes)} total)`,
        [
          "Include all — build the full prompt",
          "Customize — toggle categories on/off",
        ],
      );

      if (toggleChoice?.startsWith("Customize")) {
        // Let them deselect categories
        for (const cat of scan.categories) {
          const include = await ctx.ui.confirm(
            cat.label,
            `${cat.files.length} files, ${formatBytes(cat.totalBytes)}\nInclude in prompt?`,
          );
          if (!include) {
            defaultConfig.categories[cat.tag] = false;
          }
        }

        // Re-scan with updated categories
        const filtered = scanCodebase(root, defaultConfig);
        Object.assign(scan, filtered);
      }
    }

    // 7. Choose output path
    const defaultOutput = path.join(root, "deep-think-prompt.md");
    const outputChoice = await ctx.ui.input(
      "Output file path",
      defaultOutput,
    );
    defaultConfig.outputPath = outputChoice?.trim() || defaultOutput;

    // 8. Build the prompt
    ctx.ui.setStatus("deep-think", ctx.ui.theme.fg("warning", "building..."));

    const prompt = buildPromptFile(scan, defaultConfig);

    // 9. Write to disk
    fs.writeFileSync(defaultConfig.outputPath, prompt, "utf-8");

    const stat = fs.statSync(defaultConfig.outputPath);
    const lineCount = prompt.split("\n").length;

    ctx.ui.notify(
      `Prompt written to:\n${defaultConfig.outputPath}\n\n` +
      `${lineCount.toLocaleString()} lines, ${formatBytes(stat.size)}\n` +
      `${scan.totalFiles} files across ${scan.categories.length} categories`,
      "info",
    );

    ctx.ui.setStatus("deep-think", undefined);
    return defaultConfig.outputPath;
  }

  // Non-interactive builder for the tool
  async function runNonInteractive(params: {
    root: string;
    outputPath?: string;
    mission?: string;
    questions?: string[];
    categories?: string[];
    excludeCategories?: string[];
    maxFileSizeKB?: number;
    excludePatterns?: string[];
  }): Promise<{ outputPath: string; totalFiles: number; totalBytes: number; lineCount: number } | { error: string }> {
    const root = path.resolve(params.root);
    if (!fs.existsSync(root)) {
      return { error: `Directory not found: ${root}` };
    }

    const config: PromptConfig = {
      root,
      outputPath: params.outputPath || path.join(root, "deep-think-prompt.md"),
      mission: params.mission || "Perform a comprehensive review of this codebase. Identify strengths, weaknesses, redundancies, and suggest improvements.",
      questions: params.questions || [],
      categories: Object.fromEntries(CATEGORY_DEFS.map(d => [d.tag, true])),
      maxFileSizeKB: params.maxFileSizeKB || 512,
      excludePatterns: params.excludePatterns || [
        "node_modules", ".git", "dist", "build",
        "package-lock.json", "yarn.lock", "pnpm-lock.yaml",
        ".DS_Store", "fixtures/", "sample-output/",
      ],
    };

    // Apply category filters
    if (params.categories && params.categories.length > 0) {
      for (const key of Object.keys(config.categories)) {
        config.categories[key] = params.categories.includes(key);
      }
    }
    if (params.excludeCategories) {
      for (const key of params.excludeCategories) {
        config.categories[key] = false;
      }
    }

    const scan = scanCodebase(root, config);
    if (scan.totalFiles === 0) {
      return { error: "No files found matching the configured categories." };
    }

    const prompt = buildPromptFile(scan, config);
    fs.writeFileSync(config.outputPath, prompt, "utf-8");

    return {
      outputPath: config.outputPath,
      totalFiles: scan.totalFiles,
      totalBytes: scan.totalBytes,
      lineCount: prompt.split("\n").length,
    };
  }

  // ── Register command ─────────────────────────────────────────────

  pi.registerCommand("deep-think-prompt", {
    description: "Build a comprehensive .md prompt from your codebase for deep-research models",
    getArgumentCompletions: (prefix) => {
      const opts = [
        { value: "--preset full", label: "--preset full — Include all file categories (large context)" },
        { value: "--preset lean", label: "--preset lean — Key architecture files only" },
        { value: "--preset focused", label: "--preset focused — Minimal context, max depth (entry points + specs + schemas)" },
        { value: "--preset debug", label: "--preset debug — Source + tests + configs (failure-driven prompting)" },
        { value: ".", label: ". — Use current directory" },
        { value: "..", label: ".. — Use parent directory" },
      ];
      return opts.filter(o => o.value.startsWith(prefix));
    },
    handler: async (args, ctx) => {
      // Parse args: /deep-think-prompt [path] [--preset full|lean]
      const parts = (args || "").trim().split(/\s+/);
      let targetRoot: string | undefined;
      let preset: string | undefined;

      for (let i = 0; i < parts.length; i++) {
        if (parts[i] === "--preset" && parts[i + 1]) {
          preset = parts[i + 1];
          i++;
        } else if (parts[i] && !parts[i].startsWith("--")) {
          targetRoot = parts[i];
        }
      }

      await runInteractive(ctx, targetRoot, preset);
    },
  });

  // ── Register tool (LLM-callable) ────────────────────────────────

  pi.registerTool({
    name: "deep_think_prompt",
    label: "Deep Think Prompt",
    description:
      "Scan a codebase and build a comprehensive .md prompt file for deep-research models " +
      "(Gemini Deep Think, GPT-5.2 Pro Extended/Deep Research, Claude extended thinking). Gathers PRDs, schemas, specs, " +
      "configs, progress logs, memory files, key source files, tests, migrations, CI/CD, " +
      "and scripts into a single XML-tagged markdown document. " +
      "Available categories: prds, prd_trackers, progress, specs, schemas, roadmaps, " +
      "architecture, configs, readmes, memory, source_key, tests, migrations, ci_cd, scripts.",
    parameters: Type.Object({
      root: Type.String({
        description: "Root directory to scan (absolute or relative to cwd)",
      }),
      output_path: Type.Optional(Type.String({
        description: "Output file path. Defaults to <root>/deep-think-prompt.md",
      })),
      mission: Type.Optional(Type.String({
        description: "Mission / instructions to include at the top of the prompt",
      })),
      questions: Type.Optional(Type.Array(Type.String(), {
        description: "Key questions for the reviewer to answer",
      })),
      categories: Type.Optional(Type.Array(Type.String(), {
        description: "Categories to include (default: all). Options: prds, prd_trackers, progress, specs, schemas, roadmaps, architecture, configs, readmes, memory, source_key, tests, migrations, ci_cd, scripts",
      })),
      exclude_categories: Type.Optional(Type.Array(Type.String(), {
        description: "Categories to exclude",
      })),
      max_file_size_kb: Type.Optional(Type.Number({
        description: "Max individual file size in KB (default: 512)",
      })),
      exclude_patterns: Type.Optional(Type.Array(Type.String(), {
        description: "Path substrings to exclude (e.g. ['fixtures/', 'sample-output/'])",
      })),
    }),

    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const root = path.isAbsolute(params.root) ? params.root : path.resolve(ctx.cwd, params.root);

      const result = await runNonInteractive({
        root,
        outputPath: params.output_path,
        mission: params.mission,
        questions: params.questions,
        categories: params.categories,
        excludeCategories: params.exclude_categories,
        maxFileSizeKB: params.max_file_size_kb,
        excludePatterns: params.exclude_patterns,
      });

      if ("error" in result) {
        return {
          content: [{ type: "text", text: `Error: ${result.error}` }],
          isError: true,
        };
      }

      return {
        content: [{
          type: "text",
          text: `Deep think prompt built successfully.\n\n` +
            `Output: ${result.outputPath}\n` +
            `Files: ${result.totalFiles}\n` +
            `Size: ${formatBytes(result.totalBytes)} source → ${formatBytes(fs.statSync(result.outputPath).size)} output\n` +
            `Lines: ${result.lineCount.toLocaleString()}`,
        }],
        details: result,
      };
    },
  });
}
