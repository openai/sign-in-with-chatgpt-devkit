import type { ChangeEvent } from "react"
import { useShallow } from "zustand/react/shallow"

import { resolveSettings } from "../settings/settings"
import { useActions, usePanel } from "./panel-context"
import { RowSelect, SettingsGroup, SettingsRow } from "./settings-group"

// The server names efforts in lower case. They are shown like every other option; the value sent
// is the server's own.
const sentenceCase = (name: string): string => name.charAt(0).toUpperCase() + name.slice(1)

// The value of the option that stands for "send nothing": the default speed, or a model that
// lists no efforts. An empty string cannot collide with a name the server gives.
const UNSET = ""

/**
 * The model, reasoning effort and speed pickers. Every option comes from the account's model
 * list, and the effort and speed options are the selected model's own.
 */
export const ModelSettings = () => {
  const resolved = usePanel(useShallow((state) => resolveSettings(state.models, state.saved)))
  const models = usePanel((state) => state.models)
  const settingsSaveFailed = usePanel((state) => state.settingsSaveFailed)
  const { saveSetting } = useActions()
  if (resolved === null) {
    return null
  }
  const { effort, model, tier } = resolved
  const save =
    (name: "model" | "effort" | "tier") =>
    (event: ChangeEvent<HTMLSelectElement>): void => {
      saveSetting(name, event.target.value === UNSET ? null : event.target.value)
    }

  return (
    <SettingsGroup
      footer={
        settingsSaveFailed ? (
          <p className="text-destructive px-3.5 text-[0.8125rem]" role="alert">
            Your settings could not be saved.
          </p>
        ) : null
      }
      title="Model"
    >
      <SettingsRow label="Model" labelFor="setting-model">
        <RowSelect
          data-osz-setting="model"
          id="setting-model"
          onChange={save("model")}
          value={model.slug}
        >
          {models.map((option) => (
            <option key={option.slug} value={option.slug}>
              {option.displayName}
            </option>
          ))}
        </RowSelect>
      </SettingsRow>
      <SettingsRow label="Effort" labelFor="setting-effort">
        <RowSelect
          data-osz-setting="effort"
          disabled={model.reasoningEfforts.length === 0}
          id="setting-effort"
          onChange={save("effort")}
          value={effort ?? UNSET}
        >
          {model.reasoningEfforts.length === 0 ? <option value={UNSET}>Default</option> : null}
          {model.reasoningEfforts.map((option) => (
            <option key={option.effort} value={option.effort}>
              {sentenceCase(option.effort)}
            </option>
          ))}
        </RowSelect>
      </SettingsRow>
      <SettingsRow label="Speed" labelFor="setting-speed">
        <RowSelect
          data-osz-setting="tier"
          id="setting-speed"
          onChange={save("tier")}
          value={tier ?? UNSET}
        >
          <option value={UNSET}>Default</option>
          {model.serviceTiers.map((option) => (
            <option key={option.id} value={option.id}>
              {option.name}
            </option>
          ))}
        </RowSelect>
      </SettingsRow>
    </SettingsGroup>
  )
}
