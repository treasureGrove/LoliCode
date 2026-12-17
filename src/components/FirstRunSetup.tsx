import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useQueryClient } from "@tanstack/react-query";
import { getVersion } from "@tauri-apps/api/app";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { LanguageThemeRows } from "@/features/settings/sections/GeneralSection";
import { SettingsCard } from "@/features/settings/SettingsLayout";
import { ChannelCenterPanel } from "@/features/channels/ChannelCenterPanel";
import { useLolicodeAccount } from "@/hooks/useLolicodeAccount";
import { useSettings, type SettingsFormState } from "@/hooks/useSettings";
import { useSettingsQuery } from "@/lib/query";
import { settingsApi } from "@/lib/api";
import {
  BUILTIN_APP_IDS,
  builtinAppsApi,
  builtinAppsKey,
  useBuiltinApps,
  type BuiltinAppId,
} from "@/lib/api/builtin-apps";
import { markSeen } from "@/lib/whatsNew";

export function FirstRunSetup({
  rerun = false,
  onFinish,
  onCancel,
}: {
  rerun?: boolean;
  onFinish: (page: BuiltinAppId) => void;
  onCancel?: () => void;
}) {
  const { data } = useSettingsQuery();
  return data && (rerun || data.firstRunNoticeConfirmed !== true) ? (
    <Setup onFinish={onFinish} onCancel={rerun ? onCancel : undefined} />
  ) : null;
}

