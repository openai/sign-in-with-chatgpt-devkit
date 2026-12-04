import { NumberField } from "@base-ui/react/number-field"
import { MinusIcon, MonitorIcon, MoonIcon, PlusIcon, SunIcon } from "lucide-react"
import { useState } from "react"
import type { ChangeEvent } from "react"

import { Input } from "@/components/ui/input"

import { FONT_SIZE_RANGE, fontSizeOf, themeOf } from "../settings/appearance"
import type { Theme } from "../settings/appearance"
import { useActions, usePanel } from "./panel-context"
import { RowSelect, SettingsGroup, SettingsRow } from "./settings-group"

// Typefaces to pick without typing one. The value saved is the font-family list itself, the same
// string a reader could type under Custom, so a preset is never more than a shortcut.
const PRESETS = [
  { family: "", name: "Default (Sans-serif)" },
  { family: "system-ui, sans-serif", name: "System" },
  { family: "ui-serif, Charter, Georgia, serif", name: "Serif" },
  { family: "ui-monospace, Menlo, monospace", name: "Monospace" },
] as const

// The select's value for "the reader types a family". Every preset's family is a list with a
// comma or empty, so it cannot be this.
const CUSTOM = "custom"

const presetOf = (family: string): string | undefined =>
  PRESETS.find((preset) => preset.family === family)?.family

const STEP =
  "text-muted-foreground hover:bg-card hover:text-foreground hover:shadow-[0_1px_2px_oklch(0_0_0/0.08)] dark:hover:bg-foreground/10 dark:hover:shadow-none flex size-7 cursor-pointer items-center justify-center rounded-[calc(var(--radius-lg)-2px)] transition-[color,background-color,box-shadow] duration-150 ease-out disabled:cursor-default disabled:opacity-35 disabled:hover:bg-transparent disabled:hover:shadow-none motion-safe:active:not-disabled:scale-[0.96] motion-safe:transition-[color,background-color,box-shadow,scale]"

/**
 * The panel's type size as a stepper, in whole pixels within range. Typing a size works too: it
 * is saved as soon as it is a size the panel takes, and an emptied field is the default. The
 * field keeps what the reader types rather than following the store, so a save arriving mid-number
 * never moves the cursor.
 */
const FontSize = () => {
  const saved = usePanel((state) => state.saved.fontSize ?? null)
  const { saveSetting } = useActions()
  const handleValueChange = (value: number | null): void => {
    if (value === null) {
      saveSetting("fontSize", null)
    } else if (fontSizeOf(String(value)) === value) {
      saveSetting("fontSize", String(value))
    }
  }

  return (
    <NumberField.Root
      defaultValue={fontSizeOf(saved)}
      id="setting-font-size"
      max={FONT_SIZE_RANGE.max}
      min={FONT_SIZE_RANGE.min}
      onValueChange={handleValueChange}
      step={1}
    >
      <NumberField.Group className="bg-muted/75 dark:bg-muted/60 has-focus-visible:ring-ring/50 flex h-8 items-center rounded-lg p-0.5 shadow-[inset_0_0_0_1px_oklch(0_0_0/0.06)] transition-[box-shadow] duration-150 ease-out has-focus-visible:ring-3 dark:shadow-[inset_0_0_0_1px_oklch(1_0_0/0.08)]">
        <NumberField.Decrement aria-label="Smaller" className={STEP}>
          <MinusIcon className="size-3.5" />
        </NumberField.Decrement>
        <span className="flex items-baseline px-1.5 text-sm tabular-nums">
          <NumberField.Input
            className="text-foreground w-[2.4ch] bg-transparent text-right font-medium outline-none"
            data-osz-setting="font-size"
          />
          <span className="text-muted-foreground/80 pl-0.5 text-xs">px</span>
        </span>
        <NumberField.Increment aria-label="Larger" className={STEP}>
          <PlusIcon className="size-3.5" />
        </NumberField.Increment>
      </NumberField.Group>
    </NumberField.Root>
  )
}

/**
 * The panel's typeface: a few presets, or Custom, which shows a field for any font-family list,
 * starting from the family in use. Custom stays chosen while its field is empty, which saves the
 * default, so the field does not vanish from under the reader as they clear it to type another.
 */
