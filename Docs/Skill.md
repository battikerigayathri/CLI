---
name: resmate-use-case
description: Develop or modify ResMate use cases — create or edit tools, agents, assistants, and HITL configs; wire skills and agents by ID; write system context and instructions; set up .env and use push/pull CLI.
---
 
# ResMate Use Case Development Skill
 
Use this skill when the user asks to create or modify a ResMate use case, add a tool/agent/assistant/HITL, or wire the ResMate platform (tools, agents, assistants, HITL) for a new workflow.
 
## When to use
 
- User says "create a ResMate use case", "add a ResMate tool/agent/assistant/HITL", "wire ResMate for …", or similar.
- User is editing under `tools/`, `agents/`, `assistants/`, or `hitl/` and needs guidance on structure, linking, or system context/instructions.
 
## Steps to follow
 
### 1. Identify what’s needed
 
- **Tools** — One folder per tool under `tools/<name>/` with `tool.yaml` and a handler (`handler.js`, etc.). Each tool has an **id** in its YAML (source of truth).
- **Agent** — One file `agents/<name>.yaml` with **skills** = list of **tool IDs** (from `tools/*/tool.yaml`). Agent has its own **id**.
- **Assistant** — One file `assistants/<name>.yaml` with **agents** = list of **agent IDs** (from `agents/*.yaml`). Assistant has its own **id**.
- **HITL** — One folder per HITL record under `hitl/<name>/` with `config.json` (adaptive card JSON) and `meta.yaml` (name, slug, preMessage, postMessage; **id** after first push).
 
Decide whether to create new tools/agent/assistant/HITL or only edit existing ones.
 
### 2. Tools
 
- Create or edit `tools/<name>/` with:
  - **tool.yaml**: `id` (leave empty for new tool; CLI writes it on first push), `name`, `description`, `type` (e.g. `JS`), `input_modes`, `output_modes`, `systemInstructions`, `arguments`, `examples`, `tags`.
  - **handler.js** (or `index.js`, `handler.ts`, `index.ts`): implementation that reads `context?.input`, returns JSON; optionally include `agentResponseContext` for the agent. For **type: JS** no `package.json`; for FAAS include `package.json`.
 
### 3. Agent
 
- Create or edit `agents/<name>.yaml`.
- Set **skills** to the list of **tool IDs** (exact `id` values from the relevant `tools/<folder>/tool.yaml`).
- Write **system instructions**: role, **order** of tools, **when** to use each tool, and rules (e.g. do not call code-gen before user confirms form). Keep precise and token-efficient.
 
### 4. Assistant
 
- Create or edit `assistants/<name>.yaml`.
- Set **agents** to the list of **agent IDs** (exact `id` values from the relevant `agents/<name>.yaml`).
- Write **system context**: what the assistant is, which agent (and tools) it uses, scope, and error handling (e.g. do not expose internals). Keep short; avoid flow details that belong in the agent.
 
### 5. HITL
 
- Create or edit `hitl/<name>/config.json` (Microsoft Teams adaptive card JSON) and `hitl/<name>/meta.yaml` with **name**, **slug**, **preMessage**, **postMessage** (add **id** after first push).
- Push/pull: `resmate hitl push <name>`, `resmate hitl pull <name>`.
 
### 6. Cross-check IDs
 
- Every ID in an agent’s **skills** must exist as **id** in some `tools/*/tool.yaml`.
- Every ID in an assistant’s **agents** must exist as **id** in some `agents/*.yaml`.
 
### 7. Handlers
 
- Use **context?.input** for arguments. Return JSON (e.g. `JSON.stringify({ success, message, ... })`). Add **agentResponseContext** if the agent should post-process the tool output (e.g. “Just return the code block to the user”).
 
### 8. Environment and CLI
 
- **.env:** User needs `RESMATE_API_KEY` (and `RESMATE_SECRET` if using JWT). Optional: `RESMATE_BASE_URL`, `RESMATE_TOOLS_DIR`, `RESMATE_AGENTS_DIR`, `RESMATE_ASSISTANTS_DIR`, `RESMATE_HITL_DIR`. Remind that `.env` is gitignored.
- **Verify:** `resmate config show`, `resmate config validate`.
- **Push:** `resmate tool push <name>`, `resmate agent push <name>`, `resmate assistant push <name>`, `resmate hitl push <name>` (order: tools first, then agent, then assistant if they depend on IDs; HITL independent).
- **Pull:** `resmate tool pull <name>`, `resmate agent pull <name>`, `resmate assistant pull <name>`, `resmate hitl pull <name>` to refresh local files from the platform.
 
## References
 
- **Full reference (env, CLI, fields, checklist):** `docs/CLAD-resmate-use-cases.md` (in project root)
- **Cursor rule (conventions when editing tools/agents/assistants/hitl):** `.cursor/rules/resmate-use-cases.mdc`
- **Example use case:** Code Forge — `assistants/code-forge.yaml`, `agents/code-forge.yaml`, `tools/code-forge-hitl/`, `tools/api-code-generator/`