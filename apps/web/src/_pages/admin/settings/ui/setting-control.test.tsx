import { useState } from 'react';
import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import type { AdminSettings200SettingsItem as SystemSetting } from '@/shared/api';
import { renderWithApi } from '@/shared/lib/testing';
import { draftFor, draftToValue, type SettingDraft } from './setting-draft';
import { SettingControl } from './setting-control';

/**
 * The editor shapes that no writable registry key has while every key of the shape is
 * notApplied (UL-919): an enum, a nullable scalar, a bool-map. The keys are made up —
 * what is tested is the control's mechanics, not the registry.
 */
const base = {
  category: 'A',
  categoryName: 'Registration',
  description: '',
  storage: 'DB',
  lockedByEnv: false,
  readOnly: false,
  notApplied: false,
  secret: false,
  isSet: false,
  env: null,
  requiresReason: false,
  version: 0,
  updatedAt: null,
  updatedBy: null,
} as const;

function synthetic(value: unknown, extra: Partial<SystemSetting> = {}): SystemSetting {
  return { ...base, key: 'sample.key', value, defaultValue: value, ...extra } as SystemSetting;
}

/** Renders the control as SettingRow does: the draft lives outside, the save value is shown. */
function Editor({ setting, initial }: { setting: SystemSetting; initial?: SettingDraft }) {
  const [draft, setDraft] = useState<SettingDraft>(() => initial ?? draftFor(setting));
  const parsed = draftToValue(draft);
  return (
    <div>
      <SettingControl setting={setting} draft={draft} onChange={setDraft} />
      <output data-testid="value">{parsed.ok ? JSON.stringify(parsed.value) : 'invalid'}</output>
    </div>
  );
}

const renderEditor = (setting: SystemSetting) =>
  renderWithApi(<Editor setting={setting} />, { locale: 'en' });

describe('SettingControl', () => {
  it('edits an enum as a select of its translated options', async () => {
    const setting = synthetic('open', { key: 'access.registration_mode' });
    renderEditor(setting);

    await userEvent.click(screen.getByRole('button', { name: 'access.registration_mode' }));
    await userEvent.click(await screen.findByRole('option', { name: 'Invite only' }));

    expect(screen.getByTestId('value')).toHaveTextContent('"invite_only"');
  });

  it('edits a nullable number: the unset checkbox switches the input off and null on', async () => {
    renderEditor(synthetic(500, { key: 'access.user_cap' }));
    const input = screen.getByLabelText('access.user_cap');
    expect(input).toHaveValue(500);

    await userEvent.clear(input);
    await userEvent.type(input, '900');
    expect(screen.getByTestId('value')).toHaveTextContent('900');

    await userEvent.click(screen.getByRole('checkbox', { name: 'Not set (null)' }));
    expect(input).toBeDisabled();
    expect(screen.getByTestId('value')).toHaveTextContent('null');

    await userEvent.click(screen.getByRole('checkbox', { name: 'Not set (null)' }));
    expect(input).toBeEnabled();
    expect(screen.getByTestId('value')).toHaveTextContent('900');
  });

  it('edits a nullable string with the same unset toggle', async () => {
    renderEditor(synthetic('https://example.com/help', { key: 'links.help' }));
    expect(screen.getByTestId('value')).toHaveTextContent('"https://example.com/help"');

    await userEvent.click(screen.getByRole('checkbox', { name: 'Not set (null)' }));
    expect(screen.getByTestId('value')).toHaveTextContent('null');
  });

  it('edits a flat bool-map as a checkbox group', async () => {
    renderEditor(synthetic({ password: true, emailLink: true, github: true }));
    expect(screen.getByRole('checkbox', { name: 'github' })).toBeChecked();

    await userEvent.click(screen.getByRole('checkbox', { name: 'github' }));
    expect(screen.getByTestId('value')).toHaveTextContent(
      '{"password":true,"emailLink":true,"github":false}',
    );
  });

  it('edits a string list as lines of a textarea', async () => {
    renderEditor(synthetic(['a.com', 'b.com'], { key: 'access.email_domain_allowlist' }));
    const editor = screen.getByLabelText('access.email_domain_allowlist');

    await userEvent.clear(editor);
    await userEvent.click(editor);
    await userEvent.paste('a.com\nc.com');
    expect(screen.getByTestId('value')).toHaveTextContent('["a.com","c.com"]');
  });

  it('switches a boolean', async () => {
    renderEditor(synthetic(true));
    const toggle = screen.getByRole('switch', { name: 'sample.key' });

    await userEvent.click(toggle);
    expect(screen.getByTestId('value')).toHaveTextContent('false');
  });

  it('disables the control while a save runs', () => {
    renderWithApi(
      <SettingControl
        setting={synthetic(true)}
        draft={{ kind: 'boolean', value: true }}
        onChange={() => undefined}
        disabled
      />,
      { locale: 'en' },
    );
    expect(screen.getByRole('switch', { name: 'sample.key' })).toBeDisabled();
  });
});
