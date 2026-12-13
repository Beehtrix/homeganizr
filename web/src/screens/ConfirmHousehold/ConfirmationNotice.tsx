import { useTranslation } from "react-i18next";
import { Button, ButtonLink } from "../../components/Button/Button";
import { AuthHeading, AuthLayout, authStyles } from "../Auth/AuthLayout";

export function ConfirmationNotice({
  title,
  intro,
  onRestart,
  openAccount = false,
}: {
  title: string;
  intro?: string;
  onRestart?: () => void;
  openAccount?: boolean;
}) {
  const { t } = useTranslation();
  return (
    <AuthLayout variant="compact" headingId="confirmation-notice">
      <AuthHeading id="confirmation-notice" title={title} />
      {intro && <p className={[authStyles.intro, authStyles.confirmationIntro].join(" ")}>{intro}</p>}
      <div className={authStyles.start}>
        {onRestart ? (
          <Button variant="primary" size="lg" block onClick={onRestart}>
            {t("screens.confirmation.newLink")}
          </Button>
        ) : (
          <ButtonLink to={openAccount ? "/now" : "/create"} variant="primary" size="lg" block>
            {openAccount ? t("screens.confirmation.openAccount") : t("screens.confirmation.newLink")}
          </ButtonLink>
        )}
      </div>
    </AuthLayout>
  );
}
