import { useSuspenseQuery } from '@tanstack/react-query';
import { Monitor, Moon, Sun } from 'lucide-react';
import { useId } from 'react';
import { preferencesQuery } from '../api/queries';
import { themeNames, type Appearance } from '../appearance/theme';
import { useAppearanceMutation } from '../appearance/use-appearance-mutation';
import { SwitchRow, useSavedMarks } from '../components/ui/switch-row';
import { useIsPhone } from '../lib/phone';
import './appearance.css';

const modes = [
  { value: 'system', label: 'System', icon: Monitor },
  { value: 'light', label: 'Light', icon: Sun },
  { value: 'dark', label: 'Dark', icon: Moon },
] as const;
const surfaces = [
  { value: 'inset', label: 'Inset & Cards', hint: 'Panels sit on cards' },
  { value: 'hybrid', label: 'Inset & Flat', hint: 'Inset, without cards' },
  { value: 'flat', label: 'Flat Architectural', hint: 'Edge to edge' },
] as const;

export function AppearanceSettings({ userID }: { userID: string }) {
  useSuspenseQuery(preferencesQuery(userID));
  const {
    appearance: chosen,
    pick,
    error: failed,
    syncEnabled,
    setSyncEnabled,
  } = useAppearanceMutation(userID);
  const marks = useSavedMarks();
  const isPhone = useIsPhone();
  const surfacePhoneNoteID = useId();

  return (
    <section id="appearance" className="settings-group appearance-settings" data-testid="appearance-settings" aria-labelledby="appearance-title">
      <h2 id="appearance-title">Appearance</h2>

      <div id="appearance-sync" data-testid="appearance-sync">
        <SwitchRow
          label="Sync across devices"
          description={
            syncEnabled
              ? 'Color mode and palette sync between this browser and your other devices.'
              : 'Color mode and palette stay on this browser only.'
          }
          checked={syncEnabled}
          saved={marks.count('sync')}
          onChange={(next) => {
            setSyncEnabled(next);
            marks.saved('sync');
          }}
        />
      </div>

      <fieldset className="appearance-choice" data-testid="appearance-mode">
        <legend>Color mode</legend>
        <div className="segmented">
          {modes.map(({ value, label, icon: Icon }) => (
            <label key={value}>
              <input type="radio" name="appearance-mode" value={value} checked={chosen.mode === value}
                onChange={() => pick({ mode: value })} />
              <Icon size={15} aria-hidden="true" />{label}
            </label>
          ))}
        </div>
      </fieldset>

      <fieldset className="appearance-choice" data-testid="appearance-theme">
        <legend>Palette</legend>
        <div className="swatch-grid">
          {Object.entries(themeNames).map(([value, label]) => (
            <label key={value} className="swatch">
              <input type="radio" name="appearance-theme" value={value} checked={chosen.theme === value}
                onChange={() => pick({ theme: value as Appearance['theme'] })} />
              <span className="palette-preview" data-palette-preview={value} aria-hidden="true">
                <span /><span /><span />
              </span>
              <span className="swatch-label">{label}</span>
            </label>
          ))}
        </div>
      </fieldset>

      <fieldset
        className="appearance-choice"
        data-testid="appearance-surface"
        aria-describedby={isPhone ? surfacePhoneNoteID : undefined}
      >
        <legend>Surface</legend>
        <div className="swatch-grid swatch-grid-wide">
          {surfaces.map(({ value, label, hint }) => (
            <label key={value} className="swatch">
              <input type="radio" name="appearance-surface" value={value} checked={chosen.surface === value}
                onChange={() => pick({ surface: value })} />
              <span className="surface-preview" data-surface-preview={value} aria-hidden="true">
                <span className="surface-rail" /><span className="surface-main"><span /></span>
              </span>
              <span className="swatch-label">{label}<small className="muted">{hint}</small></span>
            </label>
          ))}
        </div>
        {isPhone && (
          <p id={surfacePhoneNoteID} className="appearance-surface-note" data-testid="appearance-surface-phone-note">
            Applies to web app viewed on tablet and desktop.
          </p>
        )}
      </fieldset>
      {failed && <p role="alert" className="inline-error">{failed}</p>}
    </section>
  );
}
