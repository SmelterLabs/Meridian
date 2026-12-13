import { useState, useSyncExternalStore } from "react";
import { isDarkTheme, type AtlasTheme } from "../theme/theme";
import {
  ACCENTS, MONO_FONTS, accentChoices, densityChoices, getAppearance, setAppearance, subscribeAppearance, validFontName,
  type Appearance,
} from "../theme/appearance";

function CustomFont({ name }: { name: string }) {
  const [draft, setDraft] = useState(name);
  const invalid = !!draft.trim() && !validFontName(draft);
  return (
    <>
      <input
        aria-label="Custom font family"
        placeholder="Installed monospace font"
        value={draft}
        maxLength={80}
        aria-invalid={invalid}
        onChange={(event) => setDraft(event.currentTarget.value)}
        onBlur={() => {
          if (!invalid && name !== draft.trim()) setAppearance({ customFont: draft });
        }}
        onKeyDown={(event) => {
          if (event.key === "Enter" && !event.nativeEvent.isComposing) event.currentTarget.blur();
        }}
      />
      {invalid ? <span role="alert">Enter one font name without quotes or commas.</span>
        : <span className="settings-font-hint">Press Enter to apply.</span>}
    </>
  );
}

export function AppearanceControls({ theme }: { theme: AtlasTheme }) {
  const { density, font, customFont, accent } = useSyncExternalStore(subscribeAppearance, getAppearance, getAppearance);
  const scheme = isDarkTheme(theme) ? "dark" : "light";
  return (
    <div className="settings-reading">
      <fieldset>
        <legend className="settings-sound-heading">Accent color</legend>
        <div className="settings-appearance">
          <button type="button" className="settings-theme-choice" aria-pressed={!accent}
            onClick={() => setAppearance({ accent: null })}>Theme default</button>
          {accentChoices.map((choice) => (
            <button key={choice} type="button" className="settings-swatch"
              style={{ backgroundColor: ACCENTS[choice][scheme] }}
              aria-label={choice} title={choice} aria-pressed={accent === choice}
              onClick={() => setAppearance({ accent: choice })}>
              {accent === choice && "✓"}
            </button>
          ))}
        </div>
      </fieldset>
      <fieldset>
        <legend className="settings-sound-heading">UI density / font size</legend>
        <div className="settings-appearance">
          {densityChoices.map((choice) => (
            <label key={choice} className="settings-theme-choice">
              <input type="radio" name="density" checked={density === choice}
                onChange={() => setAppearance({ density: choice })} />
              {choice}
            </label>
          ))}
        </div>
      </fieldset>
      <div>
        <label className="settings-sound-heading" htmlFor="settings-mono">Code / terminal font family</label>
        <div className="settings-appearance">
          <select id="settings-mono" value={font}
            onChange={(event) => setAppearance({ font: event.currentTarget.value as Appearance["font"] })}>
            {MONO_FONTS.map((choice) => <option key={choice}>{choice}</option>)}
          </select>
          {font === "Custom" && <CustomFont key={customFont} name={customFont} />}
        </div>
      </div>
      <div className="settings-reading-sample">
        <span>Chat and code preview</span>
        <code>git diff --stat</code>
      </div>
    </div>
  );
}
