import { useState } from "react";
import type { ArkMedia, SeedanceOptions } from "../../contracts/generated";
import { useI18n } from "../../i18n/I18nProvider";

const defaults: SeedanceOptions = {
  taskType: "auto",
  priority: 0,
  arkMedia: [],
  webSearch: false,
  expiresAfter: 172800,
};

export function SeedanceControls({
  value = defaults,
  reference,
  onChange,
}: {
  value?: SeedanceOptions;
  reference: boolean;
  onChange: (settings: SeedanceOptions) => void;
}) {
  const { t } = useI18n();
  const [uri, setUri] = useState("");
  const roles: ArkMedia["role"][] = reference
    ? ["reference_image", "reference_video", "reference_audio"]
    : ["first_frame", "last_frame"];
  const [role, setRole] = useState<ArkMedia["role"]>(roles[0]!);
  const selected = roles.includes(role) ? role : roles[0]!;
  const valid = /^asset:\/\/[A-Za-z0-9_-]+$/.test(uri);
  const patch = (change: Partial<SeedanceOptions>) =>
    onChange({ ...value, ...change });
  return (
    <div className="cw-parameter-section cw-seedance">
      {reference && (
        <label>
          {t("generation.seedance.task")}
          <select
            value={value.taskType}
            onChange={(e) =>
              patch({ taskType: e.target.value as SeedanceOptions["taskType"] })
            }
          >
            {(["auto", "reference", "edit", "extend"] as const).map((type) => (
              <option key={type} value={type}>
                {t(`generation.seedance.${type}`)}
              </option>
            ))}
          </select>
        </label>
      )}
      <details>
        <summary>
          {t("generation.seedance.library")} ({value.arkMedia.length})
        </summary>
        {value.arkMedia.map((item, index) => (
          <div key={index}>
            {t(`generation.seedance.${item.role}`)} {item.uri}
            <button
              type="button"
              onClick={() =>
                patch({
                  arkMedia: value.arkMedia.filter((_, i) => i !== index),
                })
              }
            >
              {t("generation.seedance.remove")}
            </button>
          </div>
        ))}
        <select
          aria-label={t("generation.seedance.library")}
          value={selected}
          onChange={(e) => setRole(e.target.value as ArkMedia["role"])}
        >
          {roles.map((r) => (
            <option key={r} value={r}>
              {t(`generation.seedance.${r}`)}
            </option>
          ))}
        </select>
        <input
          className="nodrag"
          placeholder="asset://"
          aria-label={t("generation.seedance.invalid")}
          maxLength={256}
          value={uri}
          onChange={(e) => setUri(e.target.value.trim())}
        />
        <button
          type="button"
          disabled={!valid || value.arkMedia.length >= 50}
          onClick={() => {
            patch({ arkMedia: [...value.arkMedia, { role: selected, uri }] });
            setUri("");
          }}
        >
          {t("generation.seedance.add")}
        </button>
        {uri && !valid && <p>{t("generation.seedance.invalid")}</p>}
      </details>
      <label>
        {t("generation.seedance.priority")}
        <select
          value={value.priority}
          onChange={(e) => patch({ priority: Number(e.target.value) })}
        >
          {Array.from({ length: 10 }, (_, n) => (
            <option key={n} value={n}>
              {n}
            </option>
          ))}
        </select>
      </label>
      <label>
        {t("generation.seedance.expires")}
        <input
          className="nodrag"
          type="number"
          min={3600}
          max={259200}
          key={value.expiresAfter}
          defaultValue={value.expiresAfter}
          onBlur={({ currentTarget }) => {
            if (currentTarget.value && currentTarget.validity.valid)
              patch({ expiresAfter: currentTarget.valueAsNumber });
            else currentTarget.value = String(value.expiresAfter);
          }}
        />
      </label>
      <label className="cw-audio-toggle">
        {t("generation.seedance.webSearch")}
        <input type="checkbox" checked={value.webSearch}
          onChange={(event) => patch({ webSearch: event.target.checked })} />
      </label>
    </div>
  );
}
