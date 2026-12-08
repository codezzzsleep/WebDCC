import { expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ModelSettingsMenu } from '../components/ModelSettingsMenu.js';
it('renders metadata for the selected provider without copying it into a same-id model on another provider', () => {
  const props = { view: 'model' as const, onView: () => {}, agent: 'codex',
    groups: [{ key: 'selected', title: 'Selected', providerId: 'selected', models: ['same'], disabled: false },
      { key: 'other', title: 'Other', providerId: 'other', models: ['same'], disabled: false }],
    options: [{ id: 'same', label: 'Current native label', description: 'CURRENT_PROVIDER_ONLY', specialty: 'Native specialty',
      serviceTiers: [{ id: 'priority', name: 'Priority', description: 'Tier' }], defaultServiceTier: 'priority', availabilityMessage: 'Native availability' }],
    providerId: 'selected', model: 'same', blocked: false, crossProviderBlocked: false, onPick: () => {}, children: null };
  const html = renderToStaticMarkup(createElement(ModelSettingsMenu, props));
  expect(html.match(/CURRENT_PROVIDER_ONLY/g)).toHaveLength(1);
  expect(html).toContain('Priority（默认）');
  expect(html).toContain('Native availability');
});
