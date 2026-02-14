# Deep Think Prompt Builder for Pi

A [Pi](https://github.com/mariozechner/pi) extension that scans your codebase and builds focused prompts for deep-research models — Gemini 3 Pro Deep Think, GPT-5.2 Pro Extended/Deep Research, Claude with extended thinking.

Built from lessons learned across **19 consecutive rounds** of Gemini Deep Think on a real systems project ([clawsig](https://github.com/clawbureau/clawbureau)).

## Install

```bash
pi install git:github.com/clawbureau/deep-think-prompt
```

Or try without installing:

```bash
pi -e git:github.com/clawbureau/deep-think-prompt
```

## Usage

### Interactive Command

```
/deep-think-prompt                         — interactive wizard
/deep-think-prompt /path/to/codebase       — scan specific directory
/deep-think-prompt --preset full            — include everything (large context)
/deep-think-prompt --preset lean            — key architecture files only
/deep-think-prompt --preset focused         — minimal context, max depth
/deep-think-prompt --preset debug           — source + tests + configs
```

### LLM-Callable Tool

The extension also registers a `deep_think_prompt` tool that the LLM can call directly:

```
"Build a deep think prompt for this repo focused on the auth module"
```

## Presets

| Preset | Categories | Best For |
|--------|-----------|----------|
| `full` | Everything (PRDs, specs, schemas, configs, source, tests, scripts, migrations, CI/CD) | Comprehensive review of unfamiliar codebase |
| `lean` | PRDs, specs, schemas, architecture, READMEs, roadmaps | Strategic/architectural review |
| `focused` | Entry points, specs, schemas only | Maximum depth on specific problem (20-90KB) |
| `debug` | Source, tests, configs, schemas | Failure-driven debugging with real code |

## Mission Templates

The interactive wizard offers 5 mission templates optimized for different Deep Think use cases:

- **Architecture Review** — find what's wrong, cite file paths, write fixes
- **Debug a Specific Failure** — root-cause analysis with production-ready replacement files
- **Design Something New** — unconstrained architecture, commit to choices
- **Red Team / Security Audit** — attack vectors with difficulty/impact + code fixes
- **Implement from Spec** — constrained code generation with error handling

## What It Scans

The tool discovers files across 15 categories:

| Category | What's Found |
|----------|-------------|
| `prds` | Product requirement docs (`**/prds/*.md`) |
| `prd_trackers` | Story trackers (`**/prd.json`) |
| `progress` | Change logs, progress files |
| `specs` | Technical specifications, protocol definitions |
| `schemas` | JSON schemas, data models |
| `roadmaps` | Execution plans, milestones |
| `architecture` | Design docs, ARCHITECTURE.md |
| `configs` | wrangler.toml, package.json, tsconfig, Dockerfile |
| `readmes` | README.md files |
| `memory` | Agent memory, AGENTS.md, CONTRIBUTING.md |
| `source_key` | Entry points (src/index.ts, src/main.ts) |
| `tests` | Test suites |
| `migrations` | Database migrations |
| `ci_cd` | GitHub Actions, GitLab CI |
| `scripts` | Build scripts, smoke tests |

## Output Format

The generated `.md` file contains:

1. **Mission** — your instructions to the deep-think model
2. **Key Questions** — specific questions to answer
3. **Table of Contents** — category breakdown with file counts and sizes
4. **File Index** — every included file with its path and size
5. **Full File Contents** — complete source in XML-tagged sections with syntax-highlighted fences
6. **Closing Instructions** — anti-hedging rules optimized from 19 rounds of testing

Paste the output into [Gemini](https://gemini.google.com) (with Deep Think), [ChatGPT](https://chatgpt.com) (with GPT-5.2 Pro Extended or Deep Research), or any reasoning model.

---

## The Prompting Principles Behind This Tool

These findings come from 19 rounds of Gemini 3 Pro Deep Think used to build a 1,273-line C interposition library with 25 hooked syscalls. Each round's output was implemented, tested in production, and the failure data fed back into the next prompt.

### 1. Lead With Failure, Not Aspirations

The strongest predictor of output quality is whether the prompt opens with concrete failure data. When our Round 8 prompt opened with "we built a beautiful cryptographic protocol... and none of it matters because we can't see what agents do," it produced the most important architectural decision of the entire project.

**Why:** Reasoning models allocate compute proportional to problem difficulty. Concrete failures focus the compute. Aspirations spread it thin.

### 2. Focused Context Beats Comprehensive Context

| Context Size | Output Quality |
|---|---|
| 1.3 MB (41K lines) | ★★★ broad but shallow |
| 89 KB (3 files + problem) | ★★★★★ best code output |
| 21 KB (1 file + constraints) | ★★★★★ cleanest output |

That's why this tool has a `focused` preset. More context = more surface area to reason about = shallower reasoning on any given topic.

### 3. Unconstrained Solutions + Constrained Problems = Best Output

Don't prescribe the output structure. Don't tell the model "Step 1: Analyze, Step 2: Pick winner, Step 3: Implement." Let it discover the structure. The closing instructions in generated prompts deliberately say "do not prescribe your own output structure."

### 4. Include Source Code, Never Descriptions

Every round where we appended actual source files produced better output than rounds where we summarized the code. In one round, Gemini found a re-entrancy bug we hadn't even described in the problem statement. Summaries lose bugs.

### 5. Empirical Test Results as Hard Constraints

When we gave Gemini a table showing `write() → SIGABRT on macOS ARM64`, it immediately routed around the constraint and built the architecture using `send()` instead. Zero wasted tokens on solutions that would crash.

### 6. One Objective Per Prompt

Multiple objectives (review + implement + test) produce ~60% quality on each. One objective produces ~90%. Ship three focused prompts instead of one monster.

---

## Full Article

For the complete writeup with all 10 findings, templates, and anti-patterns:

[What 19 Rounds of Gemini 3 Pro Deep Think Taught Me About Getting Elite Output](https://github.com/clawbureau/clawbureau/blob/main/docs/articles/prompting-gemini-deep-think.md)

## License

MIT
