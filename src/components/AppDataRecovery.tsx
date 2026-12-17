import { useState } from "react";
import { useTranslation } from "react-i18next";
import { invoke } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import { exit, relaunch } from "@tauri-apps/plugin-process";
import { AlertTriangle, FolderOpen, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";

const RECOVERY_FILE_TOKENS = new Set(["lolicode.db", "config.json"]);

function renderInlineFileTokens(text: string) {
  return text.split(/(lolicode\.db|config\.json)/g).map((segment, index) =>
    RECOVERY_FILE_TOKENS.has(segment) ? (
      <code key={index}>{segment}</code>
    ) : (
      segment
    ),
  );
}

interface AppDataRecoveryProps {
  path: string;
  error: string;
  invalidConfiguration?: boolean;
}

export function AppDataRecovery({
  path,
  error,
  invalidConfiguration = false,
}: AppDataRecoveryProps) {
  const { t } = useTranslation();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  const chooseDirectory = async () => {
    setBusy(true);
    setMessage(null);
    try {
      const selected = await open({
        directory: true,
        multiple: false,
        title: t("appDataRecovery.dialogTitle", "选择原 LoliCode 数据目录"),
      });
      if (typeof selected !== "string") return;
      await invoke("recover_app_config_dir", { path: selected });
      await relaunch();
    } catch (cause) {
      setMessage(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  const reconnectHint = t("appDataRecovery.reconnectHint", {
    dbFile: "lolicode.db",
    configFile: "config.json",
    defaultValue:
      "如果数据盘或同步目录暂时未连接，请先连接后重启。也可以选择包含 {{dbFile}}、旧版数据库或 {{configFile}} 的原数据目录。",
  });

  return (
    <main className="flex min-h-screen items-center justify-center bg-background px-6 py-10 text-foreground">
      <section className="w-full max-w-2xl rounded-2xl border border-border bg-card p-7 shadow-xl">
        <div className="mb-5 flex h-12 w-12 items-center justify-center rounded-xl bg-destructive/10 text-destructive">
          <AlertTriangle aria-hidden="true" />
        </div>
        <h1 className="text-xl font-semibold">
          {invalidConfiguration
            ? t("appDataRecovery.titleInvalidConfig", "无法读取数据目录配置")
            : t("appDataRecovery.titleMissingDir", "找不到原来的数据目录")}
        </h1>
        <p className="mt-3 leading-7 text-muted-foreground">
          {invalidConfiguration
            ? t(
                "appDataRecovery.descriptionInvalidConfig",
                "LoliCode 无法确认上次使用的数据目录，因此暂停启动，避免创建一份空数据库让项目、渠道和 API Key 看起来丢失。本次启动没有清除旧数据。",
              )
            : t(
                "appDataRecovery.descriptionMissingDir",
                "LoliCode 检测到上次使用的数据目录当前不可用，因此暂停启动，避免创建一份空数据库让项目、渠道和 API Key 看起来丢失。本次启动没有清除旧数据。",
              )}
        </p>
        <div className="my-5 rounded-lg border border-border bg-muted/40 p-3">
          <div className="mb-1 text-xs font-medium text-muted-foreground">
            {invalidConfiguration
              ? t(
                  "appDataRecovery.pathLabelInvalidConfig",
                  "需要恢复的路径配置文件",
                )
              : t("appDataRecovery.pathLabelMissingDir", "上次使用的位置")}
          </div>
          <code className="break-all text-sm">{path}</code>
        </div>
        <p className="text-sm leading-6 text-muted-foreground">
          {renderInlineFileTokens(reconnectHint)}
        </p>
        {invalidConfiguration && (
          <p className="mt-3 text-sm leading-6 text-muted-foreground">
            {t(
              "appDataRecovery.backupNotice",
              "选择后会先备份当前路径配置文件，再保存原数据目录。项目、渠道和 Key 不会被迁移或清空。",
            )}
          </p>
        )}
        {error && <p className="mt-3 text-sm text-muted-foreground">{error}</p>}
        {message && (
          <p
            role="alert"
            className="mt-4 rounded-lg bg-destructive/10 p-3 text-sm text-destructive"
          >
            {message}
          </p>
        )}
        <div className="mt-6 flex flex-wrap gap-3">
          <Button onClick={chooseDirectory} disabled={busy}>
            {busy ? (
              <Loader2 className="mr-2 h-4 w-4 animate-spin" />
            ) : (
              <FolderOpen className="mr-2 h-4 w-4" />
            )}
            {t("appDataRecovery.chooseAndRestart", "选择原数据目录并重启")}
          </Button>
          <Button
            variant="outline"
            onClick={() => void exit(0)}
            disabled={busy}
          >
            {t("appDataRecovery.exit", "退出")}
          </Button>
        </div>
      </section>
    </main>
  );
}
