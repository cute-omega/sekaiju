import { useTranslation } from "react-i18next";
import type { BackgroundReportSource } from "@pi-desktop/shared";
import { IconBot } from "../../../components/icons";

/** Source badge shown above a delivered background-agent report row. */
export function BackgroundReportOrigin({ source }: { source: BackgroundReportSource }) {
  const { t } = useTranslation();
  return (
    <div className="background-report-origin" data-background-agent-id={source.agentId}>
      <span className="background-report-badge">
        <IconBot size={13} aria-hidden />
        {t("backgroundAgent.reportBadge")}
      </span>
      <span>{t("backgroundAgent.reportFrom", { title: source.title })}</span>
      <code className="background-report-id">{source.agentId}</code>
    </div>
  );
}
