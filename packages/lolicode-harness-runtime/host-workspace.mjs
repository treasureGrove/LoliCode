import { isSkillName } from "@deepseek-ai/dsh-skill";

const readTools = new Set([
  "read", "read_image", "grep", "glob", "list_directory", "list_files", "search_files",
  "skill", "ask_user_question", "todo", "list_agents", "session_query", "exit_plan_mode", "get_goal",
]);
// Keep the names aligned with the pinned official subagent-control tools.
// Their lineage checks and each worker's own mutating-tool approvals still run.
const coordinationTools = new Set(["subagent", "present", "wait_agent", "send_message", "create_goal", "update_goal"]);
const escalationTools = new Set(["write", "edit", "apply_patch", "bash", "pwsh"]);
export const workspacePolicies = ["workspace", "review", "full", "plan"];

export function applyWorkspacePreset(ctx, agent, policy) {
  ctx.permissionPresets.set(agent.session, policy === "full" ? "danger-full-access" : "workspace-write");
}

const agentWorkspaces = new WeakMap();

export function installWorkspacePolicy(ctx, policyFor, isHostTool) {
  requireToolReview(ctx, execution => policyFor(execution.agent) === "review" && !isHostTool(execution.name));
  ctx.tools.guard(execution => {
    const policy = policyFor(execution.agent);
    if (policy === "plan") {
      return readTools.has(execution.name) ||
        /^mcp_remote_(read_file|view_image|list_files|search_files|open_preview)$/.test(execution.name) ||
        isHostTool(execution.name)
        ? undefined : "Plan mode allows read-only tools";
    }
    if ((execution.name === "cua" || execution.name === "computer-use" ||
        execution.name === "cua_run_code" || execution.name.startsWith("cua_")) &&
        policy !== "full" && policy !== "review") {
      return "Computer use requires full or review permission mode";
    }
    return undefined;
  });
}

export function requireToolReview(ctx, shouldReview = () => true) {
  ctx.on("tools/pre-execute", async (execution, next) => {
    const decision = await next();
    if (decision.kind !== "allow" || readTools.has(execution.name) ||
        coordinationTools.has(execution.name) || execution.name.startsWith("mcp_") ||
        !shouldReview(execution)) {
      return decision;
    }
    // These upstream tools request approval for this exact escalation before
    // execution. Let that request carry the justification to the desktop.
    if (escalationTools.has(execution.name) &&
        execution.arguments?.sandbox_permissions === "danger-full-access" &&
        typeof execution.arguments.justification === "string" && execution.arguments.justification.trim()) {
      return decision;
    }
    return { kind: "ask", reason: "The selected approval mode requires confirmation before changing files or running a potentially mutating operation." };
  });
}

export function configureWorkspace(ctx, agent, options, alreadyConfiguredOrOpts) {
  const { policy, skills, memory } = options;
  const replace = typeof alreadyConfiguredOrOpts === "object" && alreadyConfiguredOrOpts !== null && alreadyConfiguredOrOpts.replace === true;
  const alreadyConfigured = typeof alreadyConfiguredOrOpts === "boolean"
    ? alreadyConfiguredOrOpts
    : alreadyConfiguredOrOpts?.alreadyConfigured === true;
  if (!workspacePolicies.includes(policy) ||
      !Array.isArray(skills) || skills.length > 64 ||
      typeof memory !== "string" || memory.length > 5000) {
    throw new Error("Invalid LoliCode workspace options");
  }
  // A policy update can reuse the root. Its memory and skills belong to the
  // original admission and a new configuration requires a fresh host.
  if (!replace && alreadyConfigured && (skills.length || memory.trim())) {
    throw new Error("LoliCode workspace already registered");
  }

  // Reapply the host-selected preset after resume. A previous automation with
  // Full access cannot leave that preset behind for a normal desktop turn.
  applyWorkspacePreset(ctx, agent, policy);

  const signature = JSON.stringify({ skills, memory });
  const existing = agentWorkspaces.get(agent);
  if (replace && existing?.signature === signature) {
    return { registered: existing.count };
  }
  if (replace && existing) {
    for (const dispose of existing.disposers) {
      try { dispose(); } catch { /* already disposed */ }
    }
    agentWorkspaces.delete(agent);
  }

  const disposers = [];
  const registered = new Set();
  const validSkills = [];
  for (const skill of skills) {
    const name = isSkillName(skill?.name) ? skill.name : skill?.id?.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
    if (typeof name !== "string" || !isSkillName(name) || registered.has(name) ||
        typeof skill.description !== "string" || typeof skill.content !== "string") continue;
    validSkills.push({ name, source: "bundled", description: skill.description, content: skill.content });
    registered.add(name);
  }
  if (validSkills.length > 0) {
    if (replace) {
      // Mount skills inside agent.ctx's scope so multi-session daemons isolate them per agent.
      const fiber = agent.ctx.inject(["skills"], (scoped) => {
        for (const skill of validSkills) {
          scoped.skills.register(skill);
        }
      });
      if (typeof fiber?.dispose === "function") disposers.push(() => fiber.dispose());
    } else {
      for (const skill of validSkills) {
        const dispose = ctx.skills.register(skill);
        if (typeof dispose === "function") disposers.push(dispose);
      }
    }
  }
  if (memory.trim()) {
    const dispose = agent.ctx.systemPrompt.section({
      name: "lolicode:memory",
      order: agent.ctx.systemPrompt.getSectionOrder("TEAM_POLICY"),
      text: memory,
      interpolate: false,
    });
    if (typeof dispose === "function") disposers.push(dispose);
  }
  agentWorkspaces.set(agent, { signature, count: registered.size, disposers });
  return { registered: registered.size };
}
