import { describe, it, expect } from 'vitest';
import { mount } from '@vue/test-utils';
import KpiStrip from '@/components/dashboard/KpiStrip.vue';

describe('KpiStrip', () => {
  it('renders Total USD, Holdings and Wallets tiles', () => {
    const wrap = mount(KpiStrip, {
      props: { totalUsd: 1234.56, holdingsCount: 3, walletsCount: 2 },
    });
    const text = wrap.text();
    expect(text).toContain('Total USD');
    expect(text).toContain('Holdings');
    expect(text).toContain('Wallets');
  });

  it('formats totalUsd as USD currency', () => {
    const wrap = mount(KpiStrip, {
      props: { totalUsd: 1234.56, holdingsCount: 0, walletsCount: 0 },
    });
    expect(wrap.text()).toContain('$1,234.56');
  });

  it('shows holdings count with "assets" suffix', () => {
    const wrap = mount(KpiStrip, {
      props: { totalUsd: 0, holdingsCount: 7, walletsCount: 1 },
    });
    expect(wrap.text()).toMatch(/7\s*assets/);
  });

  it('renders skeletons when loading', () => {
    const wrap = mount(KpiStrip, {
      props: { totalUsd: 0, holdingsCount: 0, walletsCount: 0, loading: true },
    });
    expect(wrap.findAll('.skeleton').length).toBeGreaterThan(0);
  });
});