const FontFamily = () => {
  const family = usePanel((state) => state.saved.fontFamily ?? "")
  const { saveSetting } = useActions()
  const [custom, setCustom] = useState(() => presetOf(family) === undefined)
  const handlePresetChange = (event: ChangeEvent<HTMLSelectElement>): void => {
    const { value } = event.target
    setCustom(value === CUSTOM)
    if (value !== CUSTOM) {
      saveSetting("fontFamily", value === "" ? null : value)
    }
  }
  const handleFamilyChange = (event: ChangeEvent<HTMLInputElement>): void => {
    const { value } = event.target
    saveSetting("fontFamily", value.trim() === "" ? null : value)
  }

  return (
    <SettingsRow label="Font" labelFor="setting-font">
      <RowSelect
        data-osz-setting="font-preset"
        id="setting-font"
        onChange={handlePresetChange}
        value={custom ? CUSTOM : (presetOf(family) ?? "")}
      >
        {PRESETS.map((preset) => (
          <option key={preset.name} value={preset.family}>
            {preset.name}
          </option>
        ))}
        <option value={CUSTOM}>Custom…</option>
      </RowSelect>
      {custom ? (
        <Input
          aria-label="Font family"
          autoComplete="off"
          // Recessed surface matching the stepper, lifting cleanly on focus.
          className="bg-muted/75 dark:bg-muted/60 focus-visible:bg-card mb-0.5 h-8.5 basis-full border-0 px-2.5 text-sm shadow-[inset_0_0_0_1px_oklch(0_0_0/0.05)] transition-[background-color,box-shadow] duration-150 ease-out focus-visible:shadow-none dark:shadow-[inset_0_0_0_1px_oklch(1_0_0/0.08)]"
          data-osz-setting="font-family"
          defaultValue={family}
          onChange={handleFamilyChange}
          placeholder="Georgia, serif"
          spellCheck={false}
        />
      ) : null}
    </SettingsRow>
  )
}

const THEME_OPTIONS: readonly {
  readonly icon: typeof SunIcon
  readonly label: string
  readonly value: Theme
}[] = [
  { icon: SunIcon, label: "Light", value: "light" },
  { icon: MoonIcon, label: "Dark", value: "dark" },
  { icon: MonitorIcon, label: "System", value: "system" },
]

const ThemePicker = () => {
  const theme = usePanel((state) => themeOf(state.saved.theme))
  const { saveSetting } = useActions()

  return (
    <fieldset
      aria-label="Theme"
      className="bg-muted/75 dark:bg-muted/60 flex h-8 items-center gap-0.5 rounded-lg border-0 p-0.5 shadow-[inset_0_0_0_1px_oklch(0_0_0/0.06)] dark:shadow-[inset_0_0_0_1px_oklch(1_0_0/0.08)]"
      data-osz-setting="theme"
    >
      {THEME_OPTIONS.map(({ icon: Icon, label, value }) => {
        const active = theme === value
        return (
          <button
            aria-label={label}
            aria-pressed={active}
            className={
              active
                ? "bg-card text-foreground dark:bg-foreground/12 focus-visible:ring-ring/50 flex size-7 cursor-pointer items-center justify-center rounded-[calc(var(--radius-lg)-2px)] shadow-[0_1px_2px_oklch(0_0_0/0.08)] transition-[color,background-color,box-shadow,scale] duration-150 ease-out outline-none focus-visible:ring-2 motion-safe:active:scale-[0.96] dark:shadow-none"
                : "text-muted-foreground hover:text-foreground focus-visible:ring-ring/50 flex size-7 cursor-pointer items-center justify-center rounded-[calc(var(--radius-lg)-2px)] transition-[color,background-color,scale] duration-150 ease-out outline-none focus-visible:ring-2 motion-safe:active:scale-[0.96]"
            }
            data-osz-theme-option={value}
            key={value}
            onClick={() => saveSetting("theme", value === "system" ? null : value)}
            title={label}
            type="button"
          >
            <Icon aria-hidden="true" className="size-3.5" />
          </button>
        )
      })}
    </fieldset>
  )
}

/** The panel's theme, typeface, and size. Each change is saved as it is made and shows at once. */
export const TypeSettings = () => (
  <SettingsGroup title="Appearance">
    <SettingsRow label="Theme">
      <ThemePicker />
    </SettingsRow>
    <FontFamily />
    <SettingsRow label="Font size" labelFor="setting-font-size">
      <FontSize />
    </SettingsRow>
  </SettingsGroup>
)
