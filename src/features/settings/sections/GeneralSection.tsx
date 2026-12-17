import { useState } from "react";
import { BUILTIN_APP_IDS, isBuiltinApp } from "@/lib/api/builtin-apps";
import { useTranslation } from "react-i18next";
import { Monitor, Moon, Sun } from "lucide-react";
import type { SettingsFormState } from "@/hooks/useSettings";
import { Button } from "@/components/ui/button";
import { useTheme } from "@/components/theme-provider";
import { SegmentedControl } from "@/components/ui/segmented-control";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { isLinux } from "@/lib/platform";
import { APP_UPDATES_ENABLED } from "@/lib/branding";
import { TerminalSelect } from "@/features/settings/TerminalSettings";
import { InterfaceAppearanceSettings } from "@/features/settings/InterfaceAppearanceSettings";
import {
  SettingsBlock,
  SettingsCard,
  SettingsRow,
  SettingsSwitchRow,
} from "@/features/settings/SettingsLayout";

type Language = SettingsFormState["language"];

const LANGUAGES: { value: Language; labelKey: string }[] = [
  { value: "zh", labelKey: "settings.languageOptionChinese" },
  { value: "zh-TW", labelKey: "settings.languageOptionTraditionalChinese" },
  { value: "en", labelKey: "settings.languageOptionEnglish" },
  { value: "ja", labelKey: "settings.languageOptionJapanese" },
];

interface GeneralSectionProps {
  settings: SettingsFormState;
  onAutoSave: (updates: Partial<SettingsFormState>) => Promise<boolean>;
  onOpenApps: () => void;
  onRestartSetup?: () => void;
}

