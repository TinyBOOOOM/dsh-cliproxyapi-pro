// @client-source All-account timed quota refresh interval row.
    // Choices of the global `quotaRefreshMinutes` (0 = no timed refresh).
    const QUOTA_INTERVAL_CHOICES = [60, 180, 360, 720, 1440, 0];

    function quotaIntervalLabel(t, minutes) {
      if (minutes === 0) return t("qIntervalOff");
      return minutes % 60 === 0 ? fmt(t, "qIntervalHours", { n: minutes / 60 }) : fmt(t, "qIntervalMinutes", { n: minutes });
    }

    /**
     * The all-account timed refresh interval, below the sidebar switch at the
     * top of the CLIProxyAPI settings section. A value set by hand outside the
     * choices stays selectable.
     */
    function QuotaIntervalRow({ t, value, busy, onChange }) {
      const current = Number.isInteger(value) ? value : 180;
      const choices = QUOTA_INTERVAL_CHOICES.includes(current) ? QUOTA_INTERVAL_CHOICES : [current, ...QUOTA_INTERVAL_CHOICES];
      return h(
        "div",
        { className: "dcpa-q-row dcpa-q-side-switch" },
        h(
          "div",
          { className: "dcpa-q-row-main" },
          h(
            "div",
            { className: "dcpa-q-title" },
            h("label", { htmlFor: "dcpa-q-interval" }, t("qIntervalLabel")),
            h(InfoTip, { t, text: t("qIntervalHint") })
          )
        ),
        h(
          "div",
          { className: "dcpa-q-actions" },
          h(
            "select",
            {
              id: "dcpa-q-interval",
              className: "dcpa-q-input dcpa-q-interval",
              value: String(current),
              disabled: busy,
              onChange: (e) => onChange(Number(e.target.value)),
            },
            choices.map((minutes) => h("option", { key: minutes, value: String(minutes) }, quotaIntervalLabel(t, minutes)))
          )
        )
      );
    }
