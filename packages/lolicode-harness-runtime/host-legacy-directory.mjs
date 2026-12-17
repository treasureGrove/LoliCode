import { AsyncLocalStorage } from "node:async_hooks";
import path from "node:path";
import { z } from "zod";

const key = "lolicodeLegacyDirectory";
const absolute = z.string().max(32767).refine(value => path.isAbsolute(value) && !value.includes("\0"));
const restore = new AsyncLocalStorage();
const unavailable = new Set([
  "WORKING_DIRECTORY_NOT_FOUND", "WORKING_DIRECTORY_INVALID", "FS_NOT_FOUND", "FS_NOT_DIRECTORY",
  "FS_PERMISSION_DENIED", "FS_SANDBOX_DENIED", "FS_IO_ERROR", "EACCES", "EPERM", "ENOENT",
  "ENOTDIR", "EINVAL", "ENAMETOOLONG", "ELOOP",
]);

// rc.5 allowed the model to change its CWD. rc.1 treats a workspace-root
// selection as a host grant, so keep the two meanings separate, including on
// paginated cold reads. A native selection (including a remote one) wins forever.
export const legacyDirectoryProjection = {
  name: "lolicode-legacy-directory",
  inject: ["sessionProjections", "workingDirectory"],
  async apply(ctx) {
    await ctx.sessionProjections.register({
      key,
      stateVersion: 1,
      stateSchema: z.object({ original: z.string().nullable(), pending: absolute.nullable() }).nullable(),
      init: (header, inherited) => header.origin === "subagent" || inherited > 0
        ? null : { original: header.cwd ?? null, pending: null },
      apply(state, event) {
        if (state === null || event.type === "workspace-root/change") return null;
        if (event.type !== "working-directory/change") return state;
        const directory = absolute.safeParse(event.data?.cwd);
        const pending = directory.success && directory.data !== state.original ? directory.data : null;
        return state.pending === pending ? state : { ...state, pending };
      },
      wire: { viewSchema: absolute.nullable(), view: state => state?.pending ?? null, summary: false },
    });
    // This waterfall runs inside Harness's per-session move queue. Recheck
    // eligibility here so a concurrent native selection cannot be overwritten.
    ctx.on("working-directory/access", (request, next) => {
      const admission = restore.getStore();
      if (admission?.agent === request.agent && admission.path === request.path &&
          (request.agent.status !== "idle" || pendingDirectory(ctx, request.agent) !== admission.pending)) {
        return Promise.resolve(ctx.workingDirectory.get(request.agent.session));
      }
      return next();
    });
  },
};

function pendingDirectory(ctx, agent) {
  const { values, error } = ctx.sessionProjections.getProjections(agent.session, [key]);
  if (error) throw error;
  return values[key];
}

/**
 * Only a local desktop admission may ask for a migration. The process was
 * launched in the verified desktop project. Never probe an untrusted sibling,
 * open network paths, or redirect a remote workspace. No history read calls this.
 */
export async function restoreLegacyDirectory(ctx, agent, project) {
  const pending = pendingDirectory(ctx, agent);
  if (!pending || ctx.workingDirectory.host(agent.session) || agent.status !== "idle") return;
  if (process.platform === "win32" && !/^[A-Za-z]:[\\/]/.test(pending)) return;
  const relative = path.relative(project, pending);
  if (relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative)) return;
  try {
    const target = await verifiedDirectory(ctx, agent, project, pending, relative);
    if (!target) return;
    // Only the official writer publishes a change or notifies the model.
    await restore.run({ agent, path: target, pending }, () => ctx.workingDirectory.set(agent, target));
  } catch (error) {
    // An unavailable optional suggestion must not block resuming the actual
    // project. Retain the projection, and propagate unrelated session errors.
    if (!unavailable.has(error?.code)) throw error;
    ctx.logger.warn("Legacy working directory remains unselected: " + error.code);
  }
}

async function verifiedDirectory(ctx, agent, project, pending, relative) {
  const selected = ctx.fs.processPathFromHostPath(project);
  if (!selected) return;
  if (relative && path.relative(selected, ctx.workingDirectory.get(agent.session)) !== "") return;
  // Reject links at every level before resolving the target, including on
  // Windows where a directory junction may point outside the desktop project.
  let location = selected;
  for (const segment of relative ? relative.split(path.sep) : []) {
    location = path.join(location, segment);
    if ((await ctx.fs.lstat(location))?.type !== "directory") return;
  }
  const [root, target] = await Promise.all([ctx.fs.resolve(selected), ctx.fs.resolve(location)]);
  if (!ctx.fs.contains(root, target) || path.relative(ctx.fs.processPath(target), pending) !== "") return;
  return ctx.fs.processPath(target);
}