export function GeneralSection({
  settings,
  onAutoSave,
  onRestartSetup,
}: GeneralSectionProps) {
  const { t, i18n } = useTranslation();
  const language =
    i18n?.resolvedLanguage ?? i18n?.language ?? settings.language ?? "";
  const chinese = language.startsWith("zh");
  const [savingFeature, setSavingFeature] = useState(false);
  const featureLabel = chinese ? "常用功能页" : "Favorite feature page";

  async function changeFavoriteFeature(value: string) {
    if (!isBuiltinApp(value) || savingFeature) return;
    setSavingFeature(true);
    try {
      await onAutoSave({ favoriteFeaturePage: value });
    } finally {
      setSavingFeature(false);
    }
  }

  return (
    <>
      <SettingsBlock title={t("settings.general.appearance")}>
        <SettingsCard>
          <LanguageThemeRows
            language={settings.language}
            onLanguageChange={(language) => void onAutoSave({ language })}
          />
          <SettingsRow
            label={featureLabel}
            control={
              <Select
                value={settings.favoriteFeaturePage ?? "tavern"}
                disabled={savingFeature}
                onValueChange={(value) => void changeFavoriteFeature(value)}
              >
                <SelectTrigger
                  className="h-8 w-[160px]"
                  aria-label={featureLabel}
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {BUILTIN_APP_IDS.map((id) => (
                    <SelectItem key={id} value={id}>
                      {id === "tavern"
                        ? chinese
                          ? "对话"
                          : "Chat"
                        : id === "unreal"
                          ? "UEBox"
                          : t(`applications.${id}.title`)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            }
          />
          <InterfaceAppearanceSettings />
          <SettingsRow
            label={t("settings.general.quotaDisplay")}
            help={{
              title: t("settings.general.quotaDisplay"),
              body: t("settings.general.quotaDisplayHelp"),
            }}
            control={
              <SegmentedControl
                size="sm"
                aria-label={t("settings.general.quotaDisplay")}
                value={settings.quotaDisplay ?? "left"}
                onValueChange={(value) =>
                  void onAutoSave({ quotaDisplay: value })
                }
                items={[
                  {
                    value: "left",
                    label: t("settings.general.quotaDisplayLeft"),
                  },
                  {
                    value: "used",
                    label: t("settings.general.quotaDisplayUsed"),
                  },
                ]}
              />
            }
          />
        </SettingsCard>
      </SettingsBlock>

      <SettingsBlock title={t("settings.general.updates")}>
        <SettingsCard>
          <SettingsSwitchRow
            label={t("settings.general.checkAppUpdates", {
              defaultValue: "启动时检查 LoliCode 更新",
            })}
            help={{
              title: t("settings.general.checkAppUpdates", {
                defaultValue: "启动时检查 LoliCode 更新",
              }),
              body: t("settings.general.checkAppUpdatesHelp", {
                defaultValue: "检查新版本并显示提醒，由你点击下载并安装。",
              }),
            }}
            checked={APP_UPDATES_ENABLED && (settings.checkUpdates ?? true)}
            disabled={!APP_UPDATES_ENABLED}
            description={
              !APP_UPDATES_ENABLED
                ? t("buildChannel.localChannel", {
                    defaultValue: "开发通道 · 本地构建更新",
                  })
                : undefined
            }
            onCheckedChange={(value) =>
              void onAutoSave({ checkUpdates: value })
            }
          />
          <SettingsSwitchRow
            label={t("settings.general.checkToolUpdates")}
            help={{
              title: t("settings.general.checkToolUpdates"),
              body: t("settings.general.checkToolUpdatesHelp"),
            }}
            checked={settings.checkToolUpdatesOnStartup ?? false}
            onCheckedChange={(value) =>
              void onAutoSave({ checkToolUpdatesOnStartup: value })
            }
          />
        </SettingsCard>
      </SettingsBlock>

      <SettingsBlock title={t("settings.general.windowAndTerminal")}>
        <SettingsCard>
          <SettingsSwitchRow
            label={t("settings.launchOnStartup")}
            checked={!!settings.launchOnStartup}
            onCheckedChange={(value) =>
              void onAutoSave({ launchOnStartup: value })
            }
          />
          {settings.launchOnStartup && (
            <SettingsSwitchRow
              label={t("settings.silentStartup")}
              help={{
                title: t("settings.silentStartup"),
                body: t("settings.silentStartupDescription"),
              }}
              checked={!!settings.silentStartup}
              onCheckedChange={(value) =>
                void onAutoSave({ silentStartup: value })
              }
            />
          )}
          <SettingsSwitchRow
            label={t("settings.minimizeToTray")}
            help={{
              title: t("settings.minimizeToTray"),
              body: t("settings.general.minimizeToTrayHelp"),
            }}
            checked={settings.minimizeToTrayOnClose}
            onCheckedChange={(value) =>
              void onAutoSave({ minimizeToTrayOnClose: value })
            }
          />
          {isLinux() && (
            <SettingsSwitchRow
              label={t("settings.useAppWindowControls")}
              help={{
                title: t("settings.useAppWindowControls"),
                body: t("settings.useAppWindowControlsDescription"),
              }}
              checked={!!settings.useAppWindowControls}
              onCheckedChange={(value) =>
                void onAutoSave({ useAppWindowControls: value })
              }
            />
          )}
          <SettingsRow
            label={t("settings.terminal.title")}
            help={{
              title: t("settings.terminal.title"),
              body: t("settings.general.terminalHelp"),
            }}
            control={
              <TerminalSelect
                className="h-8 w-[160px]"
                value={settings.preferredTerminal}
                onChange={(terminal) =>
                  void onAutoSave({ preferredTerminal: terminal })
                }
              />
            }
          />
        </SettingsCard>
      </SettingsBlock>
      {onRestartSetup && (
        <SettingsBlock title={chinese ? "向导" : "Setup wizard"}>
          <SettingsCard>
            <SettingsRow
              label={
                chinese ? "重新进行向导流程" : "Run the setup wizard again"
              }
              control={
                <Button
                  variant="neutral"
                  size="compact"
                  onClick={onRestartSetup}
                >
                  {chinese ? "确认" : t("common.confirm")}
                </Button>
              }
            />
          </SettingsCard>
        </SettingsBlock>
      )}
    </>
  );
}

export function LanguageThemeRows({
  language,
  onLanguageChange,
}: {
  language: Language;
  onLanguageChange: (value: Language) => void;
}) {
  const { t } = useTranslation();
  const { theme, setTheme } = useTheme();
  return (
    <>
      <SettingsRow
        label={t("settings.language")}
        control={
          <Select
            value={language}
            onValueChange={(value) => onLanguageChange(value as Language)}
          >
            <SelectTrigger
              className="h-8 w-[160px]"
              aria-label={t("settings.language")}
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {LANGUAGES.map((language) => (
                <SelectItem key={language.value} value={language.value}>
                  {t(language.labelKey)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        }
      />
      <SettingsRow
        label={t("settings.theme")}
        control={
          <SegmentedControl
            size="sm"
            aria-label={t("settings.theme")}
            value={theme}
            onValueChange={setTheme}
            items={[
              {
                value: "system",
                label: t("settings.themeSystem"),
                icon: Monitor,
              },
              {
                value: "light",
                label: t("settings.themeLight"),
                icon: Sun,
              },
              {
                value: "dark",
                label: t("settings.themeDark"),
                icon: Moon,
              },
            ]}
          />
        }
      />
    </>
  );
}
