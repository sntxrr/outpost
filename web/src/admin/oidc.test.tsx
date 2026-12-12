import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { OIDCToggles } from './oidc';

const defaultSettings = {
  jit_provisioning: false,
  auto_link_email: false,
  sync_admin_groups: false,
  rp_initiated_logout: false,
};

function findCheckboxTag(html: string, name: string): string {
  const tags = html.match(/<input\b[^>]*>/g) ?? [];
  const tag = tags.find((entry) => entry.includes('type="checkbox"') && entry.includes(`name="${name}"`));
  expect(tag).toBeDefined();
  return tag!;
}

describe('OIDCToggles', () => {
  it('links the auto_link_email checkbox to its trust warning helper copy via aria-describedby', () => {
    const html = renderToStaticMarkup(<OIDCToggles settings={defaultSettings} locked={() => false} />);
    const checkbox = findCheckboxTag(html, 'auto_link_email');
    const idMatch = checkbox.match(/\bid="([^"]+)"/);
    const describedByMatch = checkbox.match(/\baria-describedby="([^"]+)"/);
    expect(idMatch).not.toBeNull();
    expect(describedByMatch).not.toBeNull();

    const inputID = idMatch![1]!;
    const hintID = describedByMatch![1]!;
    expect(html).toContain(`<label for="${inputID}">Link to an existing account with the same verified email</label>`);
    expect(html).toContain(`<small id="${hintID}" class="block muted">Only turn this on if you trust your provider’s email verification.`);
  });

  it('disables config-managed toggles and shows the managed-by-config lock note', () => {
    const html = renderToStaticMarkup(
      <OIDCToggles settings={{ ...defaultSettings, auto_link_email: true }} locked={(key) => key === 'auto_link_email'} />,
    );
    const checkbox = findCheckboxTag(html, 'auto_link_email');
    expect(checkbox).toContain('checked=""');
    expect(checkbox).toContain('disabled=""');
    expect(html).toContain('<small class="config-lock">Managed by config</small>');
  });
});