function Setup({
  onFinish,
  onCancel,
}: {
  onFinish: (page: BuiltinAppId) => void;
  onCancel?: () => void;
}) {
  const { t, i18n } = useTranslation();
  const client = useQueryClient();
  const { data } = useSettingsQuery();
  const { settings, autoSaveSettings } = useSettings();
  const account = useLolicodeAccount();
  const apps = useBuiltinApps();
  const [step, setStep] = useState(1);
  const [mode, setMode] = useState<"login" | "channels">("login");
  const [selectedLanguage, setLanguage] =
    useState<SettingsFormState["language"]>();
  const language = selectedLanguage ?? settings?.language ?? "en";
  const [identification, setIdentification] = useState("");
  const [password, setPassword] = useState("");
  const [page, setPage] = useState<BuiltinAppId>(
    data?.favoriteFeaturePage ?? "tavern",
  );
  const [busy, setBusy] = useState(false);
  const [channelBusy, setChannelBusy] = useState(false);
  const [switchingAccount, setSwitchingAccount] = useState(false);
  const [error, setError] = useState("");
  const zh = (i18n?.resolvedLanguage ?? i18n?.language ?? language ?? "").startsWith("zh");
  const label = (chinese: string, english: string) => (zh ? chinese : english);
  const titles = [
    label("欢迎来到LoliCode！", "Welcome to LoliCode!"),
    label("登录或添加渠道", "Sign in or add a channel"),
    label("选择常用功能页", "Choose your start page"),
  ];

  async function signIn() {
    if (account.isPending || !identification.trim() || !password) return;
    setError("");
    try {
      await account.login(identification.trim(), password);
      setSwitchingAccount(false);
      setIdentification("");
      setPassword("");
    } catch {
      setError(
        label(
          "登录失败，请检查账户和密码后重试。",
          "Sign-in failed. Check your account and password and try again.",
        ),
      );
    }
  }

  function moveToStep(value: number) {
    setSwitchingAccount(false);
    setPassword("");
    setError("");
    setStep(value);
  }

  async function next() {
    if (!data || busy || channelBusy) return;
    setError("");
    setBusy(true);
    try {
      if (step === 1) {
        await autoSaveSettings({ language });
        setStep(2);
      } else if (step === 2) {
        moveToStep(3);
      } else {
        const available = await builtinAppsApi.list();
        if (!available.some((app) => app.id === page && app.enabled)) {
          await builtinAppsApi.setEnabled(page, true);
        }
        await client.invalidateQueries({ queryKey: builtinAppsKey });
        const version = await getVersion().catch(() => undefined);
        const { webdavSync: _webdav, s3Sync: _s3, ...rest } = data;
        await settingsApi.save({
          ...rest,
          firstRunNoticeConfirmed: true,
          favoriteFeaturePage: page,
          newLayoutNoticeConfirmed: true,
          whatsNewSeenVersion: markSeen(data.whatsNewSeenVersion, version),
        });
        onFinish(page);
        await client.invalidateQueries({ queryKey: ["settings"] });
      }
    } catch {
      setError(
        label("无法保存设置，请重试。", "Could not save settings. Try again."),
      );
    } finally {
      setBusy(false);
    }
  }

  const blocked =
    busy ||
    channelBusy ||
    (step === 1 && !settings) ||
    account.isPending ||
    (step === 3 && apps.isLoading);

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && onCancel && !blocked) onCancel();
      }}
    >
      <DialogContent
        className="max-w-xl"
        onEscapeKeyDown={(event) => {
          if (!onCancel || blocked) event.preventDefault();
        }}
      >
        <DialogHeader className="flex-row flex-wrap items-center justify-between gap-3">
          <DialogTitle>{titles[step - 1]}</DialogTitle>
          <DialogDescription className="sr-only">
            {label(`第 ${step} 步，共 3 步`, `Step ${step} of 3`)}
          </DialogDescription>
          {step === 2 && (
            <div className="shrink-0">
              <SegmentedControl
                aria-label={titles[1]}
                value={mode}
                onValueChange={(value) => {
                  if (blocked) return;
                  setMode(value);
                  setSwitchingAccount(false);
                  setError("");
                  setPassword("");
                }}
                items={[
                  { value: "login", label: label("登录", "Sign in") },
                  {
                    value: "channels",
                    label: label("添加渠道", "Add a channel"),
                  },
                ]}
              />
            </div>
          )}
        </DialogHeader>
        <div className="min-h-0 space-y-4 overflow-y-auto px-6 py-3">
          {step === 1 && (
            <SettingsCard>
              <LanguageThemeRows
                language={language}
                onLanguageChange={(value) => {
                  setLanguage(value);
                  void i18n?.changeLanguage?.(value);
                }}
              />
            </SettingsCard>
          )}
          {step === 2 && (
            <>
              {mode === "login" ? (
                account.account && !switchingAccount ? (
                  <div className="space-y-3">
                    <div className="flex items-center gap-4 rounded-xl border border-border p-4">
                      <span className="flex size-12 shrink-0 items-center justify-center overflow-hidden rounded-full bg-subtle">
                        {account.account.avatarUrl ? (
                          <img
                            src={account.account.avatarUrl}
                            className="size-full object-cover"
                            alt=""
                            referrerPolicy="no-referrer"
                          />
                        ) : (
                          account.account.displayName.slice(0, 1)
                        )}
                      </span>
                      <div className="min-w-0 break-words">
                        <strong className="block">
                          {account.account.displayName}
                        </strong>
                        <span className="text-fg-3">
                          {account.account.email ||
                            `@${account.account.username}`}
                        </span>
                      </div>
                    </div>
                    <div className="flex justify-center">
                      <Button
                        variant="neutral"
                        onClick={() => setSwitchingAccount(true)}
                      >
                        {label("切换账户", "Switch account")}
                      </Button>
                    </div>
                  </div>
                ) : (
                  <form
                    className="space-y-3"
                    onSubmit={(event) => {
                      event.preventDefault();
                      void signIn();
                    }}
                  >
                    <label className="block space-y-1">
                      <span>{label("账户", "Account")}</span>
                      <Input
                        value={identification}
                        onChange={(event) =>
                          setIdentification(event.target.value)
                        }
                        autoComplete="username"
                        disabled={account.isPending}
                      />
                    </label>
                    <label className="block space-y-1">
                      <span>{label("密码", "Password")}</span>
                      <Input
                        type="password"
                        value={password}
                        onChange={(event) => setPassword(event.target.value)}
                        autoComplete="current-password"
                        disabled={account.isPending}
                      />
                    </label>
                    <div className="flex justify-center gap-2">
                      {account.account && switchingAccount && (
                        <Button
                          type="button"
                          variant="neutral"
                          disabled={account.isPending}
                          onClick={() => {
                            setSwitchingAccount(false);
                            setPassword("");
                            setError("");
                          }}
                        >
                          {label("取消", "Cancel")}
                        </Button>
                      )}
                      <Button
                        type="submit"
                        disabled={
                          account.isPending ||
                          !identification.trim() ||
                          !password
                        }
                      >
                        {label("登录", "Sign in")}
                      </Button>
                    </div>
                  </form>
                )
              ) : (
                <ChannelCenterPanel
                  showIntro={false}
                  providerDropdown
                  onNavigationBlockedChange={setChannelBusy}
                />
              )}
            </>
          )}
          {step === 3 && (
            <fieldset className="grid grid-cols-2 gap-3">
              <legend className="sr-only">{titles[2]}</legend>
              {BUILTIN_APP_IDS.map((id) => (
                <label
                  key={id}
                  className="flex cursor-pointer items-start gap-2 rounded-lg border border-border p-3 has-[:checked]:border-current"
                >
                  <input
                    className="mt-1"
                    type="radio"
                    name="first-run-page"
                    value={id}
                    checked={page === id}
                    disabled={busy}
                    onChange={() => setPage(id)}
                  />
                  <span>
                    <strong className="block">
                      {id === "tavern"
                        ? label("对话", "Chat")
                        : t(`applications.${id}.title`)}
                    </strong>
                    <span className="text-caption text-fg-3">
                      {t(`applications.${id}.description`)}
                    </span>
                  </span>
                </label>
              ))}
            </fieldset>
          )}
          {error && (
            <p role="alert" className="text-sm">
              {error}
            </p>
          )}
        </div>
        <DialogFooter className="flex-row items-center justify-between sm:justify-between">
          <span className="text-sm text-fg-3">{step}/3</span>
          <div className="flex gap-2">
            {onCancel && (
              <Button
                variant="neutral"
                disabled={blocked}
                onClick={onCancel}
              >
                {label("取消", "Cancel")}
              </Button>
            )}
            {step > 1 && (
              <Button
                variant="neutral"
                disabled={blocked}
                onClick={() => moveToStep(step - 1)}
              >
                {label("上一页", "Back")}
              </Button>
            )}
            <Button disabled={blocked} onClick={() => void next()}>
              {step === 3 ? label("完成", "Finish") : label("下一页", "Next")}
            </Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
